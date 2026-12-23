/**
 * Receiver for signed webhooks from a partner service.
 *
 * The partner signs every delivery with a secret the two sides share:
 *
 *   Webhook-Signature: t=<unix seconds>,v1=<hmac-sha256, 64 lowercase hex>
 *   v1 = HMAC-SHA256(key = utf8(secret), message = "<t>.<raw body>")
 *
 * The HMAC covers the raw bytes of the request body and the `t` value exactly as
 * it was sent, so altering the body or the timestamp invalidates the signature.
 * A delivery is only passed on when it is genuinely signed, signed close to the
 * current time, and not already accepted.
 *
 * All state lives in the returned closure; nothing is persisted and no timer is
 * started.
 */

/** Header layout: `t=<digits>,v1=<64 lowercase hex>`, two fields, no spaces. */
const SIGNATURE_HEADER = /^t=([0-9]+),v1=([0-9a-f]{64})$/;

/** Only this path serves webhooks; the query string is not part of it. */
const WEBHOOK_PATH = "/webhook";

/** How far the signing time may be from the current time, either direction. */
const MAX_SKEW_SECONDS = 300n;

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

/** Builds the request handler for a partner sharing `options.secret`. */
export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  const utf8 = new TextEncoder();
  const decoder = new TextDecoder();
  const secretBytes = utf8.encode(secret);

  // Signature values of deliveries that were accepted (204), plus the ones
  // currently in flight. In-flight entries are dropped again when a delivery
  // ends in anything but 204, so it stays resendable.
  const accepted = new Set<string>();

  // The HMAC key is imported once, on the first delivery.
  let key: CryptoKey | undefined;

  return async function handle(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url, "http://localhost");
    if (pathname !== WEBHOOK_PATH) {
      return jsonResponse(404, "not_found");
    }

    if (req.method !== "POST") {
      return jsonResponse(405, "method_not_allowed");
    }

    const header = req.headers.get("webhook-signature");
    const fields = header === null ? null : SIGNATURE_HEADER.exec(header);
    if (fields === null) {
      return jsonResponse(401, "invalid_signature");
    }

    // Both signed values are reused exactly as the partner wrote them.
    const [, signedAt, signature] = fields;
    const body = new Uint8Array(await req.arrayBuffer());

    let expected: string;
    try {
      if (key === undefined) {
        key = await crypto.subtle.importKey(
          "raw",
          secretBytes,
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"],
        );
      }
      const mac = await crypto.subtle.sign(
        "HMAC",
        key,
        signedPayload(utf8.encode(`${signedAt}.`), body),
      );
      expected = toHex(new Uint8Array(mac));
    } catch {
      // The delivery cannot be authenticated, so it is not passed on.
      return jsonResponse(401, "invalid_signature");
    }

    if (!equalText(expected, signature)) {
      return jsonResponse(401, "invalid_signature");
    }

    const clock = now().getTime();
    if (!Number.isFinite(clock)) {
      // Freshness cannot be established without a working clock.
      return jsonResponse(401, "stale_timestamp");
    }

    const signedSeconds = BigInt(signedAt);
    const nowSeconds = BigInt(Math.floor(clock / 1000));
    const tooOld = signedSeconds < nowSeconds - MAX_SKEW_SECONDS;
    const tooFarAhead = signedSeconds > nowSeconds + MAX_SKEW_SECONDS;
    if (tooOld || tooFarAhead) {
      // Exactly the maximum skew is still within the window.
      return jsonResponse(401, "stale_timestamp");
    }

    let event: unknown;
    try {
      event = JSON.parse(decoder.decode(body));
    } catch {
      return jsonResponse(400, "invalid_json");
    }

    if (accepted.has(signature)) {
      return jsonResponse(409, "replayed");
    }

    // Reserve the signature for the duration of the delivery so a concurrent
    // copy cannot run the same event twice.
    accepted.add(signature);
    try {
      await onEvent(event);
    } catch {
      // Not accepted: forget the reservation so it may be sent again.
      accepted.delete(signature);
      return jsonResponse(500, "handler_failed");
    }

    return new Response(null, { status: 204 });
  };
}

/** Concatenates the signature prefix (`"<t>."`) and the untouched body. */
function signedPayload(prefix: Uint8Array, body: Uint8Array): Uint8Array {
  const payload = new Uint8Array(prefix.length + body.length);
  payload.set(prefix, 0);
  payload.set(body, prefix.length);
  return payload;
}

/** Lowercase hex, two characters per byte. */
function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Length-checked string comparison that does not stop at the first mismatch. */
function equalText(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
