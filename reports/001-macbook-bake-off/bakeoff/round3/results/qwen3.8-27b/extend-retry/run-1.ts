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
    super(`Failed after ${attempts} attempt(s)`);
    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  const signal = init.signal;

  // Reject immediately if the signal is already aborted.
  if (signal?.aborted) {
    throw signal.reason;
  }

  // Build the request once; every attempt reuses these values.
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

  // Resolve retry configuration and validate before any attempt.
  const retry = init.retry;
  let totalRetries = 0;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;
  let hasRetry = false;

  if (retry !== undefined) {
    hasRetry = true;
    totalRetries = retry.retries ?? 2;
    baseDelayMs = retry.baseDelayMs ?? 200;
    maxDelayMs = retry.maxDelayMs ?? 5000;
    retryNonIdempotent = retry.retryNonIdempotent ?? false;

    if (!Number.isInteger(totalRetries) || totalRetries < 0) {
      throw new RangeError("retries must be a non-negative integer");
    }
    if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
      throw new RangeError("baseDelayMs must be a finite number >= 0");
    }
    if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
      throw new RangeError("maxDelayMs must be a finite number >= 0");
    }
  }

  const canRetryMethod =
    IDEMPOTENT.has(method) || (hasRetry && retryNonIdempotent);

  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  let attempts = 0;
  let lastError: unknown;

  for (;;) {
    attempts++;

    // --- Attempt: one call to deps.fetch --------------------------------
    let response: Response;
    try {
      response = await deps.fetch(url, {
        method,
        headers,
        body,
        signal,
      });
    } catch (e) {
      // Fetch rejected (network error, abort, …).
      if (signal?.aborted) throw signal.reason;

      if (hasRetry && canRetryMethod) {
        lastError = e;
        if (attempts > totalRetries) {
          throw new RetryError(attempts, lastError);
        }
        // No Retry-After header on a rejected fetch → plain backoff.
        const k = attempts;
        const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
        const ms = Math.floor(backoff * random());
        await sleepWithAbort(ms, signal, sleep);
        continue;
      }

      throw e;
    }

    // Fetch resolved – check abort before doing anything further.
    if (signal?.aborted) throw signal.reason;

    // --- Error response --------------------------------------------------
    if (!response.ok) {
      const status = response.status;
      const retryable =
        RETRYABLE_STATUS.has(status) && hasRetry && canRetryMethod;

      const bodyText = await response.text();
      const err = new HttpError(status, bodyText);

      if (retryable) {
        lastError = err;
        if (attempts > totalRetries) {
          throw new RetryError(attempts, lastError);
        }

        // Determine delay: Retry-After header takes precedence when
        // it can be parsed; otherwise fall back to exponential backoff.
        const k = attempts;
        const retryAfter = response.headers.get("retry-after");
        let ms: number;

        if (retryAfter !== null) {
          const wait = parseRetryAfter(retryAfter, now);
          if (wait !== null) {
            // Retry-After supplied a concrete wait – no jitter.
            ms = Math.min(wait, maxDelayMs);
          } else {
            // Unparseable header → backoff with jitter.
            const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
            ms = Math.floor(backoff * random());
          }
        } else {
          const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
          ms = Math.floor(backoff * random());
        }

        await sleepWithAbort(ms, signal, sleep);
        continue;
      }

      throw err;
    }

    // --- Successful response ---------------------------------------------
    if (response.status === 204) return undefined;
    return await response.json();
  }
}

// ── helpers ───────────────────────────────────────────────────────────────

function parseRetryAfter(
  value: string,
  now: () => number,
): number | null {
  // "Only ASCII digits" → seconds.
  if (value.length > 0) {
    let allDigits = true;
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if (c < 48 || c > 57) {
        allDigits = false;
        break;
      }
    }
    if (allDigits) {
      return parseInt(value, 10) * 1000;
    }
  }

  // HTTP-date or other string → Date.parse.
  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) {
    return Math.max(0, parsed - now());
  }

  // Unparseable – caller should fall back to backoff.
  return null;
}

function sleepWithAbort(
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    sleep(ms).then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
