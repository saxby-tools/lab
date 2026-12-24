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
    super(`Request failed after ${attempts} attempts`);

    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

const IDEMPOTENT_METHODS = new Set([
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "OPTIONS",
]);

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

const RETRY_AFTER_SECONDS = /^[0-9]+$/;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function validateRetryOptions(retry: RetryOptions): void {
  const { retries, baseDelayMs, maxDelayMs } = retry;

  if (retries !== undefined && (!Number.isInteger(retries) || retries < 0)) {
    throw new RangeError(
      `retries must be an integer of 0 or more, received ${retries}`,
    );
  }

  if (
    baseDelayMs !== undefined &&
    (!Number.isFinite(baseDelayMs) || baseDelayMs < 0)
  ) {
    throw new RangeError(
      `baseDelayMs must be a finite number of 0 or more, received ${baseDelayMs}`,
    );
  }

  if (
    maxDelayMs !== undefined &&
    (!Number.isFinite(maxDelayMs) || maxDelayMs < 0)
  ) {
    throw new RangeError(
      `maxDelayMs must be a finite number of 0 or more, received ${maxDelayMs}`,
    );
  }
}

function retryAfterDelay(
  response: Response,
  maxDelayMs: number,
  now: () => number,
): number | undefined {
  const value = response.headers.get("retry-after");
  if (value === null) {
    return undefined;
  }

  let wait: number;

  if (RETRY_AFTER_SECONDS.test(value)) {
    wait = Number(value) * 1000;
  } else {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      return undefined;
    }
    wait = Math.max(0, parsed - now());
  }

  return Math.min(wait, maxDelayMs);
}

async function sleepWithAbort(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) {
    await sleep(ms);
    return;
  }

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    const sleeping = sleep(ms);
    // If the abort wins the race, a later rejection from sleep must not
    // surface as an unhandled promise rejection.
    sleeping.catch(() => {});
    await Promise.race([sleeping, aborted]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  const retry = init.retry;

  if (retry !== undefined) {
    validateRetryOptions(retry);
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

  const signal = init.signal;

  if (signal !== undefined && signal.aborted) {
    throw signal.reason;
  }

  const requestInit: RequestInit = { method, headers, body };

  if (signal !== undefined) {
    requestInit.signal = signal;
  }

  const retries = retry?.retries ?? 2;
  const baseDelayMs = retry?.baseDelayMs ?? 200;
  const maxDelayMs = retry?.maxDelayMs ?? 5000;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  const mayRetry =
    retry !== undefined &&
    (IDEMPOTENT_METHODS.has(method) || retry.retryNonIdempotent === true);

  const maxAttempts = mayRetry ? retries + 1 : 1;

  for (let attempt = 1; ; attempt++) {
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }

    let response: Response | undefined;
    let failure: unknown;
    let retryable = false;
    let networkFailure = false;

    try {
      response = await deps.fetch(url, requestInit);
    } catch (error) {
      networkFailure = true;
      failure = error;
      retryable = true;
    }

    if (!networkFailure && response !== undefined) {
      if (response.ok) {
        if (response.status === 204) {
          return undefined;
        }

        return await response.json();
      }

      failure = new HttpError(response.status, await response.text());
      retryable = RETRYABLE_STATUSES.has(response.status);
    }

    // An abort replaces any failure and stops retries.
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }

    if (!mayRetry || !retryable) {
      throw failure;
    }

    if (attempt >= maxAttempts) {
      throw new RetryError(attempt, failure);
    }

    let ms: number | undefined;

    if (!networkFailure && response !== undefined) {
      ms = retryAfterDelay(response, maxDelayMs, now);
    }

    if (ms === undefined) {
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      ms = Math.floor(backoff * random());
    }

    await sleepWithAbort(sleep, ms, signal);
  }
}
