/**
 * Webhook receiver.
 *
 * A partner service POSTs JSON events to `/webhook` and signs every delivery
 * with a shared secret. Only deliveries that are correctly signed, recent and
 * unseen are handed to `onEvent`. All bookkeeping lives in this closure and no
 * timers are started, so replay memory stays bounded by the freshness window.
 */

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

/** The single route this handler answers. */
const WEBHOOK_PATH = "/webhook";

/** Signature header: `t=<decimal seconds>,v1=<64 lowercase hex chars>`. */
const SIGNATURE_HEADER = "webhook-signature";

/** A delivery may be at most this far from `now()`, past or future. */
const MAX_SKEW_MS = 300_000;

/** Exactly two fields, in this order, separated by a comma, no spaces. */
const SIGNATURE_RE = /^t=(\d+),v1=([0-9a-f]{64})$/;

/** Replay bookkeeping is swept once it grows beyond this many entries. */
const SWEEP_THRESHOLD = 1024;

/** Every response with a body is JSON. */
function jsonError(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/** Lowercase hex rendering of a MAC. */
function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/** Compares two hex digests without exiting early on the first difference. */
function equalHex(expected: string, actual: string): boolean {
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  return difference === 0;
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const clock = options.now ?? (() => new Date());

  const utf8 = new TextEncoder();
  // Fatal decoding: invalid UTF-8 must not be mangled into "valid" JSON.
  const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

  // The HMAC key is derived once and shared by every request.
  let keyPromise: Promise<CryptoKey> | undefined;
  const signingKey = (): Promise<CryptoKey> =>
    keyPromise ??= crypto.subtle.importKey(
      "raw",
      utf8.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );

  /** Signatures already answered with 204, mapped to the time they signed at. */
  const accepted = new Map<string, number>();
  /** Signatures currently on their way into `onEvent`. */
  const inFlight = new Set<string>();

  /**
   * Forget signatures that can no longer be delivered: anything signed more
   * than MAX_SKEW_MS away from `now()` fails the freshness check before the
   * replay check, so its entry is worthless.
   */
  const sweepExpired = (nowMs: number): void => {
    for (const [signature, signedAtMs] of accepted) {
      if (Math.abs(nowMs - signedAtMs) > MAX_SKEW_MS) {
        accepted.delete(signature);
      }
    }
  };

  return async (req: Request): Promise<Response> => {
    // 1. Route: match the pathname only, ignoring the query string.
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return jsonError(404, "not_found");
    }
    if (pathname !== WEBHOOK_PATH) return jsonError(404, "not_found");

    // 2. Method.
    if (req.method !== "POST") return jsonError(405, "method_not_allowed");

    // 3. Signature: the header must be well formed and the MAC must match.
    const header = req.headers.get(SIGNATURE_HEADER);
    if (header === null) return jsonError(401, "invalid_signature");
    const fields = SIGNATURE_RE.exec(header);
    if (fields === null) return jsonError(401, "invalid_signature");
    const [, timestamp, signature] = fields;

    // The MAC covers the raw bytes, so nothing is decoded or re-serialised.
    let body: Uint8Array;
    try {
      body = new Uint8Array(await req.arrayBuffer());
    } catch {
      // Unreadable body: it can never be verified, so never genuine.
      return jsonError(401, "invalid_signature");
    }
    const prefix = utf8.encode(`${timestamp}.`);
    const message = new Uint8Array(prefix.length + body.byteLength);
    message.set(prefix);
    message.set(body, prefix.length);
    const digest = await crypto.subtle.sign(
      "HMAC",
      await signingKey(),
      message,
    );
    if (!equalHex(toHex(new Uint8Array(digest)), signature)) {
      return jsonError(401, "invalid_signature");
    }

    // 4. Freshness against the injected clock, in both directions.
    const nowMs = clock().getTime();
    const signedAtMs = Number(timestamp) * 1000;
    if (
      !Number.isFinite(nowMs) || !Number.isFinite(signedAtMs) ||
      Math.abs(nowMs - signedAtMs) > MAX_SKEW_MS
    ) {
      return jsonError(401, "stale_timestamp");
    }

    // 5. The body is the event; any JSON value is allowed.
    let event: unknown;
    try {
      event = JSON.parse(utf8Fatal.decode(body));
    } catch {
      return jsonError(400, "invalid_json");
    }

    // 6. Replay: each signature is delivered once, and never twice at once.
    if (inFlight.has(signature) || accepted.has(signature)) {
      return jsonError(409, "replayed");
    }

    // 7. Deliver. Only a 204 makes a delivery accepted, so a failed attempt
    // leaves no trace and the partner may send it again.
    inFlight.add(signature);
    try {
      await onEvent(event);
    } catch {
      inFlight.delete(signature);
      return jsonError(500, "handler_failed");
    }
    inFlight.delete(signature);
    accepted.set(signature, signedAtMs);
    if (accepted.size > SWEEP_THRESHOLD) sweepExpired(nowMs);

    return new Response(null, { status: 204 });
  };
}
