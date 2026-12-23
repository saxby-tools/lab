/**
 * In-memory bearer-token authentication for a single Deno request handler.
 *
 * Token format: `<payload>.<signature>` where
 *
 *   payload   = base64url(UTF-8(JSON.stringify({ u, i, n })))
 *   signature = base64url(HMAC-SHA256(secret, payload))
 *
 * `u` is the username, `i` the issuance time in milliseconds (taken from
 * `options.now()`) and `n` a random nonce. Consequences:
 *
 *  - Only the handler holding `secret` can produce a signature that verifies,
 *    so tokens from another handler (or any hand-written token) are rejected.
 *  - The payload carries no password and no key material, only a username, a
 *    timestamp and randomness, so nothing secret is leaked by the token.
 *  - The nonce makes every login produce a distinct token.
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

/** Token lifetime: one hour, in milliseconds. */
const TTL_MS = 60 * 60 * 1000;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

/** Unpadded base64url alphabet. */
const ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** HMAC-SHA256 length in bytes, and in unpadded base64url characters. */
const SIGNATURE_BYTES = 32;
const SIGNATURE_CHARS = 43;

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const DECODE_TABLE: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) {
    table[ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

interface Account {
  readonly username: string;
  readonly role: Role;
  readonly password: string;
  /** Lazily computed SHA-256 of the stored password (constant-time compare). */
  passwordDigest: Uint8Array | undefined;
}

interface Claims {
  username: string;
  issuedAt: number;
}

interface Session {
  token: string;
  account: Account;
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

function invalidRequest(): Response {
  return jsonResponse({ error: "invalid_request" }, 400);
}

function invalidCredentials(): Response {
  return jsonResponse({ error: "invalid_credentials" }, 401);
}

function unauthorized(): Response {
  return jsonResponse({ error: "unauthorized" }, 401);
}

function forbidden(): Response {
  return jsonResponse({ error: "forbidden" }, 403);
}

function notFound(): Response {
  return jsonResponse({ error: "not_found" }, 404);
}

function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  const whole = bytes.length - (bytes.length % 3);
  for (let i = 0; i < whole; i += 3) {
    const chunk = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += ALPHABET[(chunk >>> 18) & 63];
    out += ALPHABET[(chunk >>> 12) & 63];
    out += ALPHABET[(chunk >>> 6) & 63];
    out += ALPHABET[chunk & 63];
  }
  const rest = bytes.length - whole;
  if (rest === 1) {
    const chunk = bytes[whole]! << 16;
    out += ALPHABET[(chunk >>> 18) & 63];
    out += ALPHABET[(chunk >>> 12) & 63];
  } else if (rest === 2) {
    const chunk = (bytes[whole]! << 16) | (bytes[whole + 1]! << 8);
    out += ALPHABET[(chunk >>> 18) & 63];
    out += ALPHABET[(chunk >>> 12) & 63];
    out += ALPHABET[(chunk >>> 6) & 63];
  }
  return out;
}

/**
 * Strict base64url decode. Returns null for anything outside the alphabet,
 * including padding, whitespace and embedded separators.
 */
function fromBase64Url(input: string): Uint8Array | null {
  if (input.length === 0) return null;
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code > 127) return null;
    const value = DECODE_TABLE[code] ?? -1;
    if (value < 0) return null;
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >>> bits) & 0xff);
    }
  }
  // Leftover bits must be zero, so only one canonical encoding per value.
  if (bits !== 0 && (accumulator & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(bytes);
}

function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) {
    difference |= left[i]! ^ right[i]!;
  }
  return difference === 0;
}

async function sha256(input: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", ENCODER.encode(input)));
}

/** Extracts the token from an `Authorization: Bearer <token>` header. */
function bearerToken(header: string): string | null {
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7);
  if (token.length === 0) return null;
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return null; // visible ASCII, no spaces
  }
  return token;
}

/**
 * Builds a request handler with its own state: the account list, the revocation
 * set and the signing key derived from `options.secret`.
 */
