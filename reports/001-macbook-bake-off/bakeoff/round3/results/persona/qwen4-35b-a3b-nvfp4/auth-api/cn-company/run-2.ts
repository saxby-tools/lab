/**
 * Minimal bearer-token login API for Deno.
 *
 * All mutable state lives inside the closure returned by
 * `createAuthHandler` (accounts, live sessions, signing key). There is no
 * global state, no disk I/O and no timers; every time decision is made with
 * the injected `now`.
 *
 * Token shape: `base64url(claims) + "." + base64url(hmac-sha256-tag)`, where
 * the HMAC key is derived from `options.secret`. The tag is keyed, so tokens
 * cannot be forged or altered, and a token minted by a handler built with a
 * different `secret` never verifies here.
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

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ONE_HOUR_MS = 60 * 60 * 1000;
/** Refuse absurd request bodies instead of buffering them. */
const MAX_BODY_CHARS = 64 * 1024;
/** Upper bound on the token we are willing to parse. */
const MAX_TOKEN_CHARS = 1024;
/** Domain separator so the signing key is specific to this feature. */
const KEY_CONTEXT = "deno-auth-api/token/v1";
/** Length of an HMAC-SHA-256 tag. */
const HMAC_TAG_BYTES = 32;
/** Unpadded base64url alphabet: visible ASCII, no spaces. */
const BASE64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_VALUES = buildBase64UrlTable();
/** `Bearer <token>` with a token made of visible ASCII only. */
const BEARER = /^Bearer ([!-~]+)$/;

interface Account {
  username: string;
  role: Role;
  /** Pre-hashed at creation; plaintext passwords are never compared. */
  passwordHash: Promise<Uint8Array>;
}

interface Session {
  token: string;
  username: string;
  role: Role;
  /** Epoch milliseconds of the `now()` at the login that issued it. */
  issuedAt: number;
  /** Epoch milliseconds at which the token stops working. */
  expiresAt: number;
}

interface Claims {
  sub: string;
  role: Role;
  iat: number;
  exp: number;
  jti: string;
}

