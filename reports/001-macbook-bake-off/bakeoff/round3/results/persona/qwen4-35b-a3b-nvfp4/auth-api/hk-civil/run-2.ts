/**
 * A small, self-contained bearer-token auth handler.
 *
 * Design notes
 * ------------
 * - A token is `base64url(payload) + "." + base64url(mac)`, i.e. only visible
 *   ASCII with no spaces. The payload holds the username, the issue time, a
 *   random nonce and a monotonically increasing counter, so every successful
 *   login yields a different string even at the same instant for the same user.
 * - The MAC is HMAC-SHA-256 over the payload using a key derived from `secret`
 *   (SHA-256 with a domain separator, imported non-extractable). Tokens are
 *   therefore unforgeable and a token from a handler created with a different
 *   `secret` never verifies here. Neither the password nor the `secret` is ever
 *   placed inside a token.
 * - Revocation is a map from SHA-256 fingerprint of a logged-out token to the
 *   instant that token expires; it lives in the handler closure, needs no
 *   timers, and is pruned lazily so memory stays bounded by live sessions.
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

/** A token is valid for exactly one hour. */
const TOKEN_TTL_MS = 60 * 60 * 1000;

/** Domain separator used when deriving the MAC key from `secret`. */
const KEY_LABEL = "deno-auth/v1";

const NONCE_BYTES = 16;

/** `payload.signature`, both base64url, nothing else. */
const TOKEN_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Stand-in used when the account does not exist, so both branches cost the same. */
const UNKNOWN_PASSWORD = "00000000-0000-4000-8000-000000000000";

interface Session {
  username: string;
  issuedAt: number;
  nonce: string;
  sequence: number;
}

interface Grant {
  account: User;
  session: Session;
  token: string;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

const invalidRequest = (): Response => json({ error: "invalid_request" }, 400);
const invalidCredentials = (): Response =>
  json({ error: "invalid_credentials" }, 401);
const unauthorized = (): Response => json({ error: "unauthorized" }, 401);
const forbidden = (): Response => json({ error: "forbidden" }, 403);
const notFound = (): Response => json({ error: "not_found" }, 404);

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!BASE64URL_RE.test(value)) return null;
  const expanded = value.replace(/-/g, "+").replace(/_/g, "/");
  if (expanded.length % 4 === 1) return null;
  const padded = expanded + "=".repeat((4 - (expanded.length % 4)) % 4);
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

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return toHex(new Uint8Array(digest));
}

/**
 * Compares two passwords by hashing first, so the comparison is constant time
 * and leaks neither the match prefix nor the password length.
 */