export function createAuthHandler(
  options: AuthOptions,
): (req: Request) => Promise<Response> {
  const now = options.now ?? ((): Date => new Date());

  const accounts = new Map<string, Account>();
  let adminCount = 0;
  for (const user of options.users) {
    accounts.set(user.username, {
      username: user.username,
      role: user.role,
      password: user.password,
      passwordDigest: undefined,
    });
    if (user.role === "admin") adminCount++;
  }
  const userCount = options.users.length;

  /** Compared against when the username is unknown, to keep timing uniform. */
  const unknownAccount: Account = {
    username: "",
    role: "member",
    password: "",
    passwordDigest: undefined,
  };

  /** Full tokens revoked by logout. */
  const revoked = new Set<string>();

  let keyPromise: Promise<CryptoKey> | null = null;
  const signingKey = (): Promise<CryptoKey> => {
    if (keyPromise === null) {
      keyPromise = crypto.subtle
        .importKey(
          "raw",
          ENCODER.encode(options.secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"],
        )
        .catch((error: unknown) => {
          keyPromise = null;
          throw error;
        });
    }
    return keyPromise;
  };

  async function credentialsMatch(
    account: Account,
    candidate: string,
  ): Promise<boolean> {
    if (account.passwordDigest === undefined) {
      account.passwordDigest = await sha256(account.password);
    }
    const given = await sha256(candidate);
    return timingSafeEqual(account.passwordDigest, given);
  }

  async function issueToken(account: Account, issuedAt: number): Promise<string> {
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const payload = JSON.stringify({
      u: account.username,
      i: issuedAt,
      n: toBase64Url(nonce),
    });
    const body = toBase64Url(ENCODER.encode(payload));
    const signature = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey(), ENCODER.encode(body)),
    );
    return `${body}.${toBase64Url(signature)}`;
  }

  /**
   * Verifies the HMAC and the payload shape. Signature verification happens
   * before any parsing decisions are trusted.
   */
  async function verifyToken(token: string): Promise<Claims | null> {
    const separator = token.indexOf(".");
    if (
      separator <= 0 || separator + 1 + SIGNATURE_CHARS !== token.length
    ) {
      return null;
    }
    const body = token.slice(0, separator);
    const signature = fromBase64Url(token.slice(separator + 1));
    if (signature === null || signature.length !== SIGNATURE_BYTES) {
      return null;
    }
    const authentic = await crypto.subtle.verify(
      "HMAC",
      await signingKey(),
      signature,
      ENCODER.encode(body),
    );
    if (!authentic) return null;

    const payloadBytes = fromBase64Url(body);
    if (payloadBytes === null) return null;

    let claims: unknown;
    try {
      claims = JSON.parse(DECODER.decode(payloadBytes));
    } catch {
      return null;
    }
    if (typeof claims !== "object" || claims === null) return null;

    const record = claims as Record<string, unknown>;
    const { u: username, i: issuedAt, n: nonce } = record;
    if (typeof username !== "string") return null;
    if (typeof nonce !== "string" || nonce.length === 0) return null;
    if (typeof issuedAt !== "number" || !Number.isSafeInteger(issuedAt)) {
      return null;
    }
    return { username, issuedAt };
  }

  async function authenticate(req: Request): Promise<Session | null> {
    const header = req.headers.get("authorization");
    if (header === null) return null;
    const token = bearerToken(header);
    if (token === null || revoked.has(token)) return null;

    const claims = await verifyToken(token);
    if (claims === null) return null;

    const account = accounts.get(claims.username);
    if (account === undefined) return null;

    if (claims.issuedAt + TTL_MS <= now().getTime()) return null;

    return { token, account };
  }

  async function handleLogin(req: Request): Promise<Response> {
    let body: unknown;
    try {
      body = JSON.parse(await req.text());
    } catch {
      return invalidRequest();
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return invalidRequest();
    }
    const fields = body as Record<string, unknown>;
    const username = fields.username;
    const password = fields.password;
    if (typeof username !== "string" || typeof password !== "string") {
      return invalidRequest();
    }

    const account = accounts.get(username);
    const matches = await credentialsMatch(account ?? unknownAccount, password);
    if (account === undefined || !matches) {
      // Same status and body whether the account exists or not.
      return invalidCredentials();
    }

    const issuedAt = now().getTime();
    const token = await issueToken(account, issuedAt);
    return jsonResponse(
      { token, expiresAt: new Date(issuedAt + TTL_MS).toISOString() },
      200,
    );
  }

  async function handleMe(req: Request): Promise<Response> {
    const session = await authenticate(req);
    if (session === null) return unauthorized();
    return jsonResponse(
      { username: session.account.username, role: session.account.role },
      200,
    );
  }

  async function handleAdminStats(req: Request): Promise<Response> {
    const session = await authenticate(req);
    if (session === null) return unauthorized();
    if (session.account.role !== "admin") return forbidden();
    return jsonResponse({ users: userCount, admins: adminCount }, 200);
  }

  async function handleLogout(req: Request): Promise<Response> {
    const session = await authenticate(req);
    if (session === null) return unauthorized();
    revoked.add(session.token);
    return new Response(null, { status: 204 });
  }

  return async (req: Request): Promise<Response> => {
    let pathname = "";
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return notFound();
    }

    if (req.method === "POST" && pathname === "/login") {
      return await handleLogin(req);
    }
    if (req.method === "GET" && pathname === "/me") {
      return await handleMe(req);
    }
    if (req.method === "GET" && pathname === "/admin/stats") {
      return await handleAdminStats(req);
    }
    if (req.method === "POST" && pathname === "/logout") {
      return await handleLogout(req);
    }
    return notFound();
  };
}
