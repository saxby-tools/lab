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
    super(`Retry failed after ${attempts} attempt${attempts === 1 ? "" : "s"}`);

    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  let hasRetry = false;
  let retries = 2;
  let baseDelayMs = 200;
  let maxDelayMs = 5000;
  let retryNonIdempotent = false;

  if (init.retry !== undefined) {
    hasRetry = true;
    const retryOptions = init.retry;

    retries = retryOptions.retries === undefined ? 2 : retryOptions.retries;
    baseDelayMs = retryOptions.baseDelayMs === undefined
      ? 200
      : retryOptions.baseDelayMs;
    maxDelayMs = retryOptions.maxDelayMs === undefined
      ? 5000
      : retryOptions.maxDelayMs;
    retryNonIdempotent = retryOptions.retryNonIdempotent === undefined
      ? false
      : retryOptions.retryNonIdempotent;

    if (!Number.isInteger(retries) || retries < 0) {
      throw new RangeError("retries must be an integer of 0 or more");
    }
    if (
      typeof baseDelayMs !== "number" ||
      !Number.isFinite(baseDelayMs) ||
      baseDelayMs < 0
    ) {
      throw new RangeError(
        "baseDelayMs must be a finite number of 0 or more",
      );
    }
    if (
      typeof maxDelayMs !== "number" ||
      !Number.isFinite(maxDelayMs) ||
      maxDelayMs < 0
    ) {
      throw new RangeError(
        "maxDelayMs must be a finite number of 0 or more",
      );
    }
  }

  const sleepFn = deps.sleep ?? defaultSleep;
  const randomFn = deps.random ?? Math.random;
  const nowFn = deps.now ?? Date.now;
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

  const idempotentMethods = new Set([
    "GET",
    "HEAD",
    "PUT",
    "DELETE",
    "OPTIONS",
  ]);
  const methodRetryable = idempotentMethods.has(method) ||
    retryNonIdempotent;

  const retryableStatuses = new Set([429, 502, 503, 504]);

  const sleepWithAbort = async (ms: number): Promise<void> => {
    if (signal === undefined) {
      await sleepFn(ms);
      return;
    }

    const abortSignal = signal;
    if (abortSignal.aborted) {
      throw abortSignal.reason;
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        reject(abortSignal.reason);
      };

      abortSignal.addEventListener("abort", onAbort, { once: true });

      let sleepPromise: Promise<void>;
      try {
        sleepPromise = sleepFn(ms);
      } catch (error) {
        abortSignal.removeEventListener("abort", onAbort);
        reject(error);
        return;
      }

      sleepPromise.then(
        () => {
          abortSignal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          abortSignal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  };

  const computeDelay = (
    k: number,
    response: Response | undefined,
  ): number => {
    if (response !== undefined) {
      let retryAfter: string | null = null;

      try {
        const hdrs: unknown = response.headers;
        if (hdrs !== null && typeof hdrs === "object") {
          const maybeGet = (hdrs as { get?: unknown }).get;
          if (typeof maybeGet === "function") {
            const value = (hdrs as Headers).get("Retry-After");
            if (typeof value === "string") {
              retryAfter = value;
            }
          } else {
            for (
              const [key, value] of Object.entries(
                hdrs as Record<string, unknown>,
              )
            ) {
              if (key.toLowerCase() === "retry-after" && typeof value === "string") {
                retryAfter = value;
                break;
              }
            }
          }
        }
      } catch {
        retryAfter = null;
      }

      if (retryAfter !== null) {
        if (/^[0-9]+$/.test(retryAfter)) {
          const wait = Number(retryAfter) * 1000;
          return Math.min(wait, maxDelayMs);
        }

        const parsed = Date.parse(retryAfter);
        if (!Number.isNaN(parsed)) {
          const wait = Math.max(0, parsed - nowFn());
          return Math.min(wait, maxDelayMs);
        }
        // Otherwise fall through to backoff.
      }
    }

    const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
    return Math.floor(backoff * randomFn());
  };

  let attempts = 0;

  while (true) {
    throwIfAborted();
    attempts += 1;

    let response: Response;
    try {
      response = await deps.fetch(url, { method, headers, body, signal });
    } catch (error) {
      throwIfAborted();

      if (!hasRetry || !methodRetryable) {
        throw error;
      }

      if (attempts - 1 >= retries) {
        throw new RetryError(attempts, error);
      }

      const ms = computeDelay(attempts, undefined);
      await sleepWithAbort(ms);
      continue;
    }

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

      if (
        !hasRetry ||
        !methodRetryable ||
        !retryableStatuses.has(response.status)
      ) {
        throw httpError;
      }

      if (attempts - 1 >= retries) {
        throw new RetryError(attempts, httpError);
      }

      const ms = computeDelay(attempts, response);
      await sleepWithAbort(ms);
      continue;
    }

    if (response.status === 204) {
      return undefined;
    }

    let value: unknown;
    try {
      value = await response.json();
    } catch (error) {
      throwIfAborted();
      throw error;
    }

    return value;
  }
}
