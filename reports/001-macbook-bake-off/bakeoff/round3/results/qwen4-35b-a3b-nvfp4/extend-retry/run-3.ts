/**
 * Minimal JSON-over-HTTP helper with optional retries.
 *
 * A call without `retry` behaves exactly as the original wrapper did: a single
 * `deps.fetch` attempt, `HttpError` for non-2xx, `undefined` for 204 and the
 * parsed JSON otherwise.
 */

/** Options controlling how a failed attempt may be retried. */
export interface RetryOptions {
  /** Extra attempts after the first one. Defaults to 2. */
  retries?: number;
  /** Base of the exponential backoff, in milliseconds. Defaults to 200. */
  baseDelayMs?: number;
  /** Upper bound for any single delay, in milliseconds. Defaults to 5000. */
  maxDelayMs?: number;
  /** When true, methods that may change state are retried too. */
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
  /** Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Defaults to `Math.random`. */
  random?: () => number;
  /** Defaults to `Date.now`. */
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

/** Thrown when a retryable failure is not recovered within `retries`. */
export class RetryError extends Error {
  readonly attempts: number;
  readonly lastError: unknown;

  constructor(attempts: number, lastError: unknown) {
    super(
      lastError instanceof Error
        ? `Request failed after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}: ${lastError.message}`
        : `Request failed after ${attempts} ${attempts === 1 ? "attempt" : "attempts"}`,
    );

    this.name = "RetryError";
    this.attempts = attempts;
    this.lastError = lastError;
  }
}

const DEFAULT_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 200;
const DEFAULT_MAX_DELAY_MS = 5000;

/** Statuses that are worth trying again. */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

/** Methods that are safe to repeat. */
const IDEMPOTENT_METHODS = new Set([
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "OPTIONS",
]);

/** `Retry-After` written as a number of seconds. */
const ASCII_DIGITS = /^\d+$/;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

interface ResolvedRetry {
  readonly retries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly retryNonIdempotent: boolean;
}

function isDelay(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function show(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/**
 * Validates the given options (only when they are given) and fills in the
 * defaults. Throws `RangeError` for anything out of range.
 */
function resolveRetry(
  retry: RetryOptions | undefined,
): ResolvedRetry {
  const retries = retry?.retries === undefined
    ? DEFAULT_RETRIES
    : retry.retries;

  if (!Number.isInteger(retries) || (retries as number) < 0) {
    throw new RangeError(
      `retry.retries must be an integer >= 0, got ${show(retries)}`,
    );
  }

  const baseDelayMs = retry?.baseDelayMs === undefined
    ? DEFAULT_BASE_DELAY_MS
    : retry.baseDelayMs;

  if (!isDelay(baseDelayMs)) {
    throw new RangeError(
      `retry.baseDelayMs must be a finite number >= 0, got ${show(baseDelayMs)}`,
    );
  }

  const maxDelayMs = retry?.maxDelayMs === undefined
    ? DEFAULT_MAX_DELAY_MS
    : retry.maxDelayMs;

  if (!isDelay(maxDelayMs)) {
    throw new RangeError(
      `retry.maxDelayMs must be a finite number >= 0, got ${show(maxDelayMs)}`,
    );
  }

  return {
    retries,
    baseDelayMs,
    maxDelayMs,
    retryNonIdempotent: retry?.retryNonIdempotent ?? false,
  };
}

/** Reads a response header without assuming a full `Headers` implementation. */
function headerValue(
  response: Response,
  name: string,
): string | undefined {
  const headers: unknown = response.headers;

  if (headers !== null && typeof headers === "object") {
    const maybeGet = (headers as { get?: unknown }).get;

    if (typeof maybeGet === "function") {
      const value = (maybeGet as (name: string) => unknown)(name);
      return typeof value === "string" ? value : undefined;
    }

    const record = headers as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (key.toLowerCase() === name) {
        const value = record[key];
        return typeof value === "string" ? value : undefined;
      }
    }
  }

  return undefined;
}

/**
 * Translates a `Retry-After` header into a delay in milliseconds, or `undefined`
 * when the header is missing or unusable. `now` is only consulted for the
 * HTTP-date form.
 */
function retryAfterMs(
  value: string | undefined,
  now: () => number,
): number | undefined {
  if (value === undefined) return undefined;

  if (ASCII_DIGITS.test(value)) {
    return Number(value) * 1000;
  }

  const parsed = Date.parse(value);

  if (Number.isNaN(parsed)) return undefined;

  return Math.max(0, parsed - now());
}

type Attempt =
  | { readonly kind: "success"; readonly value: unknown }
  | {
    readonly kind: "failure";
    readonly error: unknown;
    readonly retryable: boolean;
    readonly retryAfterMs?: number;
  };

/** One `deps.fetch` round trip, classified into success or failure. */
async function attemptOnce(
  url: string,
  requestInit: RequestInit,
  deps: Deps,
  now: () => number,
): Promise<Attempt> {
  let response: Response;

  try {
    response = await deps.fetch(url, requestInit);
  } catch (error) {
    // A rejected fetch is a network error.
    return { kind: "failure", error, retryable: true };
  }

  if (response.ok) {
    if (response.status === 204) {
      return { kind: "success", value: undefined };
    }

    try {
      return { kind: "success", value: await response.json() };
    } catch (error) {
      // A body that is not JSON is a programming-level failure: never retried.
      return { kind: "failure", error, retryable: false };
    }
  }

  const retryable = RETRYABLE_STATUSES.has(response.status);
  const retryAfter = retryable
    ? retryAfterMs(headerValue(response, "retry-after"), now)
    : undefined;

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    return { kind: "failure", error, retryable, retryAfterMs: retryAfter };
  }

  return {
    kind: "failure",
    error: new HttpError(response.status, text),
    retryable,
    retryAfterMs: retryAfter,
  };
}

/**
 * `sleep(ms)`, racing the abort signal so that an abort rejects immediately
 * instead of waiting for `sleep` to settle. The listener is always removed.
 */
async function sleepOrAbort(
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (signal === undefined) {
    await sleep(ms);
    return;
  }

  if (signal.aborted) throw signal.reason;

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };

