export interface WebhookOptions {
  secret: string;
  onEvent: (event: unknown) => void | Promise<void>;
  now?: () => Date;
}

const SIGNATURE_PATTERN = /^t=(\d+),v1=([0-9a-f]{64})$/;
const MAX_DRIFT_MS = 300_000;

function timingSafeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function createWebhookHandler(
  options: WebhookOptions,
): (req: Request) => Promise<Response> {
  const { secret, onEvent, now = () => new Date() } = options;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const signingKey = crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const acceptedSignatures = new Set<string>();

  const jsonResponse = (status: number, error: string): Response =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });

  const sign = async (t: string, body: Uint8Array): Promise<string> => {
    const key = await signingKey;
    // The message is `<t>.<raw body>`; encoding the ASCII prefix and the
    // exact body bytes avoids any lossy string round-trip of the body.
    const prefix = encoder.encode(`${t}.`);
    const message = new Uint8Array(prefix.length + body.length);
    message.set(prefix, 0);
    message.set(body, prefix.length);
    const digest = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, message),
    );
    let hex = "";
    for (const byte of digest) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  };

  return async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);

    if (pathname !== "/webhook") {
      return jsonResponse(404, "not_found");
    }

    if (req.method !== "POST") {
      return jsonResponse(405, "method_not_allowed");
    }

    const header = req.headers.get("webhook-signature");
    if (header === null) {
      return jsonResponse(401, "invalid_signature");
    }

    const parsed = SIGNATURE_PATTERN.exec(header);
    if (parsed === null) {
      return jsonResponse(401, "invalid_signature");
    }
    const [, t, signature] = parsed;

    const body = new Uint8Array(await req.arrayBuffer());

    let expected: string;
    try {
      expected = await sign(t, body);
    } catch {
      return jsonResponse(401, "invalid_signature");
    }
    if (!timingSafeEquals(expected, signature)) {
      return jsonResponse(401, "invalid_signature");
    }

    const drift = Math.abs(now().getTime() - Number(t) * 1000);
    if (drift > MAX_DRIFT_MS) {
      return jsonResponse(401, "stale_timestamp");
    }

    let event: unknown;
    try {
      event = JSON.parse(decoder.decode(body));
    } catch {
      return jsonResponse(400, "invalid_json");
    }

    if (acceptedSignatures.has(signature)) {
      return jsonResponse(409, "replayed");
    }
    // Reserve the signature before invoking onEvent so that a concurrent
    // duplicate cannot also reach onEvent. If onEvent fails, the delivery
    // was not accepted, so the reservation is lifted and it may be retried.
    acceptedSignatures.add(signature);

    try {
      await onEvent(event);
    } catch {
      acceptedSignatures.delete(signature);
      return jsonResponse(500, "handler_failed");
    }

    return new Response(null, { status: 204 });
  };
}
