/**
 * Signed webhook receiver.
 *
 * Verifies HMAC-SHA256 deliveries from a partner service and hands every
 * genuine, fresh and unseen event to the application.
 *
 * The module is self-contained: it uses only the globals Deno provides
 * (`Request`, `Response`, `crypto.subtle`) and imports nothing.
 */

/** Configuration for {@link createWebhookHandler}. */
export interface WebhookOptions {
  /**
   * Shared secret. The HMAC key is the UTF-8 bytes of this string.
   */
  secret: string;
  /**
   * Called with the parsed JSON body of every delivery that is passed on.
   * A delivery is only considered accepted when this finishes successfully.
   */
  onEvent: (event: unknown) => void | Promise<void>;
  /**
   * Clock used for every time check. Defaults to `() => new Date()`.
   */
  now?: () => Date;
}

/** The only pathname this handler serves. */
const WEBHOOK_PATH = "/webhook";

/** Signature header name; header lookup is case-insensitive. */
const SIGNATURE_HEADER = "webhook-signature";

/** A delivery further than this many seconds from `now()` is rejected. */
const MAX_SKEW_SECONDS = 300;

/**
 * The header must match this exactly: the fields `t` and `v1`, in that order,
 * separated by a single comma, with no leading or trailing whitespace and no
 * extra fields. `v1` is 64 lowercase hex characters.
 */
const SIGNATURE_PATTERN = /^t=([0-9]+),v1=([0-9a-f]{64})$/;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

const textEncoder = new TextEncoder();

/** `fatal: true` so a body that is not valid UTF-8 can never parse as JSON. */
const textDecoder = new TextDecoder("utf-8", { fatal: true });

interface ErrorBody {
  error: string;
}

/** Every non-empty response body is JSON with a single `error` field. */
function errorResponse(status: number, error: string): Response {
  const body: ErrorBody = { error };
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

interface ParsedSignature {
  /** The `t` field exactly as it appeared in the header. */
  timestamp: string;
  /** The `v1` field: 64 lowercase hex characters. */
  hex: string;
}

/** Returns `null` when the header is missing fields, out of order or padded. */
function parseSignatureHeader(header: string): ParsedSignature | null {
  const match = SIGNATURE_PATTERN.exec(header);
  if (match === null) return null;
  const timestamp = match[1];
  const hex = match[2];
  if (timestamp === undefined || hex === undefined) return null;
  return { timestamp, hex };
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Compares without branching on the first differing byte. */
function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let difference = 0;
  for (let i = 0; i < a.byteLength; i++) {
    difference |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return difference === 0;
}

/** Builds `<t>.<raw body>`, using the header's `t` text verbatim. */
function signingPayload(timestamp: string, body: Uint8Array): Uint8Array {
  const prefix = textEncoder.encode(`${timestamp}.`);
  const payload = new Uint8Array(prefix.byteLength + body.byteLength);
  payload.set(prefix, 0);
  payload.set(body, prefix.byteLength);
  return payload;
}

async function verifySignature(
  key: CryptoKey,
  timestamp: string,
  body: Uint8Array,
  hex: string,
): Promise<boolean> {
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, signingPayload(timestamp, body)),
  );
  return timingSafeEqual(digest, hexToBytes(hex));
}

/**
 * Builds the request handler for a single set of credentials and callback.
 * All state lives in the returned closure; no timers are started.
 */
export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  // Signatures of deliveries that are in flight or already accepted. The entry
  // is added before `onEvent` runs so two concurrent copies of one delivery can
  // never both reach it, and it is removed again unless the delivery is
  // accepted with 204. Entries are never evicted, so a replay can never be
  // accepted; the set only grows with distinct genuine deliveries. If bounded
  // memory matters, persist the seen signatures in a durable store instead.
  const seen = new Set<string>();

  // The HMAC key is imported once and reused for later deliveries.
  let keyPromise: Promise<CryptoKey> | undefined;
  const hmacKey = (): Promise<CryptoKey> => {
    keyPromise ??= crypto.subtle.importKey(
      "raw",
      textEncoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return keyPromise;
  };

  return async function handleRequest(req: Request): Promise<Response> {
    // 1. Path (query string is irrelevant).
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

    // 3. Signature: present, exactly well formed, and matching the raw body.
    const header = req.headers.get(SIGNATURE_HEADER);
    if (header === null) {
      return errorResponse(401, "invalid_signature");
    }
    const signature = parseSignatureHeader(header);
    if (signature === null) {
      return errorResponse(401, "invalid_signature");
    }

    let body: Uint8Array;
    try {
      body = new Uint8Array(await req.arrayBuffer());
    } catch {
      // The body cannot be read, so it can never be verified nor parsed.
      return errorResponse(400, "invalid_json");
    }

    let genuine = false;
    try {
      genuine = await verifySignature(
        await hmacKey(),
        signature.timestamp,
        body,
        signature.hex,
      );
    } catch {
      genuine = false;
    }
    if (!genuine) {
      return errorResponse(401, "invalid_signature");
    }

    // 4. Freshness, measured against `now()`. Exactly MAX_SKEW_SECONDS is
    // still allowed; digits-only values that overflow stay "too far away".
    const signedAt = Number(signature.timestamp);
    const currentAt = Math.floor(now().getTime() / 1000);
    const skew = Math.abs(currentAt - signedAt);
    if (
      !Number.isFinite(signedAt) || !Number.isFinite(skew) ||
      skew > MAX_SKEW_SECONDS
    ) {
      return errorResponse(401, "stale_timestamp");
    }

    // 5. Body must be JSON; any JSON value is accepted.
    let event: unknown;
    try {
      event = JSON.parse(textDecoder.decode(body));
    } catch {
      return errorResponse(400, "invalid_json");
    }

    // 6. Replay of a signature already accepted (or currently being handled).
    if (seen.has(signature.hex)) {
      return errorResponse(409, "replayed");
    }
    seen.add(signature.hex);

    // 7. Deliver.
    try {
      await onEvent(event);
    } catch {
      // Not accepted: forget the signature so a retry is handled as new.
      seen.delete(signature.hex);
      return errorResponse(500, "handler_failed");
    }
    return new Response(null, { status: 204 });
  };
}
