/**
 * A small, self-contained bearer-token auth API for Deno.
 *
 * Design
 * ------
 * `createAuthHandler` closes over everything it needs, so the handler is
 * independent of any globals or module state:
 *
 *   - a snapshot of the account list (usernames are unique and fixed),
 *   - a session table mapping random session ids to `{username, role, issuedAt}`,
 *   - an HMAC signing key derived from `options.secret`.
 *
 * A token is `base64url(payload) + "." + base64url(HMAC-SHA256(payload))`, where
 * the payload is a tiny JSON object holding the username, the issuing instant
 * (epoch milliseconds from `now()`) and a 192-bit random session id.  Every
 * authenticated request must pass two independent checks:
 *
 *   1. the HMAC has to verify against this handler's key, so a token produced by
 *      a handler built with a different `secret` fails immediately;
 *   2. the session id must still be present in this handler's session table, so
 *      logout can revoke exactly one token and nothing else.
 *
 * Neither the password nor the secret is ever encoded into a token: the payload
 * carries only a username, a timestamp and randomness, and it is base64url'd.
 *
 * Time is read exclusively through `options.now()`.  Expiry is
 * `issuedAt + 1h`, and a token is expired at that instant.  Nothing is scheduled:
 * expired sessions are inert (rejected on every use) and are simply garbage
 * collected when the handler is discarded.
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

/** One hour, in milliseconds. */
const TOKEN_TTL_MS = 60 * 60 * 1000;

/** Longest token this handler is willing to parse; issued tokens are far shorter. */
const MAX_TOKEN_LENGTH = 4096;

/** Bytes of randomness behind each session id (192 bits). */
const SESSION_ID_BYTES = 24;

const UTF8 = new TextEncoder();
const DECODER = new TextDecoder();

/**
 * Hashed in place of a real password when the username is unknown, so the
 * unknown-account path costs exactly the same crypto as the known-account path.
 */
const UNKNOWN_PASSWORD = "\u0000no-such-account";

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const B64URL_INDEX: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64URL.length; i += 1) table[B64URL.charCodeAt(i)] = i;
  return table;
})();

const INVALID_REQUEST = { error: "invalid_request" } as const;
const INVALID_CREDENTIALS = { error: "invalid_credentials" } as const;
const UNAUTHORIZED = { error: "unauthorized" } as const;
const FORBIDDEN = { error: "forbidden" } as const;
const NOT_FOUND = { error: "not_found" } as const;

interface Account {
  readonly username: string;
  readonly password: string;
  readonly role: Role;
}

interface Session {
  readonly username: string;
  readonly role: Role;
  /** Epoch milliseconds reported by `now()` at the login that issued the token. */
  readonly issuedAt: number;
}

interface Grant {
  /** Session id, i.e. the session table key used to revoke this token. */
  readonly id: string;
  readonly session: Session;
}

function base64UrlEncode(bytes: Uint8Array): string {
  const chars: string[] = [];
  const size = bytes.length;
  let i = 0;
  for (; size - i >= 3; i += 3) {
    const bits = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    chars.push(
      B64URL[(bits >>> 18) & 63],
      B64URL[(bits >>> 12) & 63],
      B64URL[(bits >>> 6) & 63],
      B64URL[bits & 63],
    );
  }
  const rest = size - i;
  if (rest === 1) {
    const bits = bytes[i] << 16;
    chars.push(B64URL[(bits >>> 18) & 63], B64URL[(bits >>> 12) & 63]);
  } else if (rest === 2) {
    const bits = (bytes[i] << 16) | (bytes[i + 1] << 8);
    chars.push(
      B64URL[(bits >>> 18) & 63],
      B64URL[(bits >>> 12) & 63],
      B64URL[(bits >>> 6) & 63],
    );
  }
  return chars.join("");
}

function base64UrlDecode(text: string): Uint8Array | undefined {
  const bytes = new Uint8Array(Math.ceil((text.length * 3) / 4));
  let length = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 127) return undefined;
    const value = B64URL_INDEX[code];
    if (value < 0) return undefined;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[length] = (buffer >>> bits) & 0xff;
      buffer &= (1 << bits) - 1;
      length += 1;
    }
  }
  return bytes.subarray(0, length);
}

/** Branch-free-ish comparison; does not bail out on the first differing byte. */
function timingSafeEqual(left: Uint8Array, right: Uint8Array): boolean {
  let delta = left.length ^ right.length;
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i += 1) {
    delta |= left[i] ^ right[i];
  }
  return delta === 0;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

function newSessionId(): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(SESSION_ID_BYTES)));
}

