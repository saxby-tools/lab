/**
 * A small, self-contained bearer-token auth API for Deno.
 *
 * All state lives in the closure built by `createAuthHandler()`: there are no
 * module globals, no timers and no I/O.
 *
 * Token layout — visible ASCII, no whitespace:
 *
 *     base64url(JSON payload) "." base64url(HMAC-SHA256(payload))
 *
 * The payload holds the username, a fresh random id and the issue time taken
 * from `now()`. Only the HMAC proves authenticity, so a token minted by a
 * handler built with a different `secret`, or edited by even one character,
 * fails the signature check and is rejected. The secret and the passwords never
 * appear in the token.
 */

export type Role = "admin" | "member";

export interface User {
  username: string;
  password: string;
  role: Role;
}

export interface AuthOptions {
  users: User[];
  secret: string;
  now?: () => Date;
}

/** A token lives for exactly one hour after the login that issued it. */
const TOKEN_TTL_MS = 60 * 60 * 1000;

/** Randomness per token id: 192 bits from `crypto.getRandomValues`. */
const TOKEN_ID_BYTES = 24;

/**
 * Compared against when the username is unknown, so a missing account and a
 * wrong password take the same amount of work and look the same.
 */
const DECOY_PASSWORD = "decoy-value-with-no-such-account";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_VALUES: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64URL.length; i += 1) {
    table[BASE64URL.charCodeAt(i)] = i;
  }
  return table;
})();

/** One unpadded base64url segment. */
const SEGMENT = /^[A-Za-z0-9_-]+$/;

/** `Authorization: Bearer <token>`; the scheme is matched case-insensitively. */
const BEARER = /^Bearer[ \t]+([^ \t]+)$/i;

/** The claims carried inside a token. */
interface Claims {
  /** Username the token was issued for. */
  sub: string;
  /** Unique id of this very token; revocations are remembered by id. */
  jti: string;
  /** Issue time in milliseconds since the epoch, from `now()`. */
  iat: number;
}

function base64UrlEncode(input: Uint8Array): string {
  let out = "";
  let i = 0;
  const whole = input.length - (input.length % 3);
  for (; i < whole; i += 3) {
    const group = (input[i]! << 16) | (input[i + 1]! << 8) | input[i + 2]!;
    out += BASE64URL[(group >> 18) & 63]!;
    out += BASE64URL[(group >> 12) & 63]!;
    out += BASE64URL[(group >> 6) & 63]!;
    out += BASE64URL[group & 63]!;
  }
  const rest = input.length - i;
  if (rest === 1) {
    const group = input[i]! << 16;
    out += BASE64URL[(group >> 18) & 63]!;
    out += BASE64URL[(group >> 12) & 63]!;
  } else if (rest === 2) {
    const group = (input[i]! << 16) | (input[i + 1]! << 8);
    out += BASE64URL[(group >> 18) & 63]!;
    out += BASE64URL[(group >> 12) & 63]!;
    out += BASE64URL[(group >> 6) & 63]!;
  }
  return out;
}

/** Decodes a canonical base64url segment, or returns `null` if it is not one. */
function base64UrlDecode(input: string): Uint8Array | null {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const value = code < 128 ? BASE64URL_VALUES[code]! : -1;
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  // Canonical form: the leftover bits of the last character are zero padding.
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}

/** Comparison whose running time does not depend on where bytes differ. */
function equalsConstantTime(left: Uint8Array, right: Uint8Array): boolean {
  let diff = left.length ^ right.length;
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i += 1) {
    diff |= left[i]! ^ right[i]!;
  }
  return diff === 0;
}

