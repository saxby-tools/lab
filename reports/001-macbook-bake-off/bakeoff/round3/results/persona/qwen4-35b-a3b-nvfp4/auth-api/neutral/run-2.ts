/**
 * A minimal, in-memory bearer-token authentication API.
 *
 * A token is a `<payload>.<signature>` string:
 *
 *   - `payload`   base64url of a tiny JSON object holding the username, the
 *                 issuance time and a unique nonce. It never contains the
 *                 password or the server secret.
 *   - `signature` base64url of an HMAC-SHA256 over the *exact* payload
 *                 segment, keyed with a key derived from this server's secret.
 *
 * Only a holder of `secret` can produce a valid signature, so a token minted
 * by a handler built with a different secret fails verification, and any
 * alteration of a token breaks its signature. Revocation is tracked separately
 * from the signature, so a logged-out token is rejected even though it is
 * still cryptographically valid.
 *
 * All mutable state lives inside the returned closure; no timers are used.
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

/** A token is valid until exactly one hour after its login. */
const TOKEN_TTL_MS = 60 * 60 * 1000;

const JSON_TYPE = "application/json; charset=utf-8";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** `Bearer <token>`: one or more spaces/tabs, a token, and nothing else. */
const BEARER_HEADER = /^Bearer[ \t]+(\S+)$/i;

/**
 * Hashed and compared against the submitted password when the username is
 * unknown, so both branches of the credential check do the same work and the
 * response time says nothing about whether the account exists.
 */
const DECOY_PASSWORD = "decoy-password-never-matches-anything";

/** Base64url alphabet: visible ASCII, no padding, no spaces. */
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64_VALUES: Int16Array = (() => {
  const values = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64.length; i += 1) values[B64.charCodeAt(i)] = i;
  return values;
})();

function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  const full = bytes.length - (bytes.length % 3);
  for (let i = 0; i < full; i += 3) {
    const chunk = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) |
      (bytes[i + 2] ?? 0);
    out += B64.charAt((chunk >> 18) & 0x3f) + B64.charAt((chunk >> 12) & 0x3f) +
      B64.charAt((chunk >> 6) & 0x3f) + B64.charAt(chunk & 0x3f);
  }
  const rest = bytes.length - full;
  if (rest === 1) {
    const byte = bytes[full] ?? 0;
    out += B64.charAt(byte >> 2) + B64.charAt((byte << 4) & 0x3f);
  } else if (rest === 2) {
    const chunk = ((bytes[full] ?? 0) << 8) | (bytes[full + 1] ?? 0);
    out += B64.charAt(chunk >> 10) + B64.charAt((chunk >> 4) & 0x3f) +
      B64.charAt((chunk << 2) & 0x3f);
  }
  return out;
}

/** Strict base64url decoding; returns null for anything non-canonical. */
function base64UrlDecode(input: string): Uint8Array | null {
  const length = input.length;
  // A single trailing character cannot encode a whole byte.
  if (length === 0 || length % 4 === 1) return null;

  const bytes = new Uint8Array(Math.floor((length * 3) / 4));
  let buffer = 0;
  let bits = 0;
  let index = 0;
  for (let i = 0; i < length; i += 1) {
    const code = input.charCodeAt(i);
    const value = code < 128 ? (B64_VALUES[code] ?? -1) : -1;
    if (value < 0) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[index] = (buffer >>> bits) & 0xff;
      index += 1;
    }
  }
  // The bits of the last character that carry no data must be zero, otherwise
  // two different encodings of the same bytes would both be accepted.
  if ((buffer & ((1 << bits) - 1)) !== 0) return null;
  return bytes;
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) {
    difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return difference === 0;
}

/**
 * Passwords are compared as fixed-length digests: the comparison is
 * constant-time and leaks nothing, not even the length of the stored password.
 */
async function passwordsMatch(
  provided: string,
  expected: string,
): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return equalBytes(new Uint8Array(a), new Uint8Array(b));
}

function parseClaims(
  bytes: Uint8Array,
): { username: string; issuedAt: number } | null {
  let claims: unknown;
  try {
    claims = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (claims === null || typeof claims !== "object" || Array.isArray(claims)) {
    return null;
  }
  const record = claims as Record<string, unknown>;
  const username = record["u"];
  const issuedAt = record["iat"];
  const nonce = record["n"];
  if (typeof username !== "string" || username.length === 0) return null;
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt)) return null;
  if (typeof nonce !== "string" || nonce.length === 0) return null;
  return { username, issuedAt };
}

