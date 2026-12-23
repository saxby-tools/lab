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

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function sleepWithSignal(
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.reject(signal.reason);

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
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

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  const signal = init.signal;
  if (signal?.aborted) {
    throw signal.reason;
  }

  const retry = init.retry;
  const retries = retry?.retries ?? 2;
  const baseDelayMs = retry?.baseDelayMs ?? 200;
  const maxDelayMs = retry?.maxDelayMs ?? 5000;
  const retryNonIdempotent = retry?.retryNonIdempotent ?? false;

  if (retry) {
    if (!Number.isInteger(retries) || retries < 0) {
      throw new RangeError("retries must be a non-negative integer");
    }
    if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
      throw new RangeError("baseDelayMs must be a finite non-negative number");
    }
    if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
      throw new RangeError("maxDelayMs must be a finite non-negative number");
    }
  }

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

  const isIdempotent = IDEMPOTENT_METHODS.has(method);
  const totalAttempts = retry ? 1 + retries : 1;

  let lastError: unknown;

  for (let attempt = 1; attempt <= totalAttempts; attempt++) {
    let response: Response;

    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (err) {
      lastError = err;

      if (signal?.aborted) {
        throw signal.reason;
      }

      const canRetry = !!retry && (isIdempotent || retryNonIdempotent);
      if (!canRetry) throw err;
      if (attempt === totalAttempts) break;

      const k = attempt;
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
      const ms = Math.floor(backoff * random());

      await sleepWithSignal(ms, signal, sleep);
      continue;
    }

    if (!response.ok) {
      const text = await response.text();
      const httpError = new HttpError(response.status, text);
      lastError = httpError;

      if (signal?.aborted) {
        throw signal.reason;
      }

      const isRetryableStatus = RETRYABLE_STATUSES.has(response.status);
      const canRetry = !!retry && isRetryableStatus && (isIdempotent || retryNonIdempotent);
      if (!canRetry) throw httpError;
      if (attempt === totalAttempts) break;

      const k = attempt;
      const retryAfter = response.headers.get("Retry-After");

      let ms: number;
      let usedRetryAfter = false;

      if (retryAfter !== null) {
        if (/^\d+$/.test(retryAfter)) {
          ms = Math.min(parseInt(retryAfter, 10) * 1000, maxDelayMs);
          usedRetryAfter = true;
        } else {
          const parsed = Date.parse(retryAfter);
          if (!Number.isNaN(parsed)) {
            ms = Math.min(Math.max(0, parsed - now()), maxDelayMs);
            usedRetryAfter = true;
          }
        }
      }

      if (!usedRetryAfter) {
        const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
        ms = Math.floor(backoff * random());
      }

      await sleepWithSignal(ms, signal, sleep);
      continue;
    }

    if (response.status === 204) {
      return undefined;
    }

    return await response.json();
  }

  throw new RetryError(totalAttempts, lastError);
}