/** Constant-time string comparison, on UTF-8 bytes. */
function secretsEqual(left: string, right: string): boolean {
  return equalsConstantTime(encoder.encode(left), encoder.encode(right));
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function jsonError(error: string, status: number): Response {
  return jsonResponse({ error }, status);
}

/** The path of the request, with any query string or fragment removed. */
function pathnameOf(req: Request): string {
  try {
    return new URL(req.url).pathname;
  } catch {
    // Tolerate callers that pass a bare path instead of an absolute URL.
    let path = req.url;
    const cut = path.search(/[?#]/);
    if (cut >= 0) path = path.slice(0, cut);
    return path.startsWith("/") ? path : `/${path}`;
  }
}

/** The token from an `Authorization: Bearer <token>` header, or `null`. */
function bearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization");
  if (header === null) return null;
  const match = BEARER.exec(header);
  return match === null ? null : match[1]!;
}

export function createAuthHandler(
  options: AuthOptions,
): (req: Request) => Promise<Response> {
  const now: () => Date = options.now ?? (() => new Date());

  const accounts = new Map<string, User>();
  let adminCount = 0;
  for (const user of options.users) {
    accounts.set(user.username, user);
    if (user.role === "admin") adminCount += 1;
  }

  /** Ids of tokens that have been logged out. */
  const revoked = new Set<string>();
  /** Ids already handed out, so no two tokens can ever share one. */
  const handedOut = new Set<string>();

  /** The HMAC key is derived once per handler, from this handler's secret. */
  let keyPromise: Promise<CryptoKey> | undefined;
  const signingKey = (): Promise<CryptoKey> => {
    keyPromise ??= crypto.subtle.importKey(
      "raw",
      encoder.encode(options.secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return keyPromise;
  };

  async function newTokenId(): Promise<string> {
    for (;;) {
      const buffer = new Uint8Array(TOKEN_ID_BYTES);
      crypto.getRandomValues(buffer);
      const id = base64UrlEncode(buffer);
      if (!handedOut.has(id)) {
        handedOut.add(id);
        return id;
      }
    }
  }

  async function issueToken(
    username: string,
    issuedAt: number,
  ): Promise<{ token: string; expiresAt: string }> {
    const claims: Claims = {
      sub: username,
      jti: await newTokenId(),
      iat: issuedAt,
    };
    const payload = base64UrlEncode(encoder.encode(JSON.stringify(claims)));
    const signature = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey(), encoder.encode(payload)),
    );
    return {
      token: `${payload}.${base64UrlEncode(signature)}`,
      expiresAt: new Date(issuedAt + TOKEN_TTL_MS).toISOString(),
    };
  }

  /** Returns the claims of a token only if its HMAC is intact. */
  async function readClaims(token: string): Promise<Claims | null> {
    const firstDot = token.indexOf(".");
    if (firstDot <= 0 || firstDot === token.length - 1) return null;
    if (token.indexOf(".", firstDot + 1) !== -1) return null;

    const payload = token.slice(0, firstDot);
    const signature = token.slice(firstDot + 1);
    if (!SEGMENT.test(payload) || !SEGMENT.test(signature)) return null;

    const payloadBytes = base64UrlDecode(payload);
    const signatureBytes = base64UrlDecode(signature);
    if (payloadBytes === null || signatureBytes === null) return null;

    let claims: unknown;
    try {
      claims = JSON.parse(decoder.decode(payloadBytes));
    } catch {
      return null;
    }
    if (typeof claims !== "object" || claims === null) return null;
    const record = claims as Record<string, unknown>;
    const { sub, jti, iat } = record;
    if (typeof sub !== "string" || sub === "") return null;
    if (typeof jti !== "string" || jti === "") return null;
    if (typeof iat !== "number" || !Number.isFinite(iat)) return null;

    const expected = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey(), encoder.encode(payload)),
    );
    if (!equalsConstantTime(expected, signatureBytes)) return null;

    return { sub, jti, iat };
  }

  /** Resolves the caller from their token, or `null` when it cannot be trusted. */
  async function authenticate(
    req: Request,
  ): Promise<{ user: User; jti: string } | null> {
    const token = bearerToken(req);
    if (token === null) return null;

    const claims = await readClaims(token);
    if (claims === null) return null; // missing shape, altered or foreign secret
    if (revoked.has(claims.jti)) return null; // logged out
    // Expired at, and from any instant after, the one-hour mark.
    if (!(now().getTime() - claims.iat < TOKEN_TTL_MS)) return null;

    const user = accounts.get(claims.sub);
    if (user === undefined) return null;
    return { user, jti: claims.jti };
  }

  async function handleLogin(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = JSON.parse(await req.text());
    } catch {
      return jsonError("invalid_request", 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return jsonError("invalid_request", 400);
    }

    const { username, password } = body as Record<string, unknown>;
    if (typeof username !== "string" || typeof password !== "string") {
      return jsonError("invalid_request", 400);
    }

    const account = accounts.get(username);
    // Always compare, so the response does not depend on the account existing.
    const passwordOk = secretsEqual(
      password,
      account?.password ?? DECOY_PASSWORD,
    );
    if (account === undefined || !passwordOk) {
      return jsonError("invalid_credentials", 401);
    }

    const { token, expiresAt } = await issueToken(
      account.username,
      now().getTime(),
    );
    return jsonResponse({ token, expiresAt }, 200);
  }

  return async (req: Request): Promise<Response> => {
    const method = req.method;
    const path = pathnameOf(req);

    if (method === "POST" && path === "/login") {
      return handleLogin(req);
    }

    if (method === "GET" && path === "/me") {
      const session = await authenticate(req);
      if (session === null) return jsonError("unauthorized", 401);
      return jsonResponse(
        { username: session.user.username, role: session.user.role },
        200,
      );
    }

    if (method === "GET" && path === "/admin/stats") {
      const session = await authenticate(req);
      if (session === null) return jsonError("unauthorized", 401);
      if (session.user.role !== "admin") return jsonError("forbidden", 403);
      return jsonResponse({ users: accounts.size, admins: adminCount }, 200);
    }

    if (method === "POST" && path === "/logout") {
      const session = await authenticate(req);
      if (session === null) return jsonError("unauthorized", 401);
      revoked.add(session.jti);
      return new Response(null, { status: 204 });
    }

    return jsonError("not_found", 404);
  };
}
