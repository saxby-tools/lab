/**
 * Receiver for partner webhooks.
 *
 * A delivery is only handed to the application when it is genuine (HMAC-SHA256
 * over "<t>.<raw body>"), recent (within five minutes of `now()`, either way)
 * and not a replay of an already accepted delivery. All mutable state lives in
 * the closure built by `createWebhookHandler`; no timers are started, the
 * replay cache is swept lazily as requests arrive.
 */

const WEBHOOK_PATH = "/webhook";

/** The only accepted shape: `t=<unix seconds>,v1=<64 lowercase hex>`. */
const SIGNATURE_HEADER = /^t=(\d+),v1=([0-9a-f]{64})$/;

/** A signature may be at most this far from `now()`, in the past or future. */
const SKEW_MS = 5 * 60 * 1000;

/**
 * How long an accepted signature is remembered. A delivery is accepted only
 * when |t - acceptedAt| <= SKEW_MS, and a later delivery can only reach the
 * replay check when |t - now| <= SKEW_MS, so a replay can never be more than
 * 2 * SKEW_MS away from the acceptance it duplicates.
 */
const REPLAY_RETENTION_MS = 2 * SKEW_MS;

/** The replay cache is swept at most this often. */
const PRUNE_INTERVAL_MS = 60 * 1000;

const encoder = new TextEncoder();

/** `fatal` so a body that is not valid UTF-8 cannot be parsed as JSON. */
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

function errorResponse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function importSecret(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  // `secret` never changes, so the key is imported once and reused.
  let key: Promise<CryptoKey> | undefined;
  // signature -> time it was handed to `onEvent`; the value allows lazy pruning.
  const accepted = new Map<string, number>();
  let sweptAt = Number.NaN;

  const sweep = (nowMs: number): void => {
    if (accepted.size === 0) return;
    if (Number.isFinite(sweptAt) && nowMs - sweptAt < PRUNE_INTERVAL_MS) return;
    sweptAt = nowMs;
    for (const [signature, acceptedAt] of accepted) {
      if (nowMs - acceptedAt > REPLAY_RETENTION_MS) {
        accepted.delete(signature);
      }
    }
  };

  return async function handleWebhook(req: Request): Promise<Response> {
    if (new URL(req.url).pathname !== WEBHOOK_PATH) {
      return errorResponse(404, "not_found");
    }

    if (req.method !== "POST") {
      return errorResponse(405, "method_not_allowed");
    }

    const header = req.headers.get("Webhook-Signature");
    const fields = header === null ? null : SIGNATURE_HEADER.exec(header);
    if (fields === null) {
      return errorResponse(401, "invalid_signature");
    }
    const [, signedAt, signature] = fields;

    // HMAC over "<t>.<raw body>": the body is copied byte for byte so that no
    // string round trip can alter what was signed.
    const body = new Uint8Array(await req.arrayBuffer());
    const prefix = encoder.encode(`${signedAt}.`);
    const signed = new Uint8Array(prefix.byteLength + body.byteLength);
    signed.set(prefix, 0);
    signed.set(body, prefix.byteLength);

    let genuine: boolean;
    try {
      key ??= importSecret(secret);
      genuine = await crypto.subtle.verify(
        { name: "HMAC", hash: "SHA-256" },
        await key,
        fromHex(signature),
        signed,
      );
    } catch {
      key = undefined; // never cache a failed import
      return errorResponse(401, "invalid_signature");
    }
    if (!genuine) {
      return errorResponse(401, "invalid_signature");
    }

    const nowMs = now().getTime();
    if (Math.abs(nowMs - Number(signedAt) * 1000) > SKEW_MS) {
      return errorResponse(401, "stale_timestamp");
    }

    let event: unknown;
    try {
      event = JSON.parse(decoder.decode(body));
    } catch {
      return errorResponse(400, "invalid_json");
    }

    if (accepted.has(signature)) {
      return errorResponse(409, "replayed");
    }

    // Claim the signature before awaiting `onEvent`, so that concurrent
    // duplicates of one delivery cannot both reach the application; give the
    // claim back when the delivery is not accepted, so the partner may retry it.
    sweep(nowMs);
    accepted.set(signature, nowMs);
    try {
      await onEvent(event);
    } catch {
      accepted.delete(signature);
      return errorResponse(500, "handler_failed");
    }

    return new Response(null, { status: 204 });
  };
}
