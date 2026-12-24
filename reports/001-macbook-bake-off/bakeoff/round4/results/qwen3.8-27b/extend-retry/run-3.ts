export interface RetryOptions {
  retries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryNonIdempotent?: boolean;
}

export interface JsonInit {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  retry?: RetryOptions;
  signal?: AbortSignal;
}

export interface Deps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export class HttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`HTTP ${status}`);
    this.name = "HttpError";
    this.status = status;
    this.body = body;
  }
}

export class RetryError extends Error {
  readonly attempts: number;
  readonly lastError: unknown;

  constructor(attempts: number, lastError: unknown) {
    super(`Retried ${attempts} time(s), last error: ${String(lastError)}`);
    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    accept: "application/json",
    ...init.headers,
  };

  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }

  // ── Retry configuration ──────────────────────────────────────────
  const hasRetry = init.retry !== undefined;
  let retries = 2;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;

  if (hasRetry) {
    retries = init.retry!.retries ?? 2;
    baseDelayMs = init.retry!.baseDelayMs ?? 200;
    maxDelayMs = init.retry!.maxDelayMs ?? 5000;
    retryNonIdempotent = init.retry!.retryNonIdempotent ?? false;

    if (!Number.isInteger(retries) || retries < 0) {
      throw new RangeError("retries must be a non-negative integer");
    }
    if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
      throw new RangeError("baseDelayMs must be a non-negative finite number");
    }
    if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
      throw new RangeError("maxDelayMs must be a non-negative finite number");
    }
  }

  const signal = init.signal;
  const sleepFn =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;

  // Reject immediately if the signal was already aborted before any attempt.
  if (signal?.aborted) {
    throw signal.reason;
  }

  const IDEMPOTENT = ["GET", "HEAD", "PUT", "DELETE", "OPTIONS"];
  const canRetryMethod = IDEMPOTENT.includes(method) || retryNonIdempotent;
  const totalAttempts = hasRetry ? 1 + retries : 1;

  // ── Helpers ───────────────────────────────────────────────────────

  // Sleep that races against the abort signal so we never wait for the
  // timer if the signal fires mid-sleep.
  function doSleep(ms: number): Promise<void> {
    if (!signal) return sleepFn(ms);
    const s = signal;
    if (s.aborted) return Promise.reject(s.reason);
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => reject(s.reason);
      s.addEventListener("abort", onAbort, { once: true });
      sleepFn(ms).then(
        () => {
          s.removeEventListener("abort", onAbort);
          resolve();
        },
        (err: unknown) => {
          s.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  // Exponential backoff with full jitter.
  // k is 1-indexed (first retry = 1).
  function backoffMs(k: number): number {
    const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
    return Math.floor(backoff * randomFn());
  }

  // Resolve a Retry-After header to a millisecond delay.
  // Returns the jittered backoff when the header is absent or unparseable.
  function resolveRetryAfter(header: string, k: number): number {
    // Pure-ASCII-digit string → number of seconds
    if (/^\d+$/.test(header)) {
      return Math.min(parseInt(header, 10) * 1000, maxDelayMs);
    }
    // HTTP-date → absolute time
    const parsed = Date.parse(header);
    if (!Number.isNaN(parsed)) {
      return Math.min(Math.max(0, parsed - nowFn()), maxDelayMs);
    }
    // Unparseable: fall back to backoff (with jitter → calls randomFn)
    return backoffMs(k);
  }

  // ── Attempt loop ──────────────────────────────────────────────────

  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    let response: Response;

    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (err: unknown) {
      // deps.fetch rejected (network error, abort, …)
      if (signal?.aborted) throw signal.reason;

      if (hasRetry && canRetryMethod) {
        if (attempt < retries) {
          const ms = backoffMs(attempt + 1);
          await doSleep(ms);
          continue;
        }
        throw new RetryError(attempt + 1, err);
      }
      throw err;
    }

    // 204 No Content — success, no body to parse.
    if (response.status === 204) {
      return undefined;
    }

    if (!response.ok) {
      const status = response.status;
      const retryableStatus =
        status === 429 || status === 502 || status === 503 || status === 504;
      const retryable = hasRetry && retryableStatus && canRetryMethod;

      // Retry the attempt.
      if (retryable && attempt < retries) {
        if (signal?.aborted) throw signal.reason;

        const k = attempt + 1;
        const retryAfter = response.headers.get("retry-after");
        const ms =
          retryAfter !== null
            ? resolveRetryAfter(retryAfter, k)
            : backoffMs(k);

        await doSleep(ms);
        continue;
      }

      // No retry left or not retryable — surface the error.
      if (signal?.aborted) throw signal.reason;

      let bodyText: string;
      try {
        bodyText = await response.text();
      } catch (err: unknown) {
        if (signal?.aborted) throw signal.reason;
        throw err;
      }

      const httpError = new HttpError(status, bodyText);

      if (retryable) {
        throw new RetryError(attempt + 1, httpError);
      }
      throw httpError;
    }

    // 2xx with a JSON body.
    if (signal?.aborted) throw signal.reason;
    try {
      return await response.json();
    } catch (err: unknown) {
      if (signal?.aborted) throw signal.reason;
      throw err;
    }
  }

  // Unreachable: the loop always returns or throws.
  throw new Error("unreachable");
}