function pathnameOf(req: Request): string {
  try {
    return new URL(req.url).pathname;
  } catch {
    const cut = req.url.search(/[#?]/);
    return cut === -1 ? req.url : req.url.slice(0, cut);
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": JSON_TYPE },
  });
}

const notFound = (): Response => json(404, { error: "not_found" });
const unauthorized = (): Response => json(401, { error: "unauthorized" });
const forbidden = (): Response => json(403, { error: "forbidden" });

interface Session {
  user: User;
  token: string;
}

/**
 * Builds the auth handler. `users` and `secret` are captured for the lifetime
 * of the handler; every time check goes through `options.now`.
 */
export function createAuthHandler(
  options: AuthOptions,
): (req: Request) => Promise<Response> {
  const { users, secret } = options;
  const now = options.now ?? (() => new Date());

  const accounts = new Map<string, User>();
  let admins = 0;
  for (const user of users) {
    accounts.set(user.username, user);
    if (user.role === "admin") admins += 1;
  }

  /** Tokens retired by a logout. */
  const revoked = new Set<string>();
  /** Monotonic counter folded into every nonce. */
  let issued = 0;
  let signingKey: Promise<CryptoKey> | undefined;

  /**
   * The secret is stretched into a fixed-size HMAC key on first use, so the
   * key material is neither the secret nor derivable from a token.
   */
  function key(): Promise<CryptoKey> {
    signingKey ??= crypto.subtle.digest("SHA-256", encoder.encode(secret))
      .then((material) =>
        crypto.subtle.importKey(
          "raw",
          material,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"],
        )
      );
    return signingKey;
  }

  /**
   * Uniqueness comes from both a counter (two logins can never repeat a token
   * within this handler, even in the same millisecond) and fresh random bytes.
   */
  function nonce(): string {
    issued += 1;
    const bytes = new Uint8Array(16);
    let counter = issued;
    for (let i = 5; i >= 0 && counter > 0; i -= 1) {
      bytes[i] = counter % 256;
      counter = Math.floor(counter / 256);
    }
    crypto.getRandomValues(bytes.subarray(6));
    return base64UrlEncode(bytes);
  }

  async function issueToken(username: string, issuedAt: number): Promise<string> {
    const hmacKey = await key();
    const payload = base64UrlEncode(
      encoder.encode(
        JSON.stringify({ u: username, iat: issuedAt, n: nonce() }),
      ),
    );
    const signature = new Uint8Array(
      await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(payload)),
    );
    return `${payload}.${base64UrlEncode(signature)}`;
  }

  async function findSession(token: string): Promise<Session | null> {
    const firstDot = token.indexOf(".");
    if (firstDot <= 0 || token.indexOf(".", firstDot + 1) !== -1) return null;
    const payloadSegment = token.slice(0, firstDot);
    const signatureSegment = token.slice(firstDot + 1);

    const payload = base64UrlDecode(payloadSegment);
    const signature = base64UrlDecode(signatureSegment);
    if (payload === null || signature === null) return null;
    if (revoked.has(token)) return null;

    let authenticated: boolean;
    try {
      authenticated = await crypto.subtle.verify(
        "HMAC",
        await key(),
        signature,
        encoder.encode(payloadSegment),
      );
    } catch {
      return null;
    }
    if (!authenticated) return null;

    const claims = parseClaims(payload);
    if (claims === null) return null;
    const user = accounts.get(claims.username);
    if (user === undefined) return null;
    // Expired at exactly one hour after issuance, and after.
    if (!(claims.issuedAt + TOKEN_TTL_MS > now().getTime())) return null;
    return { user, token };
  }

  async function signIn(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return json(400, { error: "invalid_request" });
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { error: "invalid_request" });
    }
    const { username, password } = body as Record<string, unknown>;
    if (typeof username !== "string" || typeof password !== "string") {
      return json(400, { error: "invalid_request" });
    }

    const user = accounts.get(username);
    const known = await passwordsMatch(
      password,
      user?.password ?? DECOY_PASSWORD,
    );
    if (user === undefined || !known) {
      return json(401, { error: "invalid_credentials" });
    }

    const issuedAt = now().getTime();
    const token = await issueToken(user.username, issuedAt);
    return json(200, {
      token,
      expiresAt: new Date(issuedAt + TOKEN_TTL_MS).toISOString(),
    });
  }

  return async function handleRequest(req: Request): Promise<Response> {
    const route = `${req.method} ${pathnameOf(req)}`;

    if (route === "POST /login") {
      return await signIn(req);
    }

    if (
      route === "GET /me" || route === "GET /admin/stats" ||
      route === "POST /logout"
    ) {
      const header = req.headers.get("authorization");
      const match = header === null ? null : BEARER_HEADER.exec(header);
      const token = match === null ? null : (match[1] ?? "");
      if (token === null || token.length === 0) return unauthorized();

      const session = await findSession(token);
      if (session === null) return unauthorized();

      if (route === "POST /logout") {
        revoked.add(session.token);
        return new Response(null, { status: 204 });
      }
      if (route === "GET /me") {
        return json(200, {
          username: session.user.username,
          role: session.user.role,
        });
      }
      if (session.user.role !== "admin") return forbidden();
      return json(200, { users: users.length, admins });
    }

    return notFound();
  };
}
