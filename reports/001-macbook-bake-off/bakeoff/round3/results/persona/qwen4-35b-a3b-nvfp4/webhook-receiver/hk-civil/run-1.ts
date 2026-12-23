/**
 * Signed webhook receiver for the partner service.
 *
 * Every delivery carries:
 *
 *   Webhook-Signature: t=<unix seconds>,v1=<hmac-sha256 hex>
 *
 * `v1` is HMAC-SHA256 over the ASCII bytes of "<t>." immediately followed by
 * the exact bytes of the request body, keyed with the UTF-8 bytes of the shared
 * secret, rendered as 64 lowercase hex characters.
 *
 * State is per-handler, in memory only, and no timers are started: entries are
 * dropped lazily once their signing time can no longer fall inside the window.
 */

export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

/** The only path this handler accepts deliveries on. */
const WEBHOOK_PATH = "/webhook";

/** `Headers` lookup is case-insensitive, so the canonical form is lowercase. */
const SIGNATURE_HEADER = "webhook-signature";

/** A delivery is honoured only while the clock and the signing time agree. */
const MAX_SKEW_SECONDS = 300;

/** Exactly two fields, in order, no spaces, nothing else: `t=<s>,v1=<hex>`. */
const SIGNATURE_PATTERN = /^t=([0-9]+),v1=([0-9a-f]{64})$/;

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

/** Past this many remembered signatures, unreachable ones are forgotten. */
const PRUNE_THRESHOLD = 1024;

function errorResponse(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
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

/** Compares two equal-length strings without leaking where they differ. */
function hexEquals(left: string, right: string): boolean {
  if (left.length !== right.length) {
    return false;
  }
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent } = options;
  const now = options.now ?? (() => new Date());

  const encoder = new TextEncoder();
  // `fatal` so that a body which is not valid UTF-8 counts as invalid JSON.
  const decoder = new TextDecoder("utf-8", { fatal: true });

  // The imported HMAC key, created once and reused for later deliveries.
  let key: Promise<CryptoKey> | undefined;
  // Signatures that produced a 204, mapped to their signing time in seconds.
  const accepted = new Map<string, number>();
  // Signatures whose delivery is currently being passed to `onEvent`.
  const inFlight = new Set<string>();

  async function hmac(payload: Uint8Array): Promise<Uint8Array> {
    key ??= crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const digest = await crypto.subtle.sign("HMAC", await key, payload);
    return new Uint8Array(digest);
  }

  function secondsSinceEpoch(): number {
    const milliseconds = now().getTime();
    return Number.isFinite(milliseconds) ? milliseconds / 1000 : Number.NaN;
  }

  /**
   * A signature signed too long ago can never be accepted again (it fails the
   * timestamp check before the replay check), so forgetting it cannot turn a
   * replay into a second `onEvent` call.
   */
  function pruneUnreachable(signedAtSeconds: number): void {
    if (accepted.size <= PRUNE_THRESHOLD) {
      return;
    }
    const cutoff = signedAtSeconds - MAX_SKEW_SECONDS;
    for (const [signature, signedAt] of accepted) {
      if (signedAt < cutoff) {
        accepted.delete(signature);
      }
    }
  }

  return async function handleWebhook(req: Request): Promise<Response> {
    let pathname: string;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      return errorResponse(404, "not_found");
    }

    if (pathname !== WEBHOOK_PATH) {
      return errorResponse(404, "not_found");
    }

    if (req.method !== "POST") {
      return errorResponse(405, "method_not_allowed");
    }

    const header = req.headers.get(SIGNATURE_HEADER);
    if (header === null) {
      return errorResponse(401, "invalid_signature");
    }

    const match = SIGNATURE_PATTERN.exec(header);
    const signedTimestamp = match?.[1];
    const providedSignature = match?.[2];
    if (signedTimestamp === undefined || providedSignature === undefined) {
      return errorResponse(401, "invalid_signature");
    }

    // The raw bytes are signed, so the body is read as bytes, never as text.
    const body = new Uint8Array(await req.arrayBuffer());

    const prefix = encoder.encode(`${signedTimestamp}.`);
    const payload = new Uint8Array(prefix.length + body.length);
    payload.set(prefix, 0);
    payload.set(body, prefix.length);

    let digest: Uint8Array;
    try {
      digest = await hmac(payload);
    } catch {
      // Only reachable if the key cannot be imported at all.
      return errorResponse(500, "handler_failed");
    }

    if (!hexEquals(toHex(digest), providedSignature)) {
      return errorResponse(401, "invalid_signature");
    }

    const signedAtSeconds = Number(signedTimestamp);
    const clockSeconds = secondsSinceEpoch();
    const drift = Math.abs(signedAtSeconds - clockSeconds);
    if (
      !Number.isFinite(signedAtSeconds) ||
      !Number.isFinite(clockSeconds) ||
      !(drift <= MAX_SKEW_SECONDS)
    ) {
      return errorResponse(401, "stale_timestamp");
    }

    let event: unknown;
    try {
      event = JSON.parse(decoder.decode(body));
    } catch {
      return errorResponse(400, "invalid_json");
    }

    // Reserved before awaiting `onEvent`, so concurrent duplicates of the same
    // delivery cannot both reach the application.
    if (accepted.has(providedSignature) || inFlight.has(providedSignature)) {
      return errorResponse(409, "replayed");
    }

    inFlight.add(providedSignature);
    try {
      await onEvent(event);
    } catch {
      inFlight.delete(providedSignature);
      return errorResponse(500, "handler_failed");
    }

    inFlight.delete(providedSignature);
    accepted.set(providedSignature, signedAtSeconds);
    pruneUnreachable(clockSeconds);

    return new Response(null, { status: 204 });
  };
}
