/**
 * Webhook receiver for a partner that signs every delivery with a shared
 * secret: `Webhook-Signature: t=<unix seconds>,v1=<hmac-sha256 hex>` where the
 * HMAC covers the exact string `<t>.<raw body>`.
 *
 * A delivery is passed to the application only when it is genuine (signature
 * matches), unaltered, recent, and not a replay of something already accepted.
 */

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

/** Deliveries are only accepted here; the query string is ignored. */
const WEBHOOK_PATH = "/webhook";

const SIGNATURE_HEADER = "webhook-signature";

/**
 * `t` and `v1`, in that order, comma separated, no whitespace:
 * exactly `<digits>,` followed by 64 lowercase hex characters.
 */
const SIGNATURE_HEADER_RE = /^t=(\d+),v1=([0-9a-f]{64})$/;

/** A delivery may be at most this far from the current time, either side. */
const MAX_SKEW_MS = 300_000;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  const utf8 = new TextEncoder();
  // A strict decoder: bytes that are not valid UTF-8 are not valid JSON either.
  const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

  // Importing the key is the expensive part of verification, so do it once.
  let hmacKey: Promise<CryptoKey> | undefined;
  const getHmacKey = (): Promise<CryptoKey> => {
    if (hmacKey === undefined) {
      const pending = crypto.subtle.importKey(
        "raw",
        utf8.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      // Never cache a rejected import, so a later delivery can still be tried.
      pending.catch(() => {
        hmacKey = undefined;
      });
      hmacKey = pending;
    }
    return hmacKey;
  };

  /** Hex HMAC-SHA256 of `<t>.` followed by the raw body bytes. */
  const sign = async (t: string, body: Uint8Array): Promise<string> => {
    const key = await getHmacKey();
    const prefix = utf8.encode(`${t}.`);
    const message = new Uint8Array(prefix.byteLength + body.byteLength);
    message.set(prefix, 0);
    message.set(body, prefix.byteLength);
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
    let hex = "";
    for (const byte of digest) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  };

  /**
   * Signatures that earned a 204. In-memory by design; a multi-instance
   * deployment would need shared storage for this set.
   */
  const accepted = new Set<string>();

  async function dispatch(req: Request): Promise<Response> {
    // 1. Route.
    const { pathname } = new URL(req.url);
    if (pathname !== WEBHOOK_PATH) {
      return json(404, { error: "not_found" });
    }

    // 2. Verb.
    if (req.method !== "POST") {
      return json(405, { error: "method_not_allowed" });
    }

    // 3. Signature. Nothing below is trusted until this verifies.
    const header = parseSignatureHeader(req.headers.get(SIGNATURE_HEADER));
    if (header === null) {
      return json(401, { error: "invalid_signature" });
    }

    // The signature covers the exact bytes received, so read them raw and do
    // not touch them before verification.
    const body = new Uint8Array(await req.arrayBuffer());
    const expected = await sign(header.signedAt, body);
    if (!constantTimeEquals(expected, header.signature)) {
      return json(401, { error: "invalid_signature" });
    }

    // 4. Freshness, measured with the supplied clock. Exactly 300s is allowed.
    const skewMs = Math.abs(now().getTime() - Number(header.signedAt) * 1000);
    if (!Number.isFinite(skewMs) || skewMs > MAX_SKEW_MS) {
      return json(401, { error: "stale_timestamp" });
    }

    // 5. The body is the event; any JSON value is fine.
    let event: unknown;
    try {
      event = JSON.parse(strictUtf8.decode(body));
    } catch {
      return json(400, { error: "invalid_json" });
    }

    // 6. Replay of a delivery that was already accepted.
    if (accepted.has(header.signature)) {
      return json(409, { error: "replayed" });
    }

    // 7. Hand it over. Only a 204 counts as accepted, so a delivery that made
    // the application fail is not recorded and may be redelivered as new.
    try {
      await onEvent(event);
    } catch {
      return json(500, { error: "handler_failed" });
    }
    accepted.add(header.signature);

    return new Response(null, { status: 204 });
  }

  return async (req: Request): Promise<Response> => {
    try {
      return await dispatch(req);
    } catch {
      // Unexpected internal failure (unreadable body, crypto error): fail
      // closed and never let an unverified delivery through.
      return json(500, { error: "handler_failed" });
    }
  };
}

function parseSignatureHeader(
  header: string | null,
): { signedAt: string; signature: string } | null {
  if (header === null) return null;
  const match = SIGNATURE_HEADER_RE.exec(header);
  if (match === null) return null;
  const [, signedAt, signature] = match;
  return { signedAt, signature };
}

/** Compare two strings without leaking where they first differ. */
function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": JSON_CONTENT_TYPE },
  });
}
