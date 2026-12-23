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
    super(
      attempts === 1
        ? "Request failed after 1 attempt"
        : `Request failed after ${attempts} attempts`,
    );

    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

function getRetryAfterHeader(response: Response): string | undefined {
  const headers: unknown = (response as { headers?: unknown }).headers;

  if (!headers) {
    return undefined;
  }

  if (typeof (headers as { get?: unknown }).get === "function") {
    const headersWithGet = headers as { get: (name: string) => unknown };
    try {
      const first = headersWithGet.get("Retry-After");
      if (typeof first === "string") {
        return first;
      }
      if (first !== null && first !== undefined) {
        return String(first);
      }

      const second = headersWithGet.get("retry-after");
      if (typeof second === "string") {
        return second;
      }
      if (second !== null && second !== undefined) {
        return String(second);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  if (typeof headers === "object") {
    for (const [key, value] of Object.entries(
      headers as Record<string, unknown>,
    )) {
      if (key.toLowerCase() === "retry-after") {
        if (typeof value === "string") {
          return value;
        }
        if (value !== null && value !== undefined) {
          return String(value);
        }
      }
    }
  }

  return undefined;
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
  const hasRetry = init.retry !== undefined;

  let retries = 2;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;

  if (hasRetry) {
    const retry = init.retry!;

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

  const sleepFn = deps.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;

  const idempotentMethods = new Set([
    "GET",
    "HEAD",
    "PUT",
    "DELETE",
    "OPTIONS",
  ]);
  const canRetryMethod = idempotentMethods.has(method) || retryNonIdempotent;

  const sleepWithAbort = async (ms: number): Promise<void> => {
    if (!signal || typeof signal.addEventListener !== "function") {
      await sleepFn(ms);
      if (signal?.aborted) {
        throw signal.reason;
      }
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

    if (signal.aborted) {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
      throw signal.reason;
    }

    try {
      await Promise.race([sleepFn(ms), abortPromise]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  const computeBackoffMs = (k: number): number => {
    const backoff = Math.min(maxDelayMs, baseDelayMs * (2 ** (k - 1)));
    return Math.floor(backoff * randomFn());
  };

  const computeRetryAfterMs = (response: Response): number | undefined => {
    const headerValue = getRetryAfterHeader(response);
    if (headerValue === undefined) {
      return undefined;
    }

    if (/^[0-9]+$/.test(headerValue)) {
      const wait = Number(headerValue) * 1000;
      return Math.min(wait, maxDelayMs);
    }

    const parsed = Date.parse(headerValue);
    if (!Number.isNaN(parsed)) {
      const wait = Math.max(0, parsed - nowFn());
      return Math.min(wait, maxDelayMs);
    }

    return undefined;
  };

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
      if (!hasRetry || !canRetryMethod) {
        throw error;
      }
      if (attempts > retries) {
        throw new RetryError(attempts, error);
      }
      const ms = computeBackoffMs(attempts);
      await sleepWithAbort(ms);
      continue;
    }

    if (signal?.aborted) {
      throw signal.reason;
    }

    if (!response.ok) {
      let httpError: HttpError;
      try {
        httpError = new HttpError(response.status, await response.text());
      } catch (error) {
        if (signal?.aborted) {
          throw signal.reason;
        }
        throw error;
      }

      if (signal?.aborted) {
        throw signal.reason;
      }

      const isRetryableStatus =
        response.status === 429 ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504;

      if (!hasRetry || !isRetryableStatus || !canRetryMethod) {
        throw httpError;
      }
      if (attempts > retries) {
        throw new RetryError(attempts, httpError);
      }

      const retryAfterMs = computeRetryAfterMs(response);
      const ms = retryAfterMs !== undefined
        ? retryAfterMs
        : computeBackoffMs(attempts);
      await sleepWithAbort(ms);
      continue;
    }

    if (response.status === 204) {
      return undefined;
    }

    try {
      const data = await response.json();
      if (signal?.aborted) {
        throw signal.reason;
      }
      return data;
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      throw error;
    }
  }
}
