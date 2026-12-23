/**
 * Signed webhook receiver.
 *
 * Deliveries arrive as `POST /webhook` with the raw JSON event as the body and
 *
 *     Webhook-Signature: t=<unix seconds>,v1=<64 lowercase hex chars>
 *
 * where `v1` is the HMAC-SHA256 — keyed with the UTF-8 bytes of `secret` — of
 * the exact bytes of `"<t>."` followed by the exact bytes of the body.
 *
 * A delivery is handed to the application only when it is authentic, was
 * signed inside the freshness window, carries JSON, and has not been accepted
 * before. Every check is ordered, and the first failure decides the response.
 */

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

/** The only path this receiver answers on. */
const WEBHOOK_PATH = "/webhook";

/** A delivery may be at most this many seconds from `now()`, either way. */
const MAX_SKEW_SECONDS = 300;

/** Exactly two fields, in this order, separated by a comma, with no spaces. */
const SIGNATURE_HEADER = /^t=(\d+),v1=([0-9a-f]{64})$/;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

/**
 * Past this many remembered deliveries, sweep the ones the freshness window
 * has already made unreachable.
 */
const SWEEP_AFTER = 1024;

function jsonResponse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const clock = options.now ?? ((): Date => new Date());

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const secretBytes = encoder.encode(secret);

  // The key depends only on the secret, so it is imported once and reused.
  let verificationKey: Promise<CryptoKey> | undefined;
  const getVerificationKey = (): Promise<CryptoKey> => {
    verificationKey ??= crypto.subtle.importKey(
      "raw",
      secretBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    return verificationKey;
  };

  // "<t>." is pure ASCII, so its bytes can simply precede the raw body bytes;
  // the body itself is never re-encoded, so it is signed exactly as received.
  const signedBytes = (timestamp: string, body: Uint8Array): Uint8Array => {
    const prefix = encoder.encode(`${timestamp}.`);
    const signed = new Uint8Array(prefix.length + body.length);
    signed.set(prefix, 0);
    signed.set(body, prefix.length);
    return signed;
  };

  const hexBytes = (hex: string): Uint8Array => {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return bytes;
  };

  /**
   * Signatures already answered with 204, mapped to the time they were signed.
   * Only deliveries still inside the freshness window can be replayed — an
   * older one fails the skew check before it can reach the replay check — so
   * the ones outside it are dead weight and are swept away.
   */
  const accepted = new Map<string, number>();

  const sweep = (nowSeconds: number): void => {
    for (const [signature, signedAt] of accepted) {
      if (Math.abs(signedAt - nowSeconds) > MAX_SKEW_SECONDS) {
        accepted.delete(signature);
      }
    }
  };

  return async (req: Request): Promise<Response> => {
    // 1. path (query string is irrelevant)
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return jsonResponse(404, "not_found");
    }
    if (pathname !== WEBHOOK_PATH) return jsonResponse(404, "not_found");

    // 2. method
    if (req.method !== "POST") {
      return jsonResponse(405, "method_not_allowed");
    }

    // 3. signature: present, well formed, and matching
    const header = req.headers.get("webhook-signature");
    const fields = header === null ? null : SIGNATURE_HEADER.exec(header);
    if (fields === null) return jsonResponse(401, "invalid_signature");
    const [, timestamp, signature] = fields;

    const body = new Uint8Array(await req.arrayBuffer());

    let authentic = false;
    try {
      authentic = await crypto.subtle.verify(
        "HMAC",
        await getVerificationKey(),
        hexBytes(signature),
        signedBytes(timestamp, body),
      );
    } catch {
      authentic = false; // an internal error is never a success
    }
    if (!authentic) return jsonResponse(401, "invalid_signature");

    // 4. freshness. Inverted so that an unusable clock (NaN) rejects too.
    const signedAt = Number(timestamp);
    const skew = Math.abs(signedAt - Math.floor(clock().getTime() / 1000));
    if (!(skew <= MAX_SKEW_SECONDS)) {
      return jsonResponse(401, "stale_timestamp");
    }

    // 5. JSON (any JSON value is a valid event)
    let event: unknown;
    try {
      event = JSON.parse(decoder.decode(body));
    } catch {
      return jsonResponse(400, "invalid_json");
    }

    // 6. replay
    if (accepted.size > SWEEP_AFTER) sweep(signedAt);
    if (accepted.has(signature)) return jsonResponse(409, "replayed");

    // 7. deliver. The signature is claimed before awaiting so that a second,
    // concurrent copy of the same delivery cannot be delivered either.
    accepted.set(signature, signedAt);
    try {
      await onEvent(event);
    } catch {
      // Not accepted: a retry of this delivery is handled as new.
      accepted.delete(signature);
      return jsonResponse(500, "handler_failed");
    }
    return new Response(null, { status: 204 });
  };
}
