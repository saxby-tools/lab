/**
 * Signed webhook receiver.
 *
 * A partner service POSTs JSON events to `/webhook` and signs every delivery.
 * The handler below only forwards deliveries that are genuine, unaltered,
 * recent and never accepted before.
 *
 * Checks are applied in this order and we stop at the first problem:
 *   1. path is `/webhook`                      -> else 404 not_found
 *   2. method is `POST`                         -> else 405 method_not_allowed
 *   3. well formed + matching HMAC              -> else 401 invalid_signature
 *   4. signed time within ±300s of `now()`      -> else 401 stale_timestamp
 *   5. body parses as JSON                      -> else 400 invalid_json
 *   6. signature not accepted before            -> else 409 replayed
 *   7. `onEvent` resolved                        -> 204, else 500 handler_failed
 *
 * All state lives in this closure: one lazily imported HMAC key and the set of
 * signatures that have already been answered with 204. No timers are started;
 * the replay bookkeeping ages entries out lazily on each request, which is
 * enough because an entry stops being replayable as soon as it leaves the
 * skew window.
 */

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

const WEBHOOK_PATH = "/webhook";
const SIGNATURE_HEADER = "webhook-signature";

/** A delivery is genuine only within 300 seconds of the current time. */
const MAX_SKEW_MS = 300_000;

/** `t=<seconds>,v1=<64 lowercase hex>`: exactly two fields, in order, no spaces. */
const SIGNATURE_HEADER_PATTERN = /^t=(\d+),v1=([0-9a-f]{64})$/;

const HEX_DIGITS = "0123456789abcdef";

function jsonResponse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += HEX_DIGITS.charAt(byte >>> 4);
    hex += HEX_DIGITS.charAt(byte & 0x0f);
  }
  return hex;
}

/** Constant-time comparison of two hex digests: no early exit on mismatch. */
function equalHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

function parseSignatureHeader(
  header: string | null,
): { timestamp: string; signature: string } | null {
  if (header === null) return null;
  const match = SIGNATURE_HEADER_PATTERN.exec(header);
  if (match === null) return null;
  return { timestamp: match[1] as string, signature: match[2] as string };
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent, now = () => new Date() } = options;
  const utf8 = new TextEncoder();

  // Importing the key is asynchronous but `createWebhookHandler` is not, so the
  // key is imported on the first delivery and reused afterwards.
  let key: Promise<CryptoKey> | undefined;
  const getKey = (): Promise<CryptoKey> =>
    (key ??= crypto.subtle.importKey(
      "raw",
      utf8.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    ));

  /** Accepted signature -> signed time in ms (insertion ordered). */
  const accepted = new Map<string, number>();

  const dropExpired = (nowMs: number): void => {
    for (const [signature, signedMs] of accepted) {
      // A delivery signed at `signedMs` can only be replayed while it is still
      // inside the skew window; past that it can never be accepted again.
      if (nowMs > signedMs + MAX_SKEW_MS) accepted.delete(signature);
    }
  };

  return async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (pathname !== WEBHOOK_PATH) return jsonResponse(404, "not_found");
    if (req.method !== "POST") return jsonResponse(405, "method_not_allowed");

    const header = parseSignatureHeader(req.headers.get(SIGNATURE_HEADER));
    if (header === null) return jsonResponse(401, "invalid_signature");

    let body: ArrayBuffer;
    try {
      body = await req.arrayBuffer();
    } catch {
      // Body we cannot read is a body we cannot verify.
      return jsonResponse(401, "invalid_signature");
    }

    let expected: string;
    try {
      // HMAC-SHA256 over "<t>.<raw body>", with `t` exactly as signed and the
      // body exactly as received, so tampering with either breaks the match.
      const prefix = utf8.encode(`${header.timestamp}.`);
      const signed = new Uint8Array(prefix.length + body.byteLength);
      signed.set(prefix, 0);
      signed.set(new Uint8Array(body), prefix.length);
      const mac = await crypto.subtle.sign("HMAC", await getKey(), signed);
      expected = toHex(new Uint8Array(mac));
    } catch {
      // An unverifiable delivery is not a genuine one.
      return jsonResponse(401, "invalid_signature");
    }

    if (!equalHex(expected, header.signature)) {
      return jsonResponse(401, "invalid_signature");
    }

    const signedMs = Number(header.timestamp) * 1000;
    const nowMs = now().getTime();
    if (!Number.isFinite(nowMs) || Math.abs(nowMs - signedMs) > MAX_SKEW_MS) {
      // A clock we cannot read is a clock we cannot trust either.
      return jsonResponse(401, "stale_timestamp");
    }

    let event: unknown;
    try {
      event = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return jsonResponse(400, "invalid_json");
    }

    if (accepted.has(header.signature)) return jsonResponse(409, "replayed");

    // Reserve the signature before the application runs, so that a redelivery
    // arriving while `onEvent` is still in flight cannot deliver it twice. The
    // reservation is dropped again unless we are about to answer 204, so a
    // failed delivery stays sendable and is then handled as new.
    accepted.set(header.signature, signedMs);
    try {
      await onEvent(event);
    } catch {
      accepted.delete(header.signature);
      return jsonResponse(500, "handler_failed");
    }

    dropExpired(nowMs);
    return new Response(null, { status: 204 });
  };
}
