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
    super(`Request failed after ${attempts} attempts`);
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
  const sleepFn = deps.sleep ?? ((ms) => new Promise((res) => setTimeout(res, ms)));
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;

  if (init.retry) {
    const { retries = 2, baseDelayMs = 200, maxDelayMs = 5000 } = init.retry;
    if (!Number.isInteger(retries) || retries < 0) throw new RangeError("retries must be an integer of 0 or more");
    if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) throw new RangeError("baseDelayMs must be a finite number of 0 or more");
    if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) throw new RangeError("maxDelayMs must be a finite number of 0 or more");
  }

  const method = (init.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = { accept: "application/json", ...init.headers };
  let body: string | undefined;
  if (init.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.body);
  }

  const idempotentMethods = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
  const isIdempotent = idempotentMethods.has(method) || !!init.retry?.retryNonIdempotent;

  let attempt = 0;
  let lastError: unknown;

  while (true) {
    attempt++;
    if (init.signal?.aborted) throw init.signal.reason;

    let response: Response | undefined;
    try {
      response = await deps.fetch(url, { method, headers, body, signal: init.signal });
      if (response.ok) {
        if (response.status === 204) return undefined;
        return await response.json();
      }
      const errorBody = await response.text();
      throw new HttpError(response.status, errorBody);
    } catch (err) {
      if (init.signal?.aborted) throw init.signal.reason;
      lastError = err;

      const isRetryableStatus = err instanceof HttpError && [429, 502, 503, 504].includes(err.status);
      const isNetworkError = !(err instanceof HttpError);
      const shouldRetry = init.retry !== undefined && (isRetryableStatus || isNetworkError) && isIdempotent;

      const maxAttempts = 1 + (init.retry?.retries ?? 2);
      if (!shouldRetry || attempt >= maxAttempts) {
        if (!shouldRetry) throw err;
        throw new RetryError(attempt, lastError);
      }

      const baseDelayMs = init.retry?.baseDelayMs ?? 200;
      const maxDelayMs = init.retry?.maxDelayMs ?? 5000;
      let ms: number;

      const retryAfter = response?.headers.get("Retry-After");
      let wait: number | undefined;
      if (retryAfter) {
        if (/^\d+$/.test(retryAfter)) {
          wait = parseInt(retryAfter, 10) * 1000;
        } else {
          const parsed = Date.parse(retryAfter);
          if (!isNaN(parsed)) wait = Math.max(0, parsed - nowFn());
        }
      }

      if (wait !== undefined) {
        ms = Math.min(wait, maxDelayMs);
      } else {
        const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        ms = Math.floor(backoff * randomFn());
      }

      await Promise.race([
        sleepFn(ms),
        new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
      ]);
    }
  }
}