    signal.addEventListener("abort", onAbort, { once: true });

    const done = (finish: () => void) => {
      signal.removeEventListener("abort", onAbort);
      finish();
    };

    let pending: Promise<void>;
    try {
      pending = Promise.resolve(sleep(ms));
    } catch (error) {
      done(() => reject(error));
      return;
    }

    pending.then(
      () => done(resolve),
      (error: unknown) => done(() => reject(error)),
    );
  });
}

export async function fetchJson(
  url: string,
  init: JsonInit,
  deps: Deps,
): Promise<unknown> {
  const signal = init.signal;

  // Already aborted: no attempt at all.
  if (signal !== undefined && signal.aborted) {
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

  const retry = init.retry === undefined ? null : resolveRetry(init.retry);

  // Without `retry` there is a single attempt, whatever the failure.
  const extraRetries = retry === null ? 0 : retry.retries;
  const baseDelayMs = retry?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = retry?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const methodMayRetry =
    retry !== null &&
    (IDEMPOTENT_METHODS.has(method) || retry.retryNonIdempotent);

  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  let attempts = 0;

  for (;;) {
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }

    const requestInit: RequestInit = { method, headers, body };
    if (signal !== undefined) requestInit.signal = signal;

    const outcome = await attemptOnce(url, requestInit, deps, now);
    attempts += 1;

    if (outcome.kind === "success") {
      return outcome.value;
    }

    const { error } = outcome;

    // Aborted by the time the attempt failed: the reason wins.
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }

    if (!outcome.retryable || !methodMayRetry) {
      throw error;
    }

    if (attempts > extraRetries) {
      throw new RetryError(attempts, error);
    }

    // The first retry is k = 1, and it follows the first attempt.
    const k = attempts;
    const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (k - 1));
    const wait = outcome.retryAfterMs;
    const ms = wait !== undefined
      ? Math.min(wait, maxDelayMs)
      : Math.floor(backoff * random());

    await sleepOrAbort(ms, signal, sleep);
  }
}