/** Derive the HMAC key from the server secret, with domain separation. */
async function deriveSigningKey(secret: string): Promise<CryptoKey> {
  const material = await sha256(UTF8.encode(`deno-auth/v1\u0000${secret}`));
  return await crypto.subtle.importKey(
    "raw",
    material,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

/** `Bearer <token>` -> token, or undefined if the header is not of that form. */
function bearerToken(header: string): string | undefined {
  const separator = header.indexOf(" ");
  if (separator < 1) return undefined;
  if (header.slice(0, separator).toLowerCase() !== "bearer") return undefined;
  const token = header.slice(separator + 1);
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return undefined;
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    // Visible ASCII only, which also rules out whitespace inside the token.
    if (code < 0x21 || code > 0x7e) return undefined;
  }
  return token;
}

/** Pathname of the request URL, ignoring query and fragment. */
function requestPathname(req: Request): string {
  const url = req.url;
  try {
    return new URL(url).pathname;
  } catch {
    // Tolerate a bare path (e.g. "/login?a=1") instead of throwing.
    const cut = url.search(/[?#]/);
    return cut === -1 ? url : url.slice(0, cut);
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export function createAuthHandler(
  options: AuthOptions,
): (req: Request) => Promise<Response> {
  const clock: () => Date = options.now ?? (() => new Date());

  // Snapshot the fixed account list so later mutation of the caller's array
  // cannot change how this handler authenticates anybody.
  const accounts = new Map<string, Account>();
  for (const user of options.users) {
    accounts.set(user.username, {
      username: user.username,
      password: user.password,
      role: user.role,
    });
  }

  let adminCount = 0;
  for (const account of accounts.values()) {
    if (account.role === "admin") adminCount += 1;
  }

  /** Live sessions, keyed by session id. Revoking means deleting one key. */
  const sessions = new Map<string, Session>();

  /** HMAC key, derived from the secret on first use and reused afterwards. */
  let keyPromise: Promise<CryptoKey> | undefined;

  function signingKey(): Promise<CryptoKey> {
    if (keyPromise === undefined) {
      keyPromise = deriveSigningKey(options.secret).catch((error: unknown) => {
        keyPromise = undefined;
        throw error;
      });
    }
    return keyPromise;
  }

  async function issueToken(
    id: string,
    username: string,
    issuedAt: number,
  ): Promise<string> {
    const claims = UTF8.encode(JSON.stringify({ u: username, i: issuedAt, n: id }));
    const mac = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey(), claims),
    );
    return `${base64UrlEncode(claims)}.${base64UrlEncode(mac)}`;
  }

  /** Resolve a request's bearer token to its session, or undefined if unusable. */
  async function authenticate(req: Request): Promise<Grant | undefined> {
    const header = req.headers.get("Authorization");
    if (header === null) return undefined;

    const token = bearerToken(header);
    if (token === undefined) return undefined;

    const dot = token.indexOf(".");
    if (dot <= 0 || dot === token.length - 1) return undefined;
    if (token.indexOf(".", dot + 1) !== -1) return undefined;

    const claimsBytes = base64UrlDecode(token.slice(0, dot));
    const macBytes = base64UrlDecode(token.slice(dot + 1));
    if (claimsBytes === undefined || macBytes === undefined) return undefined;

    let signatureValid = false;
    try {
      signatureValid = await crypto.subtle.verify(
        "HMAC",
        await signingKey(),
        macBytes,
        claimsBytes,
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) return undefined;

    let claims: unknown;
    try {
      claims = JSON.parse(DECODER.decode(claimsBytes));
    } catch {
      return undefined;
    }
    if (typeof claims !== "object" || claims === null || Array.isArray(claims)) {
      return undefined;
    }
    const { u: username, i: issuedAt, n: id } = claims as Record<string, unknown>;
    if (typeof username !== "string") return undefined;
    if (typeof issuedAt !== "number") return undefined;
    if (typeof id !== "string") return undefined;

    const session = sessions.get(id);
    if (session === undefined) return undefined;
    // The signed claims must agree with the stored session.
    if (session.username !== username || session.issuedAt !== issuedAt) {
      return undefined;
    }
    // Expired at, and after, the instant one hour past the issuing `now()`.
    if (clock().getTime() >= session.issuedAt + TOKEN_TTL_MS) return undefined;

    return { id, session };
  }

  async function handleLogin(req: Request): Promise<Response> {
    let raw: string;
    try {
      raw = await req.text();
    } catch {
      return json(400, INVALID_REQUEST);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return json(400, INVALID_REQUEST);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return json(400, INVALID_REQUEST);
    }

    const { username, password } = parsed as Record<string, unknown>;
    if (typeof username !== "string" || typeof password !== "string") {
      return json(400, INVALID_REQUEST);
    }

    const account = accounts.get(username);
    // Compare fixed-size digests in constant time, and do the same amount of
    // work whether or not the account exists.
    const presented = await sha256(UTF8.encode(password));
    const expected = await sha256(UTF8.encode(account?.password ?? UNKNOWN_PASSWORD));
    if (account === undefined || !timingSafeEqual(presented, expected)) {
      return json(401, INVALID_CREDENTIALS);
    }

    const issuedAt = clock().getTime();
    let id = newSessionId();
    while (sessions.has(id)) id = newSessionId(); // redraw on a random collision
    const token = await issueToken(id, account.username, issuedAt);

    // Publish the session only once its token can be built.
    sessions.set(id, {
      username: account.username,
      role: account.role,
      issuedAt,
    });

    return json(200, {
      token,
      expiresAt: new Date(issuedAt + TOKEN_TTL_MS).toISOString(),
    });
  }

  return async function authHandler(req: Request): Promise<Response> {
    const method = req.method;
    const pathname = requestPathname(req);

    if (method === "POST" && pathname === "/login") {
      return await handleLogin(req);
    }

    if (method === "GET" && pathname === "/me") {
      const grant = await authenticate(req);
      if (grant === undefined) return json(401, UNAUTHORIZED);
      return json(200, {
        username: grant.session.username,
        role: grant.session.role,
      });
    }

    if (method === "GET" && pathname === "/admin/stats") {
      const grant = await authenticate(req);
      if (grant === undefined) return json(401, UNAUTHORIZED);
      if (grant.session.role !== "admin") return json(403, FORBIDDEN);
      return json(200, { users: accounts.size, admins: adminCount });
    }

    if (method === "POST" && pathname === "/logout") {
      const grant = await authenticate(req);
      if (grant === undefined) return json(401, UNAUTHORIZED);
      sessions.delete(grant.id);
      return new Response(null, { status: 204 });
    }

    return json(404, NOT_FOUND);
  };
}
