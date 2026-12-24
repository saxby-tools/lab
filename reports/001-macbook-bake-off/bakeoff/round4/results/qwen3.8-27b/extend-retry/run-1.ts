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

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  const signal = init.signal;

  // Aborted before any attempt
  if (signal?.aborted) {
    throw signal.reason;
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

  // --- retry configuration ---
  const retry = init.retry;
  const hasRetry = retry !== undefined;

  // Validate before any attempt
  if (hasRetry) {
    const r = retry.retries ?? 2;
    const b = retry.baseDelayMs ?? 200;
    const m = retry.maxDelayMs ?? 5000;
    if (!Number.isInteger(r) || r < 0) {
      throw new RangeError("retries must be a non-negative integer");
    }
    if (!Number.isFinite(b) || b < 0) {
      throw new RangeError("baseDelayMs must be a finite non-negative number");
    }
    if (!Number.isFinite(m) || m < 0) {
      throw new RangeError("maxDelayMs must be a finite non-negative number");
    }
  }

  // Resolve dep defaults
  const sleepFn: (ms: number) => Promise<void> =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;

  const retries = retry?.retries ?? 2;
  const baseDelayMs = retry?.baseDelayMs ?? 200;
  const maxDelayMs = retry?.maxDelayMs ?? 5000;
  const retryNonIdempotent = retry?.retryNonIdempotent ?? false;
  const methodOk = IDEMPOTENT_METHODS.has(method) || retryNonIdempotent;

  const maxAttempts = hasRetry ? 1 + retries : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response: Response;

    // --- perform the fetch ---
    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (err) {
      // Network / transport error (or aborted fetch)
      if (signal?.aborted) {
        throw signal.reason;
      }
      if (hasRetry && methodOk) {
        if (attempt < maxAttempts) {
          // No response → no Retry-After header; use backoff
          const ms = computeBackoff(attempt, baseDelayMs, maxDelayMs, randomFn);
          await sleepWithAbort(ms, signal, sleepFn);
          continue;
        }
        throw new RetryError(attempt, err);
      }
      throw err;
    }

    // --- handle non-ok response ---
    if (!response.ok) {
      const bodyText = await response.text();
      const status = response.status;

      if (signal?.aborted) {
        throw signal.reason;
      }

      const canRetry = hasRetry && RETRYABLE_STATUSES.has(status) && methodOk;

      if (canRetry) {
        if (attempt < maxAttempts) {
          const ms = computeDelay(
            attempt,
            baseDelayMs,
            maxDelayMs,
            randomFn,
            nowFn,
            response,
          );
          await sleepWithAbort(ms, signal, sleepFn);
          continue;
        }
        throw new RetryError(attempt, new HttpError(status, bodyText));
      }

      throw new HttpError(status, bodyText);
    }

    // --- success path ---
    if (response.status === 204) {
      return undefined;
    }

    return await response.json();
  }

  // Unreachable, but satisfies the compiler
  throw new RetryError(maxAttempts, undefined);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function computeBackoff(
  k: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
  return Math.floor(backoff * random());
}

function computeDelay(
  k: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
  now: () => number,
  response: Response,
): number {
  const header = response.headers.get("Retry-After");

  if (header !== null) {
    // Pure ASCII digits → seconds
    if (/^\d+$/.test(header)) {
      return Math.min(parseInt(header, 10) * 1000, maxDelayMs);
    }

    // Date string
    const parsed = Date.parse(header);
    if (!Number.isNaN(parsed)) {
      return Math.min(Math.max(0, parsed - now()), maxDelayMs);
    }

    // Unparseable → fall through to backoff
  }

  return computeBackoff(k, baseDelayMs, maxDelayMs, random);
}

async function sleepWithAbort(
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (!signal) {
    await sleep(ms);
    return;
  }

  if (signal.aborted) {
    throw signal.reason;
  }

  let rejectAbort!: (reason: unknown) => void;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const handler = () => rejectAbort(signal.reason);
  signal.addEventListener("abort", handler, { once: true });

  try {
    await Promise.race([sleep(ms), abortPromise]);
  } finally {
    signal.removeEventListener("abort", handler);
  }
}
