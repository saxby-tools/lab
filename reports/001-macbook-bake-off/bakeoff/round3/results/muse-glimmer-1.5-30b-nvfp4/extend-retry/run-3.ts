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
    super(`Request failed after ${attempts} attempt${
      attempts === 1 ? "" : "s"
    }`);

    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "OPTIONS",
]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function computeBackoffMs(
  retryNumber: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (retryNumber - 1));
  return Math.floor(backoff * random());
}

function retryAfterMs(
  response: Response,
  maxDelayMs: number,
  now: () => number,
): number | undefined {
  let value: string | null = null;
  try {
    const headers = response.headers;
    if (!headers || typeof headers.get !== "function") {
      return undefined;
    }
    value = headers.get("Retry-After");
  } catch {
    return undefined;
  }

  if (typeof value !== "string") {
    return undefined;
  }

  if (/^[0-9]+$/.test(value)) {
    return Math.min(Number(value) * 1000, maxDelayMs);
  }

  const parsed = Date.parse(value);
  if (!Number.isNaN(parsed)) {
    const wait = Math.max(0, parsed - now());
    return Math.min(wait, maxDelayMs);
  }

  return undefined;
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

  if (signal.aborted) {
    throw signal.reason;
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
  const hasRetry = init.retry !== undefined;

  let retries = 2;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;

  if (hasRetry) {
    const retry = init.retry!;
    if (retry.retries !== undefined) {
      if (
        typeof retry.retries !== "number" ||
        !Number.isInteger(retry.retries) ||
        retry.retries < 0
      ) {
        throw new RangeError("retries must be an integer of 0 or more");
      }
      retries = retry.retries;
    }
    if (retry.baseDelayMs !== undefined) {
      if (
        typeof retry.baseDelayMs !== "number" ||
        !Number.isFinite(retry.baseDelayMs) ||
        retry.baseDelayMs < 0
      ) {
        throw new RangeError(
          "baseDelayMs must be a finite number of 0 or more",
        );
      }
      baseDelayMs = retry.baseDelayMs;
    }
    if (retry.maxDelayMs !== undefined) {
      if (
        typeof retry.maxDelayMs !== "number" ||
        !Number.isFinite(retry.maxDelayMs) ||
        retry.maxDelayMs < 0
      ) {
        throw new RangeError(
          "maxDelayMs must be a finite number of 0 or more",
        );
      }
      maxDelayMs = retry.maxDelayMs;
    }
    if (retry.retryNonIdempotent !== undefined) {
      retryNonIdempotent = retry.retryNonIdempotent;
    }
  }

  const signal = init.signal;

  const throwIfAborted = (): void => {
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }
  };

  throwIfAborted();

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

  const requestInit: RequestInit = { method, headers, body };
  if (signal !== undefined) {
    requestInit.signal = signal;
  }

  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  const isRetryableMethod = IDEMPOTENT_METHODS.has(method) ||
    retryNonIdempotent;
  const maxAttempts = hasRetry ? retries + 1 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfAborted();

    let response: Response;
    try {
      response = await deps.fetch(url, requestInit);
    } catch (error) {
      throwIfAborted();

      if (!hasRetry || !isRetryableMethod) {
        throw error;
      }

      if (attempt >= maxAttempts) {
        throw new RetryError(attempt, error);
      }

      const ms = computeBackoffMs(attempt, baseDelayMs, maxDelayMs, random);
      await sleepWithAbort(sleep, ms, signal);
      continue;
    }

    throwIfAborted();

    if (!response.ok) {
      let responseBody: string;
      try {
        responseBody = await response.text();
      } catch (error) {
        throwIfAborted();
        throw error;
      }

      throwIfAborted();

      const httpError = new HttpError(response.status, responseBody);

      if (
        !hasRetry ||
        !isRetryableMethod ||
        !RETRYABLE_STATUSES.has(response.status)
      ) {
        throw httpError;
      }

      if (attempt >= maxAttempts) {
        throw new RetryError(attempt, httpError);
      }

      const afterMs = retryAfterMs(response, maxDelayMs, now);
      const ms = afterMs !== undefined
        ? afterMs
        : computeBackoffMs(attempt, baseDelayMs, maxDelayMs, random);
      await sleepWithAbort(sleep, ms, signal);
      continue;
    }

    if (response.status === 204) {
      return undefined;
    }

    let result: unknown;
    try {
      result = await response.json();
    } catch (error) {
      throwIfAborted();
      throw error;
    }

    throwIfAborted();
    return result;
  }

  // Unreachable: the loop always returns or throws on the first iteration.
  throw new Error("fetchJson: attempts exhausted");
}
