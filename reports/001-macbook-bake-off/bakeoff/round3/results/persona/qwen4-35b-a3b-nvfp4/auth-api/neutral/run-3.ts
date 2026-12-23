```ts
/**
 * A tiny, dependency-free login API for Deno.
 *
 * All mutable state (the account snapshot, the set of revoked tokens, the
 * cached password digests and the signing key) lives in the closure returned
 * by `createAuthHandler`. Nothing is global, nothing is persisted and no
 * timers are started: expiry is decided by comparing timestamps taken from
 * the injected `now` clock.
 *
 * Token format — base64url everywhere, so a token is visible ASCII with no
 * spaces:
 *
 *     <payload>.<mac>
 *
 * `payload` is JSON `{ v, u: username, i: issued-at ms, n: nonce }`. `mac` is
 * HMAC-SHA-256 over the ASCII bytes of `payload`, keyed with a key imported
 * from this handler's `secret`.
 *
 *  - The 16 random nonce bytes make every login mint a distinct token, even
 *    for the same user in the same millisecond.
 *  - The MAC makes any edit to the token detectable, and makes a token minted
 *    by a handler with a different `secret` fail verification.
 *  - Neither the password nor the `secret` ever enters a token.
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

/** A token is valid for one hour after the login that issued it. */
const TOKEN_TTL_MS = 60 * 60 * 1000;
/** Per-login randomness; guarantees distinct tokens. */
const NONCE_BYTES = 16;
/** HMAC-SHA-256 output length. */
const MAC_BYTES = 32;
/** Bound on token length so we never hash unbounded attacker input. */
const MAX_TOKEN_LENGTH = 4096;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
/** `Bearer <token>` and nothing else. */
const BEARER_PATTERN = /^Bearer (\S+)$/;
/** Token parts are unpadded base64url. */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const UTF8 = new TextEncoder();

interface Account {
  username: string;
  password: string;
  role: Role;
}

interface Claims {
  username: string;
  issuedAt: number;
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

const badRequest = (): Response => jsonResponse({ error: "invalid_request" }, 400);
const invalidCredentials = (): Response =>
  jsonResponse({ error: "invalid_credentials" }, 401);
const unauthorized = (): Response => jsonResponse({ error: "unauthorized" }, 401);
const forbidden = (): Response => jsonResponse({ error: "forbidden" }, 403);
const notFound = (): Response => jsonResponse({ error: "not_found" }, 404);
const noContent = (): Response => new Response(null, { status: 204 });

// ---------------------------------------------------------------------------
// Small crypto / encoding helpers
// ---------------------------------------------------------------------------

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!BASE64URL_PATTERN.test(value)) return null;
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Compare two byte strings without leaking their first differing byte. */
function equalsConstantTime(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", UTF8.encode(text)));
}

/**
 * Read a request body as a JSON object. Anything else — a read error, invalid
 * JSON, an array, `null`, a scalar — is reported as `null`.
 */
async function readJsonObject(
  req: Request,
): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

/** Pull the token out of `Authorization: Bearer <token>`, or `null`. */
function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header === null) return null;
  const match = BEARER_PATTERN.exec(header.trim());
  return match === null ? null : match[1];
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------

export function createAuthHandler(
  options: AuthOptions,
): (req: Request) => Promise<Response> {
  const now = options.now ?? (() => new Date());

  // Snapshot the accounts so later mutation of `options.users` cannot change
  // this server. Map keys give exact, case-sensitive username lookups.
  const accounts = new Map<string, Account>();
  for (const user of options.users) {
    accounts.set(user.username, {
      username: user.username,
      password: user.password,
      role: user.role,
    });
  }
  const totalUsers = accounts.size;
  let adminCount = 0;
  for (const account of accounts.values()) {
    if (account.role === "admin") adminCount += 1;
  }

  /** Tokens handed out and then killed by a logout. */
  const revoked = new Set<string>();
  /** Digest of each stored password, computed on first use. */
  const passwordDigests = new Map<string, Uint8Array>();

  // HMAC-SHA-256 keyed with this handler's secret only. Importing a non-empty
  // raw key cannot fail, and the key never escapes this closure, so a token
  // minted with a different `secret` will not verify here.
  const signingKey = crypto.subtle.importKey(
    "raw",
    UTF8.encode(`deno-auth-api/v1/${options.secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );

  async function issueToken(username: string, issuedAt: number): Promise<string> {
    const claims = {
      v: 1,
      u: username,
      i: issuedAt,
      n: toBase64Url(crypto.getRandomValues(new Uint8Array(NONCE_BYTES))),
    };
    const payload = toBase64Url(UTF8.encode(JSON.stringify(claims)));
    const mac = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey, UTF8.encode(payload)),
    );
    return `${payload}.${toBase64Url(mac)}`;
  }

  function parseClaims(payload: string): Claims | null {
    const bytes = fromBase64Url(payload);
    if (bytes === null) return null;
    let claims: unknown;
    try {
      claims = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
    if (typeof claims !== "object" || claims === null) return null;
    const record = claims as Record<string, unknown>;
    if (record["v"] !== 1) return null;
    if (typeof record["u"] !== "string" || record["u"].length === 0) return null;
    if (typeof record["i"] !== "number" || !Number.isSafeInteger(record["i"])) {
      return null;
    }
    if (typeof record["n"] !== "string") return null;
    return { username: record["u"], issuedAt: record["i"] };
  }

  /**
   * Resolve a presented token to its account, or `null` when the token is
   * malformed, forged, altered, expired, revoked or unknown.
   */
  async function accountForToken(
    token: string,
    currentTime: number,
  ): Promise<Account | null> {
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
    const separator = token.indexOf(".");
    if (separator < 1 || separator === token.length - 1) return null;
    const payload = token.slice(0, separator);
    const mac = fromBase64Url(token.slice(separator + 1));
    if (mac === null || mac.length !== MAC_BYTES) return null;

    // The MAC is checked before the payload is looked at in any other way.
    const verified = await crypto.subtle.verify(
      "HMAC",
      await signingKey,
      mac,
      UTF8.encode(payload),
    );
    if (!verified) return null;

    const claims = parseClaims(payload);
    if (claims === null) return null;
    if (revoked.has(token)) return null;
    const account = accounts.get(claims.username);
    if (account === undefined) return null;
    // Expired at exactly one hour after the issuing login and after.
    if (claims.issuedAt + TOKEN_TTL_MS <= currentTime) return null;
    return account;
  }

  async function login(req: Request): Promise<Response> {
    const body = await readJsonObject(req);
    if (body === null) return badRequest();
    const username = body["username"];
    const password = body["password"];
    if (typeof username !== "string" || typeof password !== "string") {
      return badRequest();
    }

    const issuedAt = now().getTime();
    const account = accounts.get(username);
    if (account === undefined) {
      // Do comparable work so the answer does not reveal that the name is
      // unknown; the response is identical either way.
      await sha256(password);
      return invalidCredentials();
    }

    const candidate = await sha256(password);
    let expected = passwordDigests.get(username);
    if (expected === undefined) {
      expected = await sha256(account.password);
      passwordDigests.set(username, expected);
    }
    if (!equalsConstantTime(candidate, expected)) return invalidCredentials();

    const token = await issueToken(account.username, issuedAt);
    return jsonResponse(
      { token, expiresAt: new Date(issuedAt + TOKEN_TTL_MS).toISOString() },
      200,
    );
  }

  return async (req: Request): Promise<Response> => {
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return notFound();
    }

    if (req.method === "POST" && pathname === "/login") {
      return await login(req);
    }

    if (req.method === "GET" && pathname === "/me") {
      const token = bearerToken(req);
      if (token === null) return unauthorized();
      const account = await accountForToken(token, now().getTime());
      if (account === null) return unauthorized();
      return jsonResponse({ username: account.username, role: account.role });
    }

    if (req.method === "GET" && pathname === "/admin/stats") {
      const token = bearerToken(req);
      if (token === null) return unauthorized();
      const account = await accountForToken(token, now().getTime());
      if (account === null) return unauthorized();
      if (account