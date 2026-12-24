export interface RetryOptions {
  retries?: number; // default 2
  baseDelayMs?: number; // default 200
  maxDelayMs?: number; // default 5000
  retryNonIdempotent?: boolean; // default false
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
  sleep?: (ms: number) => Promise<void>; // default: a real timer
  random?: () => number; // default: Math.random
  now?: () => number; // default: Date.now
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
    super(`Request failed after ${attempts} attempt${attempts === 1 ? "" : "s"}`);

    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function backoffDelay(
  k: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
  return Math.floor(backoff * random());
}

function retryDelayForResponse(
  response: Response,
  k: number,
  baseDelayMs: number,
  maxDelayMs: number,
  now: () => number,
  random: () => number,
): number {
  let retryAfter: string | null | undefined;
  try {
    const headers = (response as Response).headers as Headers | undefined;
    if (headers && typeof headers.get === "function") {
      retryAfter = headers.get("Retry-After");
    }
  } catch {
    retryAfter = undefined;
  }

  if (retryAfter !== undefined && retryAfter !== null) {
    if (/^[0-9]+$/.test(retryAfter)) {
      return Math.min(Number(retryAfter) * 1000, maxDelayMs);
    }
    const parsed = Date.parse(retryAfter);
    if (!Number.isNaN(parsed)) {
      const wait = Math.max(0, parsed - now());
      return Math.min(wait, maxDelayMs);
    }
  }

  return backoffDelay(k, baseDelayMs, maxDelayMs, random);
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

  if (typeof signal.addEventListener !== "function") {
    await sleep(ms);
    if (signal.aborted) {
      throw signal.reason;
    }
    return;
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    await Promise.race([sleep(ms), abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  const hasRetry = init.retry !== undefined;

  let retries = 2;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;

  if (hasRetry) {
    const retry: unknown = init.retry;
    if (typeof retry !== "object" || retry === null) {
      throw new RangeError("retry must be an object");
    }
    const retryOptions = retry as RetryOptions;

    if (retryOptions.retries !== undefined) {
      if (
        typeof retryOptions.retries !== "number" ||
        !Number.isInteger(retryOptions.retries) ||
        retryOptions.retries < 0
      ) {
        throw new RangeError("retries must be an integer of 0 or more");
      }
      retries = retryOptions.retries;
    }

    if (retryOptions.baseDelayMs !== undefined) {
      if (
        typeof retryOptions.baseDelayMs !== "number" ||
        !Number.isFinite(retryOptions.baseDelayMs) ||
        retryOptions.baseDelayMs < 0
      ) {
        throw new RangeError("baseDelayMs must be a finite number of 0 or more");
      }
      baseDelayMs = retryOptions.baseDelayMs;
    }

    if (retryOptions.maxDelayMs !== undefined) {
      if (
        typeof retryOptions.maxDelayMs !== "number" ||
        !Number.isFinite(retryOptions.maxDelayMs) ||
        retryOptions.maxDelayMs < 0
      ) {
        throw new RangeError("maxDelayMs must be a finite number of 0 or more");
      }
      maxDelayMs = retryOptions.maxDelayMs;
    }

    if (retryOptions.retryNonIdempotent !== undefined) {
      retryNonIdempotent = Boolean(retryOptions.retryNonIdempotent);
    }
  }

  const signal = init.signal;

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

  const sleepFn = deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;

  const mayRetryMethod = IDEMPOTENT_METHODS.has(method) || retryNonIdempotent;

  let attempts = 0;

  while (true) {
    if (signal?.aborted) {
      throw signal.reason;
    }

    attempts += 1;

    let response: Response;
    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      if (!hasRetry || !mayRetryMethod) {
        throw error;
      }
      if (attempts - 1 >= retries) {
        throw new RetryError(attempts, error);
      }
      const ms = backoffDelay(attempts, baseDelayMs, maxDelayMs, randomFn);
      await sleepWithAbort(ms, signal, sleepFn);
      continue;
    }

    if (signal?.aborted) {
      throw signal.reason;
    }

    if (!response.ok) {
      const retryableStatus = RETRYABLE_STATUSES.has(response.status);

      if (
        hasRetry &&
        mayRetryMethod &&
        retryableStatus &&
        attempts - 1 < retries
      ) {
        const ms = retryDelayForResponse(
          response,
          attempts,
          baseDelayMs,
          maxDelayMs,
          nowFn,
          randomFn,
        );
        await sleepWithAbort(ms, signal, sleepFn);
        continue;
      }

      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason;
        }
        throw error;
      }

      if (signal?.aborted) {
        throw signal.reason;
      }

      const httpError = new HttpError(response.status, text);

      if (hasRetry && mayRetryMethod && retryableStatus) {
        throw new RetryError(attempts, httpError);
      }
      throw httpError;
    }

    if (response.status === 204) {
      return undefined;
    }

    let value: unknown;
    try {
      value = await response.json();
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      throw error;
    }

    if (signal?.aborted) {
      throw signal.reason;
    }

    return value;
  }
}
