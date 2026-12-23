## Design notes (in brief)

* **Key derivation** — the master password is stretched with PBKDF2‑HMAC‑SHA256 (200 000 iterations, random 16‑byte salt) into an AES‑GCM‑256 key. The salt lives in a small metadata record so any new store over the same storage re‑derives the *same* key; a different password derives a different key, so decryption (and therefore `get`) fails.
* **Key layout** — every secret gets exactly one storage key built from an *injective* escape encoding of `(owner, name)`, so no pair can ever collide with another pair (and no index record is needed for `list`).
* **Tamper detection** — the storage key itself is used as AES‑GCM *additional authenticated data*. A record only authenticates under the exact `(owner, name)` it was written under, so copying, moving, editing, truncating or injecting a record makes `get` throw.
* **Value codec** — values are encoded to ASCII‑safe bytes with a reversible escaping scheme rather than `TextEncoder`, because `TextEncoder` silently rewrites unpaired surrogates and would not round‑trip every legal JavaScript string.

```ts
/**
 * Server-side secret store for many owners, backed by an untrusted
 * key/value store.
 *
 * Threat model: the caller may read and modify every byte of the backend.
 *
 *  - Confidentiality: values are encrypted with AES-GCM-256 using a key
 *    derived from the master password via PBKDF2-SHA256. An attacker with
 *    read access to the backend learns nothing about a value except its
 *    approximate length.
 *  - Isolation: each secret lives under a storage key that is an injective
 *    function of (owner, name). Two different (owner, name) pairs never share
 *    a key, so one owner's secret can never be served to another.
 *  - Integrity: the storage key is bound in as AES-GCM additional
 *    authenticated data (AAD). Any modification of a record - flipping bytes,
 *    truncating it, or copying a different secret's record over it - makes
 *    `get` throw instead of returning a value.
 */

export interface KeyValueStorage {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

export interface SecretStoreOptions {
  storage: KeyValueStorage;
  masterPassword: string;
}

export interface SecretStore {
  put(owner: string, name: string, value: string): Promise<void>;
  get(owner: string, name: string): Promise<string | undefined>;
  list(owner: string): Promise<string[]>;
  remove(owner: string, name