async function passwordMatches(candidate: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return timingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

function isSession(value: unknown): value is Session {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate["username"] === "string"
    && typeof candidate["issuedAt"] === "number"
    && Number.isFinite(candidate["issuedAt"])
    && typeof candidate["nonce"] === "string"
    && typeof candidate["sequence"] === "number"
    && Number.isFinite(candidate["sequence"]);
}

/** Pathname of the request URL, tolerating relative or odd `req.url` values. */
function pathnameOf(req: Request): string {
  try {
    return new URL(req.url, "http://localhost").pathname;
  } catch {
    const raw = req.url;
    const cut = raw.search(/[?#]/);
    const withoutQuery = cut === -1 ? raw : raw.slice(0, cut);
    const scheme = withoutQuery.indexOf("://");
    if (scheme === -1) return withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
    const start = withoutQuery.indexOf("/", scheme + 3);
    return start === -1 ? "/" : withoutQuery.slice(start);
  }
}

export function createAuthHandler(
  options: AuthOptions,
): (req: Request) => Promise<Response> {
  const clock = options.now ?? ((): Date => new Date());
  const secret = options.secret;

  const accounts = new Map<string, User>();
  for (const user of options.users) {
    accounts.set(user.username, Object.freeze({
      username: user.username,
      password: user.password,
      role: user.role,
    }));
  }
  const userCount = accounts.size;
  let adminCount = 0;
  for (const account of accounts.values()) {
    if (account.role === "admin") adminCount += 1;
  }

  /** SHA-256 of a logged-out token -> the instant that token expires. */
  const revoked = new Map<string, number>();
  let sequence = 0;
  let macKey: Promise<CryptoKey> | undefined;

  const signingKey = (): Promise<CryptoKey> => {
    if (macKey === undefined) {
      const material = crypto.subtle.digest(
        "SHA-256",
        encoder.encode(`${KEY_LABEL}\u0000${secret}`),
      );
      macKey = material.then((bytes) =>
        crypto.subtle.importKey(
          "raw",
          bytes,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        )
      );
    }
    return macKey;
  };

  const sign = async (session: Session): Promise<string> => {
    const payload = toBase64Url(encoder.encode(JSON.stringify(session)));
    const mac = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey(), encoder.encode(payload)),
    );
    return `${payload}.${toBase64Url(mac)}`;
  };

  /**
   * Returns the grant a token stands for, or null for a missing, malformed,
   * forged, altered, expired, revoked or unknown token.
   */
  const authenticate = async (req: Request): Promise<Grant | null> => {
    const header = req.headers.get("authorization");
    if (header === null) return null;

    const parts = header.split(" ");
    if (parts.length !== 2 || parts[0] !== "Bearer") return null;

    const token = parts[1];
    if (!TOKEN_RE.test(token)) return null;

    const [payloadPart, macPart] = token.split(".");
    const payload = fromBase64Url(payloadPart);
    const mac = fromBase64Url(macPart);
    if (payload === null || mac === null) return null;

    const expected = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey(), encoder.encode(payloadPart)),
    );
    if (!timingSafeEqual(mac, expected)) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(payload));
    } catch {
      return null;
    }
    if (!isSession(parsed)) return null;

    const account = accounts.get(parsed.username);
    if (account === undefined) return null;

    // Expired at exactly one hour after the login that issued it.
    if (clock().getTime() - parsed.issuedAt >= TOKEN_TTL_MS) return null;

    if (revoked.has(await sha256Hex(token))) return null;

    return { account, session: parsed, token };
  };

  const login = async (req: Request): Promise<Response> => {
    let payload: unknown;
    try {
      payload = JSON.parse(await req.text());
    } catch {
      return invalidRequest();
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return invalidRequest();
    }

    const fields = payload as Record<string, unknown>;
    const username = fields["username"];
    const password = fields["password"];
    if (typeof username !== "string" || typeof password !== "string") {
      return invalidRequest();
    }

    const account = accounts.get(username);
    const passwordOk = await passwordMatches(
      password,
      account === undefined ? UNKNOWN_PASSWORD : account.password,
    );
    // Same answer, same status and same body whether the account exists or not.
    if (account === undefined || !passwordOk) return invalidCredentials();

    const issuedAt = clock().getTime();
    sequence += 1;
    const session: Session = {
      username: account.username,
      issuedAt,
      nonce: toHex(crypto.getRandomValues(new Uint8Array(NONCE_BYTES))),
      sequence,
    };
    const token = await sign(session);
    return json(
      { token, expiresAt: new Date(issuedAt + TOKEN_TTL_MS).toISOString() },
      200,
    );
  };

  const logout = async (grant: Grant): Promise<Response> => {
    revoked.set(
      await sha256Hex(grant.token),
      grant.session.issuedAt + TOKEN_TTL_MS,
    );
    // Drop bookkeeping for tokens that can no longer be presented anyway.
    const current = clock().getTime();
    for (const [fingerprint, expiresAt] of revoked) {
      if (current >= expiresAt) revoked.delete(fingerprint);
    }
    return new Response(null, { status: 204 });
  };

  return async (req: Request): Promise<Response> => {
    const route = `${req.method} ${pathnameOf(req)}`;

    if (route === "POST /login") return login(req);

    if (
      route === "GET /me" ||
      route === "GET /admin/stats" ||
      route === "POST /logout"
    ) {
      const grant = await authenticate(req);
      if (grant === null) return unauthorized();

      if (route === "POST /logout") return logout(grant);
      if (route === "GET /admin/stats") {
        return grant.account.role === "admin"
          ? json({ users: userCount, admins: adminCount }, 200)
          : forbidden();
      }
      return json({ username: grant.account.username, role: grant.account.role }, 200);
    }

    return notFound();
  };
}
