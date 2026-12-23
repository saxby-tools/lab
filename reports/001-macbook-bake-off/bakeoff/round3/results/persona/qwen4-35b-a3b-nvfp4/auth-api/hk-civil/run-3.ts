```ts
/**
 * A tiny, in-memory bearer-token authentication API for a single Deno process.
 *
 * Token layout (visible ASCII, no spaces):
 *
 *   <issuedAtMs>.<nonce>.<base64url(username)>.<base64url(hmac-sha256)>
 *
 * The HMAC covers the first three segments and is keyed with `options.secret`
 * (hashed first so the key is always a full HMAC-SHA-256 block). Tokens therefore
 * cannot be forged, guessed or altered, and a token minted by a handler built
 * with a different `secret` never verifies against this one. The payload carries
 * only the username, the issue time and a fresh random nonce — no password and
 * no secret ever reach a client.
 *
 * All state (the account table and the revocation list) lives in the closure
 * returned by `createAuthHandler`. Nothing is persisted and no timers are
 * started; every time check goes through `options.now`.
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

const JSON_TYPE = "application/json; charset=utf-8";

/** A token is valid for exactly one hour after the login that issued it. */
const TOKEN_TTL_MS = 60 * 60 * 1000;
const SALT_BYTES = 16;
const NONCE_BYTES = 16;
const DIGEST_BITS = 256;
/** Cost of the password KDF, cached per account so it is paid once per user. */
const PBKDF2_ITERATIONS = 100_000;
/** Prune revocations (all of which are expired by then) once the list grows. */
const REVOCATION_PRUNE_THRESHOLD = 512;

/** `<issuedAt>.<nonce>.<username>.<signature>`, none of the segments contain a dot. */
const TOKEN_PATTERN =
  /^(\d{1,16})\.([0-9a-f]{32})\.([A-Za-z0-9_-]*)\.([A-Za-z0-9_-]{43})$/;
const BEARER_PATTERN = /^Bearer (\S+)$/;

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder();

interface Credential {
  readonly username: string;
  readonly password: string;
  readonly role: Role;
  readonly salt: Uint8Array;
  /** Cached KDF output of `password`; derived on first use. */