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
    super(`Failed after ${attempts} attempt${attempts === 1 ? "" : "s"}`);
    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

function computeBackoffMs(
  k: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
  return Math.floor(backoff * random());
}

function getRetryAfterHeader(response: Response): string | null {
  const headers: unknown = response.headers;
  if (headers !== null && typeof headers === "object") {
    const maybeGet = (headers as { get?: unknown }).get;
    if (typeof maybeGet === "function") {
      const value = (maybeGet as (name: string) => unknown).call(
        headers,
        "Retry-After",
      );
      return value == null ? null : String(value);
    }
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "retry-after") {
        const value = (headers as Record<string, unknown>)[key];
        return value == null ? null : String(value);
      }
    }
  }
  return null;
}

function computeRetryDelay(
  response: Response,
  k: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
  now: () => number,
): number {
  const headerValue = getRetryAfterHeader(response);
  if (headerValue !== null) {
    if (/^[0-9]+$/.test(headerValue)) {
      const wait = Number(headerValue) * 1000;
      return Math.min(wait, maxDelayMs);
    }
    const parsed = Date.parse(headerValue);
    if (!Number.isNaN(parsed)) {
      const wait = Math.max(0, parsed - now());
      return Math.min(wait, maxDelayMs);
    }
  }
  return computeBackoffMs(k, baseDelayMs, maxDelayMs, random);
}

function sleepWithSignal(
  ms: number,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) {
    return sleep(ms);
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  let sleepPromise: Promise<void>;
  try {
    sleepPromise = sleep(ms);
  } catch (err) {
    if (signal.aborted) {
      return Promise.reject(signal.reason);
    }
    return Promise.reject(err);
  }

  if (signal.aborted) {
    sleepPromise.catch(() => {});
    return Promise.reject(signal.reason);
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      signal.removeEventListener("abort", onAbort);
      sleepPromise.catch(() => {});
      reject(signal.reason);
      return;
    }
    sleepPromise.then(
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
  const hasRetry = init.retry !== undefined;

  let retries = 2;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;

  if (init.retry !== undefined) {
    const retry = init.retry;
    if (retry.retries !== undefined) {
      if (!Number.isInteger(retry.retries) || retry.retries < 0) {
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
  const sleepFn: (ms: number) => Promise<void> = deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const randomFn: () => number = deps.random ?? (() => Math.random());
  const nowFn: () => number = deps.now ?? (() => Date.now());

  const idempotentMethods = new Set([
    "GET",
    "HEAD",
    "PUT",
    "DELETE",
    "OPTIONS",
  ]);
  const allowRetryMethod = idempotentMethods.has(method) ||
    retryNonIdempotent;

  let attempts = 0;

  while (true) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    attempts++;

    let response: Response;
    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (err) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      if (!hasRetry || !allowRetryMethod) {
        throw err;
      }
      if (attempts > retries) {
        throw new RetryError(attempts, err);
      }
      const ms = computeBackoffMs(
        attempts,
        baseDelayMs,
        maxDelayMs,
        randomFn,
      );
      await sleepWithSignal(ms, sleepFn, signal);
      continue;
    }

    if (signal?.aborted) {
      throw signal.reason;
    }

    if (!response.ok) {
      let httpError: HttpError;
      try {
        const text = await response.text();
        if (signal?.aborted) {
          throw signal.reason;
        }
        httpError = new HttpError(response.status, text);
      } catch (err) {
        if (signal?.aborted) {
          throw signal.reason;
        }
        throw err;
      }
      if (signal?.aborted) {
        throw signal.reason;
      }

      const isRetryableStatus =
        response.status === 429 ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504;

      if (!hasRetry || !isRetryableStatus || !allowRetryMethod) {
        throw httpError;
      }
      if (attempts > retries) {
        throw new RetryError(attempts, httpError);
      }
      const ms = computeRetryDelay(
        response,
        attempts,
        baseDelayMs,
        maxDelayMs,
        randomFn,
        nowFn,
      );
      await sleepWithSignal(ms, sleepFn, signal);
      continue;
    }

    if (response.status === 204) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      return undefined;
    }

    let result: unknown;
    try {
      result = await response.json();
    } catch (err) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      throw err;
    }
    if (signal?.aborted) {
      throw signal.reason;
    }
    return result;
  }
}
