/**
 * Signed webhook receiver for a partner service that shares an HMAC secret
 * with us.
 *
 * Security properties enforced here, in this order:
 *
 *  1. Only `POST /webhook` is routable at all.
 *  2. The `Webhook-Signature` header must be exactly
 *     `t=<seconds>,v1=<64 lowercase hex>` and the HMAC-SHA256 of
 *     `<t>.<raw body>` (keyed with the UTF-8 bytes of `secret`) must match.
 *     The raw request bytes are used, so any alteration of the body breaks the
 *     signature, and a delivery signed with a different secret cannot match.
 *     Comparison is constant time.
 *  3. The signed timestamp must be within 300 seconds (inclusive) of `now()`
 *     in either direction, which bounds the replay window.
 *  4. The body must be a JSON value (any JSON value).
 *  5. A signature that has already been accepted is rejected as a replay. The
 *     signature is claimed before `onEvent` runs and released if the delivery
 *     does not end up accepted, so the same event can never reach `onEvent`
 *     twice — even when two copies of a delivery arrive concurrently.
 *
 * Note on state: replay memory is held in process. For a multi-instance or
 * long-lived deployment this set should be backed by a shared store with a TTL
 * of at least 300s (the staleness window); the protocol above is unchanged,
 * only the lookup is.
 */

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

const WEBHOOK_PATH = "/webhook";
const SIGNATURE_HEADER = "webhook-signature";
/** `t=<decimal seconds>,v1=<64 lowercase hex chars>`; no spaces, nothing else. */
const SIGNATURE_PATTERN = /^t=([0-9]+),v1=([0-9a-f]{64})$/;
const MAX_SKEW_MS = 300_000;
const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

const encoder = new TextEncoder();
/** Strict: malformed UTF-8 is not JSON text and must not reach `onEvent`. */
const decoder = new TextDecoder("utf-8", { fatal: true });

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Length-checking, data-independent-time string comparison. */
function equalConstantTime(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) {
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return difference === 0;
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  /** Signatures already answered with 204 (claimed here, released on failure). */
  const acceptedSignatures = new Set<string>();

  let keyPromise: Promise<CryptoKey> | undefined;
  const signingKey = (): Promise<CryptoKey> => {
    keyPromise ??= crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return keyPromise;
  };

  return async function handleRequest(req: Request): Promise<Response> {
    // 1. Path (query string ignored).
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

    // 3. Signature: present, well-formed, and correct for `t` + raw body.
    const header = req.headers.get(SIGNATURE_HEADER);
    const fields = header === null ? null : SIGNATURE_PATTERN.exec(header);
    if (fields === null || fields[1] === undefined || fields[2] === undefined) {
      return errorResponse(401, "invalid_signature");
    }
    const signedAt = fields[1]; // verbatim, as it appears in the header
    const providedSignature = fields[2];

    let body: Uint8Array;
    try {
      body = new Uint8Array(await req.arrayBuffer());
    } catch {
      // An unreadable body cannot be authenticated.
      return errorResponse(401, "invalid_signature");
    }

    const prefix = encoder.encode(`${signedAt}.`);
    const message = new Uint8Array(prefix.length + body.length);
    message.set(prefix, 0);
    message.set(body, prefix.length);

    const mac = new Uint8Array(
      await crypto.subtle.sign("HMAC", await signingKey(), message),
    );
    if (!equalConstantTime(toHex(mac), providedSignature)) {
      return errorResponse(401, "invalid_signature");
    }

    // 4. Freshness: at most 300s of drift, past or future, inclusive.
    // `!(skew <= max)` also rejects a non-finite `now()` or `t`.
    const skew = Math.abs(now().getTime() - Number(signedAt) * 1000);
    if (!(skew <= MAX_SKEW_MS)) {
      return errorResponse(401, "stale_timestamp");
    }

    // 5. The body must be a JSON value.
    let event: unknown;
    try {
      event = JSON.parse(decoder.decode(body));
    } catch {
      return errorResponse(400, "invalid_json");
    }

    // 6. Replay of a delivery that was already accepted.
    if (acceptedSignatures.has(providedSignature)) {
      return errorResponse(409, "replayed");
    }
    acceptedSignatures.add(providedSignature);

    // 7. Dispatch. Only a 204 counts as accepted; anything else is released so
    // the partner may retry and it will be handled as new.
    try {
      await onEvent(event);
    } catch {
      acceptedSignatures.delete(providedSignature);
      return errorResponse(500, "handler_failed");
    }
    return new Response(null, { status: 204 });
  };
}
