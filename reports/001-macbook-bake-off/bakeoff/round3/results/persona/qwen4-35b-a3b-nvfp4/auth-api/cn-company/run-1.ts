## `solution.ts`

```ts
/**
 * A tiny in-memory bearer-token login API.
 *
 * Design notes
 * ------------
 * * A token is `base64url(payload) + "." + base64url(hmac-sha256(secret, payload))`.
 *   The payload carries the username, the issue instant and a random nonce, so it
 *   cannot be forged, guessed or edited without the per-server secret, and a token
 *   minted by a handler built with a different secret never verifies here.
 * * Nothing secret is inside the token: no password, no secret, only a username
 *   (which the holder already knows) plus timing/nonce material.
 * * Expiry is checked against the injected clock: a token is accepted while
 *   `now() < issuedAt + 1h`, so at exactly one hour it is already expired.
 * * Revoked tokens live in a Map; expired entries are dropped opportunistically
 *   (no timers are started).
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

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
const ONE_HOUR_MS = 60 * 60 * 1000;
const NONCE_BYTES = 16;
const MAX_BODY_BYTES = 64 * 1024;
const REVOKED_CLEANUP_AT = 256;
/** Compared against on every login so unknown usernames cost the same time. */
const PLACEHOLDER_PASSWORD = "\u0000no-such-account";

const BASE64_URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const TOKEN_RE = /^[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{1,128}$/;
const BEARER_RE = /^Bearer[ \t]+(\S+)$/i;

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

const BASE64_URL_VALUES = new Map<string, number>();
for (let index = 0; index < BASE64_URL.length; index += 1) {
  BASE64_URL_VALUES.set(BASE64_URL[index]!, index);
}

interface Session {
  token: string;
  username: string;
  role: Role;
  expiresAtMs: number;
}

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function base64UrlEncode(bytes: Uint8Array): string {
  let out = "";
  let index = 0;
  while (bytes.length - index >= 3) {
    const group =
      (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out += BASE64_URL[(group >> 18