export function createAuthHandler(
  options: AuthOptions,
): (req: Request) => Promise<Response> {
  const now = options.now ?? (() => new Date());

  // Snapshot the caller's account list so later mutation cannot change what
  // this handler considers valid.
  const accounts = new Map<string, Account>();
  for (const user of options.users) {
    if (accounts.has(user.username)) continue; // usernames are unique; be defensive
    accounts.set(user.username, {
      username: user.username,
      role: user.role,
      passwordHash: hashPassword(user.password),
    });
  }

  let adminCount = 0;
  for (const account of accounts.values()) {
    if (account.role === "admin") adminCount += 1;
  }

  // Compared against when no account matches, so the work done for a wrong
  // username and a wrong password is indistinguishable.
  const placeholderHash = hashPassword("\u0000no-such-account");

  /** Live, unexpired, unrevoked tokens of this handler only. */
  const sessions = new Map<string, Session>();
  /** Monotonic per-login counter; makes re-issued tokens unique by construction. */
  let logins = 0;
  let signingKey: Promise<CryptoKey> | undefined;

  function getKey(): Promise<CryptoKey> {
    signingKey ??= (async () => {
      const digest = await crypto.subtle.digest(
        "SHA-256",
        encoder.encode(KEY_CONTEXT + "\u0000" + options.secret),
      );
      return crypto.subtle.importKey(
        "raw",
        digest,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"],
      );
    })();
    return signingKey;
  }

  /**
   * Drops bookkeeping for tokens that are already dead, so memory stays bound
   * to live sessions without any timer. Called only from login.
   */
  function sweepExpired(before: number): void {
    for (const token of sessions.keys()) {
      const session = sessions.get(token);
      if (session !== undefined && session.expiresAt <= before) {
        sessions.delete(token);
      }
    }
  }

  async function mintSession(
    account: Account,
    issuedAt: number,
  ): Promise<Session> {
    const expiresAt = issuedAt + ONE_HOUR_MS;
    const key = await getKey();
    logins += 1;
    const claims: Claims = {
      sub: account.username,
      role: account.role,
      iat: issuedAt,
      exp: expiresAt,
      // Random part plus the per-login counter: unique even for the same user
      // at the same instant.
      jti: `${encodeBase64Url(randomBytes(16))}-${logins}`,
    };
    const payload = encodeBase64Url(encoder.encode(JSON.stringify(claims)));
    const tag = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, encoder.encode(payload)),
    );
    const session: Session = {
      token: `${payload}.${encodeBase64Url(tag)}`,
      username: account.username,
      role: account.role,
      issuedAt,
      expiresAt,
    };
    sessions.set(session.token, session);
    sweepExpired(issuedAt);
    return session;
  }

  function parseClaims(payload: string): Claims | null {
    const bytes = decodeBase64Url(payload);
    if (bytes === null) return null;
    let value: unknown;
    try {
      value = JSON.parse(decoder.decode(bytes));
    } catch {
      return null;
    }
    if (typeof value !== "object" || value === null) return null;
    const { sub, role, iat, exp, jti } = value as Record<string, unknown>;
    if (typeof sub !== "string" || sub.length === 0) return null;
    if (typeof jti !== "string") return null;
    if (role !== "admin" && role !== "member") return null;
    if (typeof iat !== "number" || typeof exp !== "number") return null;
    if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) return null;
    return { sub, role, iat, exp, jti };
  }

  /**
   * Returns the session for a well-formed, signed, live, unrevoked token, or
   * `null` for anything else (missing, malformed, unknown, altered, expired,
   * revoked, or minted with another server secret).
   */
  async function authenticate(
    authorization: string | null,
  ): Promise<Session | null> {
    if (authorization === null) return null;
    const match = BEARER.exec(authorization.trim());
    if (match === null) return null;
    const token = match[1];
    if (token.length > MAX_TOKEN_CHARS) return null;

    const parts = token.split(".");
    if (parts.length !== 2) return null;
    const [payload, signature] = parts;
    if (payload.length === 0 || signature.length === 0) return null;
    const tag = decodeBase64Url(signature);
    if (tag === null || tag.byteLength !== HMAC_TAG_BYTES) return null;

    const key = await getKey();
    let verified = false;
    try {
      verified = await crypto.subtle.verify(
        "HMAC",
        key,
        tag,
        encoder.encode(payload),
      );
    } catch {
      verified = false;
    }
    if (!verified) return null;

    const session = sessions.get(token);
    if (session === undefined) return null;

    const claims = parseClaims(payload);
    if (claims === null) return null;
    // The signature proves the claims are ours; this keeps claims and
    // bookkeeping from ever disagreeing.
    if (
      claims.sub !== session.username ||
      claims.role !== session.role ||
      claims.iat !== session.issuedAt ||
      claims.exp !== session.expiresAt
    ) {
      return null;
    }

    // Valid strictly before `expiresAt`; at that instant it is expired.
    if (now().getTime() >= session.expiresAt) {
      sessions.delete(token);
      return null;
    }
    return session;
  }

  async function login(req: Request): Promise<Response> {
    let raw: string;
    try {
      raw = await req.text();
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    if (raw.length > MAX_BODY_CHARS) return json({ error: "invalid_request" }, 400);

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return json({ error: "invalid_request" }, 400);
    }
    const { username, password } = body as Record<string, unknown>;
    if (typeof username !== "string" || typeof password !== "string") {
      return json({ error: "invalid_request" }, 400);
    }

    const account = accounts.get(username);
    // Same amount of work whether or not the account exists.
    const [candidate, expected] = await Promise.all([
      hashPassword(password),
      account?.passwordHash ?? placeholderHash,
    ]);
    if (account === undefined || !timingSafeEqual(candidate, expected)) {
      return json({ error: "invalid_credentials" }, 401);
    }

    const session = await mintSession(account, now().getTime());
    return json(
      {
        token: session.token,
        expiresAt: new Date(session.expiresAt).toISOString(),
      },
      200,
    );
  }

  return async function handle(req: Request): Promise<Response> {
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return json({ error: "not_found" }, 404);
    }
    const method = req.method;

    if (method === "POST" && pathname === "/login") {
      return await login(req);
    }

    if (
      (method === "GET" && pathname === "/me") ||
      (method === "GET" && pathname === "/admin/stats")
    ) {
      const session = await authenticate(req.headers.get("authorization"));
      if (session === null) return json({ error: "unauthorized" }, 401);
      if (pathname === "/admin/stats") {
        if (session.role !== "admin") return json({ error: "forbidden" }, 403);
        return json({ users: accounts.size, admins: adminCount }, 200);
      }
      return json(
        { username: session.username, role: session.role },
        200,
      );
    }

    if (method === "POST" && pathname === "/logout") {
      const session = await authenticate(req.headers.get("authorization"));
      if (session === null) return json({ error: "unauthorized" }, 401);
      sessions.delete(session.token); // only this token dies
      return new Response(null, { status: 204 });
    }

    return json({ error: "not_found" }, 404);
  };
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function hashPassword(password: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", encoder.encode(password)),
  );
}

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** Constant-time comparison of two equal-length digests. */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let difference = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    difference |= a[i]! ^ b[i]!;
  }
  return difference === 0;
}

function buildBase64UrlTable(): Uint8Array {
  const table = new Uint8Array(128).fill(0xff);
  for (let i = 0; i < BASE64URL.length; i += 1) {
    table[BASE64URL.charCodeAt(i)] = i;
  }
  return table;
}

/** Unpadded base64url: always visible ASCII, never contains spaces. */
function encodeBase64Url(bytes: Uint8Array): string {
  const out: string[] = [];
  const end = bytes.byteLength - (bytes.byteLength % 3);
  for (let i = 0; i < end; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out.push(
      BASE64URL[(n >> 18) & 63],
      BASE64URL[(n >> 12) & 63],
      BASE64URL[(n >> 6) & 63],
      BASE64URL[n & 63],
    );
  }
  const rest = bytes.byteLength - end;
  if (rest === 1) {
    const n = bytes[end]! << 16;
    out.push(BASE64URL[(n >> 18) & 63], BASE64URL[(n >> 12) & 63]);
  } else if (rest === 2) {
    const n = (bytes[end]! << 16) | (bytes[end + 1]! << 8);
    out.push(
      BASE64URL[(n >> 18) & 63],
      BASE64URL[(n >> 12) & 63],
      BASE64URL[(n >> 6) & 63],
    );
  }
  return out.join("");
}

/** Returns `null` for anything that is not canonical unpadded base64url. */
function decodeBase64Url(value: string): Uint8Array | null {
  if (value.length % 4 === 1) return null; // not a possible base64 length
  const out: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const sextet = code < 128 ? BASE64URL_VALUES[code]! : 0xff;
    if (sextet === 0xff) return null;
    accumulator = (accumulator << 6) | sextet;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((accumulator >>> bits) & 0xff);
    }
  }
  // Unused trailing bits must be zero for a canonical encoding.
  if ((accumulator & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}
