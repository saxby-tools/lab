/**
 * Signed webhook receiver.
 *
 * Self-contained module: it imports nothing and relies only on globals that
 * Deno provides (`Request`, `Response`, `URL`, `TextEncoder`, `TextDecoder`,
 * `crypto.subtle`).
 *
 * A delivery is accepted only when it is:
 *   genuine (HMAC-SHA256 over "<t>.<raw body>" with the shared secret),
 *   recent  (|signed time - now()| <= 300 s, either direction), and
 *   new     (its signature has never produced a 204 before).
 *
 * Every check runs in the documented order and stops at the first problem, so
 * an unauthenticated request never gets to observe any other error.
 */

export interface WebhookOptions {
  /** Shared secret, used as the UTF-8 bytes of the HMAC key. */
  secret: string;
  /** Called with the parsed body of every genuine, unseen delivery. */
  onEvent: (event: unknown) => void | Promise<void>;
  /** Clock used for every time check. Defaults to the system clock. */
  now?: () => Date;
}

/** The only path this handler serves. */
const WEBHOOK_PATH = "/webhook";

/** Maximum clock skew between signing time and receive time, inclusive. */
const MAX_SKEW_MS = 300_000;

/**
 * The whole header, nothing more: two fields, in order, comma separated, no
 * whitespace, lowercase hex. Anything else is malformed.
 */
const SIGNATURE_HEADER = /^t=([0-9]+),v1=([0-9a-f]{64})$/;

const encoder = new TextEncoder();

/** JSON error envelope. Only used for responses that carry a body. */
function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * True when the signed time `t` (decimal seconds, exactly as it appears in the
 * header) is within MAX_SKEW_MS of `at`, past or future. An unusable clock or
 * an unusable timestamp fails closed.
 */
function isFresh(t: string, at: Date): boolean {
  const receivedMs = at.getTime();
  const signedMs = Number(t) * 1000;
  if (!Number.isFinite(receivedMs) || !Number.isFinite(signedMs)) return false;
  return Math.abs(signedMs - receivedMs) <= MAX_SKEW_MS;
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  /**
   * Signatures that have already been acknowledged with a 204.
   *
   * Keyed by the `v1` hex digest. The signing time is part of the signed
   * payload, so the same body re-signed at a different second yields a
   * different `v1`; this key therefore identifies one delivery, not one body.
   * State is per handler, in memory, with no timers.
   */
  const accepted = new Set<string>();

  let keyPromise: Promise<CryptoKey> | null = null;

  /** Constant-time comparison delegated to `crypto.subtle.verify`. */
  async function verifySignature(
    t: string,
    v1: string,
    body: Uint8Array,
  ): Promise<boolean> {
    try {
      keyPromise ??= crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const key = await keyPromise;

      // The signed string is "<t>.<raw body>". Build it as bytes so the exact
      // request bytes are authenticated, whatever they happen to contain.
      const prefix = encoder.encode(`${t}.`);
      const payload = new Uint8Array(prefix.length + body.length);
      payload.set(prefix, 0);
      payload.set(body, prefix.length);

      return await crypto.subtle.verify(
        { name: "HMAC", hash: "SHA-256" },
        key,
        hexToBytes(v1),
        payload,
      );
    } catch {
      // Unusable key or inputs: not genuine.
      return false;
    }
  }

  return async function webhook(req: Request): Promise<Response> {
    // 1. Path (pathname only; the query string is irrelevant).
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return jsonError(404, "not_found");
    }
    if (pathname !== WEBHOOK_PATH) return jsonError(404, "not_found");

    // 2. Method.
    if (req.method !== "POST") return jsonError(405, "method_not_allowed");

    // 3. Signature present, well formed, and matching the raw bytes.
    const header = req.headers.get("Webhook-Signature");
    if (header === null) return jsonError(401, "invalid_signature");

    const match = SIGNATURE_HEADER.exec(header);
    if (match === null) return jsonError(401, "invalid_signature");
    const [, t, v1] = match;

    let body: Uint8Array;
    try {
      body = new Uint8Array(await req.arrayBuffer());
    } catch {
      // Body could not be read: nothing can be authenticated.
      return jsonError(401, "invalid_signature");
    }

    if (!await verifySignature(t, v1, body)) {
      return jsonError(401, "invalid_signature");
    }

    // 4. Freshness, past or future; exactly 300 s is allowed.
    if (!isFresh(t, now())) return jsonError(401, "stale_timestamp");

    // 5. JSON body. Any JSON value is fine, including null, numbers, arrays.
    let event: unknown;
    try {
      event = JSON.parse(new TextDecoder("utf-8", { fatal: true })
        .decode(body));
    } catch {
      return jsonError(400, "invalid_json");
    }

    // 6. Replay.
    if (accepted.has(v1)) return jsonError(409, "replayed");

    // 7. Deliver.
    //
    // The signature is claimed before awaiting, so a concurrent copy of the
    // same delivery cannot reach onEvent while the first is still in flight.
    // The claim is released if delivery fails: such a delivery was not
    // accepted, may be sent again, and must then be handled as new.
    accepted.add(v1);
    try {
      await onEvent(event);
    } catch {
      accepted.delete(v1);
      return jsonError(500, "handler_failed");
    }

    return new Response(null, { status: 204 });
  };
}
