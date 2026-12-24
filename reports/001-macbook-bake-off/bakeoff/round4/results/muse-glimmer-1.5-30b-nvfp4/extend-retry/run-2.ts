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
      `Retry failed after ${attempts} attempt${attempts === 1 ? "" : "s"}`,
    );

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

  let hasRetry = false;
  let maxRetries = 0;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;

  if (init.retry !== undefined) {
    hasRetry = true;
    const retry = init.retry;

    const retriesValue = retry.retries === undefined ? 2 : retry.retries;
    const baseDelayValue = retry.baseDelayMs === undefined
      ? 200
      : retry.baseDelayMs;
    const maxDelayValue = retry.maxDelayMs === undefined
      ? 5000
      : retry.maxDelayMs;

    if (!Number.isInteger(retriesValue) || retriesValue < 0) {
      throw new RangeError("retries must be an integer of 0 or more");
    }
    if (
      typeof baseDelayValue !== "number" ||
      !Number.isFinite(baseDelayValue) ||
      baseDelayValue < 0
    ) {
      throw new RangeError(
        "baseDelayMs must be a finite number of 0 or more",
      );
    }
    if (
      typeof maxDelayValue !== "number" ||
      !Number.isFinite(maxDelayValue) ||
      maxDelayValue < 0
    ) {
      throw new RangeError(
        "maxDelayMs must be a finite number of 0 or more",
      );
    }

    maxRetries = retriesValue;
    baseDelayMs = baseDelayValue;
    maxDelayMs = maxDelayValue;
    retryNonIdempotent = retry.retryNonIdempotent ?? false;
  }

  const sleep: (ms: number) => Promise<void> = deps.sleep !== undefined
    ? deps.sleep
    : (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });

  const random: () => number = deps.random !== undefined
    ? deps.random
    : Math.random;
  const now: () => number = deps.now !== undefined ? deps.now : Date.now;

  const isIdempotent =
    method === "GET" ||
    method === "HEAD" ||
    method === "PUT" ||
    method === "DELETE" ||
    method === "OPTIONS";
  const mayRetryMethod = isIdempotent || retryNonIdempotent;

  const throwIfAborted = (): void => {
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }
  };

  const sleepWithAbort = async (ms: number): Promise<void> => {
    if (signal === undefined) {
      await sleep(ms);
      return;
    }
    if (signal.aborted) {
      throw signal.reason;
    }
    if (typeof signal.addEventListener !== "function") {
      await sleep(ms);
      throwIfAborted();
      return;
    }

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      await Promise.race([
        (async () => {
          await sleep(ms);
        })(),
        abortPromise,
      ]);
    } finally {
      if (onAbort !== undefined && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
    }
    throwIfAborted();
  };

  const computeDelayMs = (k: number, response: Response | undefined): number => {
    if (response !== undefined) {
      const headerValue: string | null | undefined =
        response.headers?.get("Retry-After");
      if (typeof headerValue === "string") {
        if (/^[0-9]+$/.test(headerValue)) {
          return Math.min(Number(headerValue) * 1000, maxDelayMs);
        }
        const parsed = Date.parse(headerValue);
        if (!Number.isNaN(parsed)) {
          return Math.min(Math.max(0, parsed - now()), maxDelayMs);
        }
      }
    }
    const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
    return Math.floor(backoff * random());
  };

  let attempt = 0;

  while (true) {
    throwIfAborted();
    attempt += 1;

    let response: Response;
    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (error) {
      throwIfAborted();
      if (!hasRetry || !mayRetryMethod) {
        throw error;
      }
      if (attempt - 1 >= maxRetries) {
        throw new RetryError(attempt, error);
      }
      const ms = computeDelayMs(attempt, undefined);
      await sleepWithAbort(ms);
      continue;
    }

    throwIfAborted();

    if (!response.ok) {
      let text: string;
      try {
        text = await response.text();
      } catch (error) {
        throwIfAborted();
        throw error;
      }
      throwIfAborted();

      const httpError = new HttpError(response.status, text);
      const retryableStatus =
        response.status === 429 ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504;

      if (!hasRetry || !mayRetryMethod || !retryableStatus) {
        throw httpError;
      }
      if (attempt - 1 >= maxRetries) {
        throw new RetryError(attempt, httpError);
      }

      const ms = computeDelayMs(attempt, response);
      await sleepWithAbort(ms);
      continue;
    }

    if (response.status === 204) {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      throwIfAborted();
      throw error;
    }
    throwIfAborted();
    return parsed;
  }
}
