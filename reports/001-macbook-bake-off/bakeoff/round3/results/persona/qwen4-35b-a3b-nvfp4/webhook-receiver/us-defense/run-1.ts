/**
 * Signed webhook receiver for a partner integration.
 *
 * A delivery is forwarded to `onEvent` only when it is
 *   - authentic : its `Webhook-Signature` matches HMAC-SHA256 over
 *                 `"<t>.<raw body>"`, keyed with the UTF-8 bytes of `secret`,
 *                 so the body and the signing time cannot be altered, and a
 *                 delivery signed with any other secret is rejected;
 *   - fresh     : `<t>` is within 300 seconds of `now()`, past or future
 *                 (exactly 300 seconds is allowed);
 *   - new       : this very signature has not been accepted before.
 *
 * All state lives inside the closure returned by `createWebhookHandler`: there
 * are no module-level mutable globals and no timers.
 */

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

/** The single route this handler serves. */
const WEBHOOK_PATH = "/webhook";

/** Signature header: `t=<unix seconds>,v1=<64 lowercase hex chars>`. */
const SIGNATURE_HEADER = "webhook-signature";

/**
 * Header grammar. Anchored, no whitespace, exactly the two fields in order.
 * Anything else (swapped fields, extra fields, spaces, wrong length,
 * upper-case hex, non-numeric `t`) is malformed and therefore unauthenticated.
 */
const SIGNATURE_PATTERN = /^t=([0-9]+),v1=([0-9a-f]{64})$/;

/** Allowed clock skew, in milliseconds. The bound itself is inclusive. */
const MAX_SKEW_MS = 300_000;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

const utf8 = new TextEncoder();
/** Single-shot `decode` is stateless, so one decoder can be shared. */
const utf8Decode = new TextDecoder();

const HEX_DIGITS = "0123456789abcdef";

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    out += HEX_DIGITS[byte >>> 4] + HEX_DIGITS[byte & 0x0f];
  }
  return out;
}

/**
 * Compare two lowercase hex digests without revealing, through response time,
 * how many leading characters they share.
 */
function hexEquals(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const len = a.length > b.length ? a.length : b.length;
  for (let i = 0; i < len; i++) {
    // Out-of-range indices read as NaN, which `| 0` collapses to 0.
    diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  }
  return diff === 0;
}

function errorResponse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  /** Signatures that have been answered with 204, i.e. genuinely accepted. */
  const accepted = new Set<string>();
  /**
   * Signatures whose delivery is currently in flight. Claiming the slot before
   * `onEvent` runs closes the concurrent-replay window: two deliveries with the
   * same signature arriving together cannot both reach `onEvent`. Slots are
   * released again unless the request ends in 204.
   */
  const inFlight = new Set<string>();

  let hmacKey: Promise<CryptoKey> | undefined;
  function getHmacKey(): Promise<CryptoKey> {
    hmacKey ??= crypto.subtle.importKey(
      "raw",
      utf8.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      /* extractable */ false,
      ["sign"],
    );
    return hmacKey;
  }

  return async function handleRequest(req: Request): Promise<Response> {
    // 1. Route. Only the pathname matters; the query string is ignored.
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return errorResponse(404, "not_found");
    }
    if (pathname !== WEBHOOK_PATH) {
      return errorResponse(404, "not_found");
    }

    // 2. Method.
    if (req.method !== "POST") {
      return errorResponse(405, "method_not_allowed");
    }

    // 3. Signature.
    const header = req.headers.get(SIGNATURE_HEADER);
    if (header === null) {
      return errorResponse(401, "invalid_signature");
    }
    const match = SIGNATURE_PATTERN.exec(header);
    if (match === null) {
      return errorResponse(401, "invalid_signature");
    }
    const signedTimestamp = match[1];
    const signature = match[2];

    // The exact bytes that were signed; the body must not be re-serialised.
    let body: Uint8Array;
    try {
      body = new Uint8Array(await req.arrayBuffer());
    } catch {
      // Unreadable body means authenticity cannot be established.
      return errorResponse(401, "invalid_signature");
    }

    const prefix = utf8.encode(`${signedTimestamp}.`);
    const signedBytes = new Uint8Array(prefix.length + body.length);
    signedBytes.set(prefix, 0);
    signedBytes.set(body, prefix.length);

    let expected: string;
    try {
      const key = await getHmacKey();
      const digest = await crypto.subtle.sign("HMAC", key, signedBytes);
      expected = toHex(new Uint8Array(digest));
    } catch {
      return errorResponse(401, "invalid_signature");
    }
    if (!hexEquals(expected, signature)) {
      return errorResponse(401, "invalid_signature");
    }

    // 4. Freshness. `<t>` is used verbatim for the HMAC, as seconds here.
    const skewMs = Math.abs(now().getTime() - Number(signedTimestamp) * 1000);
    if (!Number.isFinite(skewMs) || skewMs > MAX_SKEW_MS) {
      return errorResponse(401, "stale_timestamp");
    }

    // 5. JSON body. Any JSON value is allowed, including null and arrays.
    let event: unknown;
    try {
      event = JSON.parse(utf8Decode.decode(body)) as unknown;
    } catch {
      return errorResponse(400, "invalid_json");
    }

    // 6. Replay.
    if (accepted.has(signature) || inFlight.has(signature)) {
      return errorResponse(409, "replayed");
    }
    inFlight.add(signature);

    // 7. Deliver.
    try {
      await onEvent(event);
    } catch {
      // Not accepted: forget the claim so the partner may retry this delivery.
      inFlight.delete(signature);
      return errorResponse(500, "handler_failed");
    }
    inFlight.delete(signature);
    accepted.add(signature);
    return new Response(null, { status: 204 });
  };
}
