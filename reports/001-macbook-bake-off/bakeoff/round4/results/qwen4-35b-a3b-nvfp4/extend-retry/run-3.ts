/**
 * JSON over HTTP with an opt-in retry loop.
 *
 * `fetchJson` is a thin wrapper around `deps.fetch`. Nothing is retried unless
 * `init.retry` is given: with no `retry` and no `signal` the module behaves
 * exactly as it always has — one attempt, `HttpError` for a non-2xx response,
 * and whatever `deps.fetch` rejected with propagated untouched.
 */

/** Options for the retry loop. Every field is optional. */
export interface RetryOptions {
  /** Additional attempts after the first one. Defaults to `2`. */
  retries?: number;
  /** Delay before the first retry, in milliseconds. Defaults to `200`. */
  baseDelayMs?: number;
  /** Upper bound for any single delay, in milliseconds. Defaults to `5000`. */
  maxDelayMs?: number;
  /**
   * Whether methods that are not idempotent (`POST`, `PATCH`, …) may be
   * retried. Defaults to `false`.
   */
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

/** Thrown when a retryable failure could not be saved by another attempt. */
export class RetryError extends Error {
  readonly attempts: number;
  readonly lastError: unknown;

  constructor(attempts: number, lastError: unknown) {
    super(
      `HTTP request failed after ${attempts} attempt${attempts === 1 ? "" : "s"}`,
    );

    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

/** Statuses that are worth another attempt. */
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/** Methods that are safe to repeat. */
const RETRYABLE_METHOD = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);
/** `Retry-After` as a number of seconds: nothing but ASCII digits. */
const RETRY_AFTER_SECONDS = /^[0-9]+$/;

const DEFAULT_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 200;
const DEFAULT_MAX_DELAY_MS = 5000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

interface ResolvedRetry {
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  retryNonIdempotent: boolean;
}

/** The outcome of a single attempt. */
type Attempt =
  | { kind: "value"; value: unknown }
  | { kind: "empty" }
  | {
    kind: "failed";
    error: unknown;
    retryable: boolean;
    retryAfter: string | undefined;
  };

function resolveRetry(options: RetryOptions): ResolvedRetry {
  const {
    retries = DEFAULT_RETRIES,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    retryNonIdempotent = false,
  } = options;

  if (!Number.isInteger(retries) || retries < 0) {
    throw new RangeError(
      `retries must be an integer of 0 or more, received ${String(retries)}`,
    );
  }

  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError(
      `baseDelayMs must be a finite number of 0 or more, received ${
        String(baseDelayMs)
      }`,
    );
  }

  if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new RangeError(
      `maxDelayMs must be a finite number of 0 or more, received ${
        String(maxDelayMs)
      }`,
    );
  }

  return { retries, baseDelayMs, maxDelayMs, retryNonIdempotent };
}

/**
 * A `Retry-After` value as milliseconds to wait, or `undefined` when the
 * header cannot be understood and the backoff rules apply instead.
 */
function parseRetryAfter(value: string, now: () => number): number | undefined {
  if (RETRY_AFTER_SECONDS.test(value)) {
    return Number(value) * 1000;
  }

  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) {
    return undefined;
  }

  return Math.max(0, parsed - now());
}

/**
 * The delay in front of retry `retryNumber` (the first retry is `1`). A valid
 * `Retry-After` header replaces the backoff, and is used without jitter, so
 * `random` is only ever called for a backoff delay.
 */
function retryDelay(
  retryNumber: number,
  retryAfter: string | undefined,
  retry: ResolvedRetry,
  random: () => number,
  now: () => number,
): number {
  if (retryAfter !== undefined) {
    const wait = parseRetryAfter(retryAfter, now);

    if (wait !== undefined) {
      return Math.min(wait, retry.maxDelayMs);
    }
  }

  const backoff = Math.min(
    retry.maxDelayMs,
    retry.baseDelayMs * 2 ** (retryNumber - 1),
  );

  return Math.floor(backoff * random());
}

/**
 * Waits `ms` milliseconds, giving up as soon as `signal` aborts: the returned
 * promise rejects with `signal.reason` without waiting for the promise from
 * `sleep` to settle.
 */
function sleepOrAbort(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined) {
    return sleep(ms);
  }

  if (signal.aborted) {
    return Promise.reject(signal.reason);
  }

  const pending = sleep(ms);

  return new Promise<void>((resolve, reject) => {
    let settled = false;

    const onAbort = () => {
      if (settled) {
        return;
      }

      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };

    const onSleep = (error: unknown, failed: boolean) => {
      if (settled) {
        return;
      }

      settled = true;
      signal.removeEventListener("abort", onAbort);

      if (failed) {
        reject(error);
      } else {
        resolve();
      }
    };

    signal.addEventListener("abort", onAbort, { once: true });

    pending.then(
      () => onSleep(undefined, false),
      (error: unknown) => onSleep(error, true),
    );
  });
}

/**
 * One call to `deps.fetch` and the translation of its result into an outcome.
 * Only `deps.fetch` itself can report a retryable failure; a response that
 * arrived and cannot be used (a status outside the retry set, a body that is
 * not JSON) is a plain failure.
 */
async function attempt(
  url: string,
  requestInit: RequestInit,
  fetchFn: Deps["fetch"],
): Promise<Attempt> {
  let response: Response;

  try {
    response = await fetchFn(url, requestInit);
  } catch (error) {
    return { kind: "failed", error, retryable: true, retryAfter: undefined };
  }

  if (!response.ok) {
    return {
      kind: "failed",
      error: new HttpError(response.status, await response.text()),
      retryable: RETRYABLE_STATUS.has(response.status),
      retryAfter: response.headers.get("retry-after") ?? undefined,
    };
  }

  if (response.status === 204) {
    return { kind: "empty" };
  }

  try {
    return { kind: "value", value: await response.json() };
  } catch (error) {
    return { kind: "failed", error, retryable: false, retryAfter: undefined };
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

  // Validated before any attempt is made.
  const retry = init.retry === undefined ? undefined : resolveRetry(init.retry);
  const signal = init.signal;

  const maxAttempts = retry === undefined ? 1 : retry.retries + 1;
  const methodMayRetry = RETRYABLE_METHOD.has(method) ||
    (retry?.retryNonIdempotent ?? false);

  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  let attempts = 0;

  for (;;) {
    // An aborted signal starts no attempt at all, and no further one.
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }

    attempts += 1;

    const requestInit: RequestInit = { method, headers, body };

    if (signal !== undefined) {
      requestInit.signal = signal;
    }

    const outcome = await attempt(url, requestInit, deps.fetch);

    if (outcome.kind === "value") {
      return outcome.value;
    }

    if (outcome.kind === "empty") {
      return undefined;
    }

    // The attempt failed: an aborted signal wins over that failure.
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }

    // Without `retry`, or with a failure or method that may not be retried,
    // the failure surfaces exactly as it would without the retry loop.
    if (retry === undefined || !outcome.retryable || !methodMayRetry) {
      throw outcome.error;
    }

    // Retries are used up (immediately when `retries` is 0).
    if (attempts >= maxAttempts) {
      throw new RetryError(attempts, outcome.error);
    }

    await sleepOrAbort(
      sleep,
      retryDelay(attempts, outcome.retryAfter, retry, random, now),
      signal,
    );
  }
}
