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
    super(`Failed after ${attempts} attempt${attempts === 1 ? "" : "s"}`);
    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
const RETRYABLE = new Set([429, 502, 503, 504]);

function sleepWithAbort(
  sleepFn: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) return sleepFn(ms);
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise<void>((resolve, reject) => {
    let done = false;
    const onAbort = (): void => {
      if (!done) {
        done = true;
        reject(signal.reason);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    sleepFn(ms).then(
      () => {
        if (!done) {
          done = true;
          signal.removeEventListener("abort", onAbort);
          resolve();
        }
      },
      (err) => {
        if (!done) {
          done = true;
          signal.removeEventListener("abort", onAbort);
          reject(err);
        }
      },
    );
  });
}

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  // --- validate retry options before any attempt ---
  if (init.retry !== undefined) {
    const { retries, baseDelayMs, maxDelayMs } = init.retry;
    if (retries !== undefined &&
        (!Number.isInteger(retries) || retries < 0)) {
      throw new RangeError("retries must be an integer >= 0");
    }
    if (baseDelayMs !== undefined &&
        (!Number.isFinite(baseDelayMs) || baseDelayMs < 0)) {
      throw new RangeError("baseDelayMs must be a finite number >= 0");
    }
    if (maxDelayMs !== undefined &&
        (!Number.isFinite(maxDelayMs) || maxDelayMs < 0)) {
      throw new RangeError("maxDelayMs must be a finite number >= 0");
    }
  }

  // --- build request (same as before) ---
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

  // --- resolved dependency defaults ---
  const signal = init.signal;
  const sleepFn =
    deps.sleep ??
    ((ms: number): Promise<void> =>
      new Promise<void>((r) => setTimeout(r, ms)));
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;

  // --- reject immediately if already aborted ---
  if (signal?.aborted) {
    throw signal.reason;
  }

  // --- retry configuration ---
  const hasRetry = init.retry !== undefined;
  const retries = init.retry?.retries ?? 2;
  const baseDelayMs = init.retry?.baseDelayMs ?? 200;
  const maxDelayMs = init.retry?.maxDelayMs ?? 5000;
  const retryNonIdempotent = init.retry?.retryNonIdempotent ?? false;
  const canRetry = hasRetry &&
    (IDEMPOTENT.has(method) || retryNonIdempotent);
  const maxAttempts = hasRetry ? retries + 1 : 1;

  let attemptCount = 0;
  let lastError: unknown;

  for (let k = 0; k < maxAttempts; k++) {
    attemptCount++;

    // Guard: aborted before this attempt starts
    if (signal?.aborted) throw signal.reason;

    // --- perform the attempt ---
    let response: Response;
    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (err: unknown) {
      // Network-level failure – always retryable in kind
      lastError = err;

      if (signal?.aborted) throw signal.reason;
      if (!canRetry) throw err;
      if (k >= retries) throw new RetryError(attemptCount, lastError);

      // Backoff with jitter (no Retry-After on a network error)
      const retryK = k + 1;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (retryK - 1));
      const ms = Math.floor(backoff * randomFn());
      await sleepWithAbort(sleepFn, ms, signal);
      continue;
    }

    // --- inspect response ---
    if (!response.ok) {
      const isRetryableStatus = RETRYABLE.has(response.status);
      const bodyText = await response.text();
      const httpError = new HttpError(response.status, bodyText);

      if (signal?.aborted) throw signal.reason;

      // Non-retryable status or non-idempotent method → throw immediately
      if (!canRetry || !isRetryableStatus) throw httpError;

      lastError = httpError;
      if (k >= retries) throw new RetryError(attemptCount, lastError);

      // --- compute delay for retry k+1 ---
      const retryK = k + 1;
      const retryAfter = response.headers.get("retry-after");

      let ms: number;

      if (retryAfter !== null) {
        if (/^\d+$/.test(retryAfter)) {
          // Pure digits → seconds
          ms = Math.min(parseInt(retryAfter, 10) * 1000, maxDelayMs);
        } else {
          const parsed = Date.parse(retryAfter);
          if (!Number.isNaN(parsed)) {
            ms = Math.min(Math.max(0, parsed - nowFn()), maxDelayMs);
          } else {
            // Unparseable – fall through to backoff
            const backoff =
              Math.min(maxDelayMs, baseDelayMs * 2 ** (retryK - 1));
            ms = Math.floor(backoff * randomFn());
          }
        }
      } else {
        const backoff =
          Math.min(maxDelayMs, baseDelayMs * 2 ** (retryK - 1));
        ms = Math.floor(backoff * randomFn());
      }

      await sleepWithAbort(sleepFn, ms, signal);
      continue;
    }

    // --- success ---
    if (response.status === 204) return undefined;
    return await response.json();
  }

  // Unreachable when maxAttempts > 0, but satisfies the type checker.
  throw new RetryError(attemptCount, lastError);
}
