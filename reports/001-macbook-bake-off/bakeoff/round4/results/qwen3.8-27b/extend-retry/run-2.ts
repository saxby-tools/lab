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
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

  const signal = init.signal;
  const retry = init.retry;
  const sleepFn = deps.sleep ?? defaultSleep;
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;

  // ---- validate retry options (before any attempt) ----
  let totalAttempts = 1;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;

  if (retry) {
    const r = retry.retries ?? 2;
    const bd = retry.baseDelayMs ?? 200;
    const md = retry.maxDelayMs ?? 5000;

    if (!Number.isInteger(r) || r < 0) {
      throw new RangeError("retries must be a non-negative integer");
    }
    if (!Number.isFinite(bd) || bd < 0) {
      throw new RangeError("baseDelayMs must be a non-negative finite number");
    }
    if (!Number.isFinite(md) || md < 0) {
      throw new RangeError("maxDelayMs must be a non-negative finite number");
    }

    totalAttempts = 1 + r;
    baseDelayMs = bd;
    maxDelayMs = md;
  }

  // Aborted before any attempt
  if (signal?.aborted) {
    throw signal.reason;
  }

  const methodOk = IDEMPOTENT.has(method) || retry?.retryNonIdempotent === true;
  let k = 0; // retry counter, 1-indexed

  for (let attempt = 0; attempt < totalAttempts; attempt++) {
    // Aborted before this attempt
    if (signal?.aborted) {
      throw signal.reason;
    }

    let lastErr: unknown;
    let isRetryable = false;
    let retryAfterHeader: string | null = null;
    let gotResponse = false;

    try {
      const response = await deps.fetch(url, {
        method,
        headers,
        body,
        signal,
      });
      gotResponse = true;

      if (!response.ok) {
        lastErr = new HttpError(response.status, await response.text());
        retryAfterHeader = response.headers.get("retry-after");
        if (retry && RETRYABLE_STATUSES.has(response.status) && methodOk) {
          isRetryable = true;
        }
      } else {
        if (response.status === 204) return undefined;
        return await response.json();
      }
    } catch (e) {
      if (!gotResponse) {
        // deps.fetch rejected (network error, abort, etc.)
        lastErr = e;
        if (retry && methodOk) {
          isRetryable = true;
        }
      } else {
        // Error during response processing (e.g. JSON parse failure)
        // Not retryable.
        lastErr = e;
      }
    }

    // Aborted by the time the attempt failed
    if (signal?.aborted) {
      throw signal.reason;
    }

    if (!isRetryable) {
      throw lastErr;
    }

    // All retries exhausted
    if (attempt === totalAttempts - 1) {
      throw new RetryError(totalAttempts, lastErr);
    }

    // ---- compute delay ----
    k++;
    let ms: number;

    if (retryAfterHeader !== null) {
      let used = false;
      if (/^\d+$/.test(retryAfterHeader)) {
        ms = Math.min(parseInt(retryAfterHeader, 10) * 1000, maxDelayMs);
        used = true;
      } else {
        const parsed = Date.parse(retryAfterHeader);
        if (!Number.isNaN(parsed)) {
          ms = Math.min(Math.max(0, parsed - nowFn()), maxDelayMs);
          used = true;
        }
      }
      if (!used) {
        const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
        ms = Math.floor(backoff * randomFn());
      }
    } else {
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
      ms = Math.floor(backoff * randomFn());
    }

    // ---- sleep before next retry, respecting abort ----
    if (signal) {
      if (signal.aborted) {
        throw signal.reason;
      }
      const sleepP = sleepFn(ms);
      const abortP = new Promise<never>((_, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
      await Promise.race([sleepP, abortP]);
    } else {
      await sleepFn(ms);
    }
  }

  // Unreachable: every path inside the loop either returns or throws.
  throw new Error("unreachable");
}
