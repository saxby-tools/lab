/**
 * A `fetch` wrapper that returns parsed JSON and can retry a failed request.
 *
 * The module imports nothing: everything it needs is either a global or a
 * dependency injected through {@link Deps}. A call without `init.retry` and
 * without `init.signal` behaves exactly like the original wrapper.
 */

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** How a failed request should be retried. */
export interface RetryOptions {
  /** Number of attempts after the first one. Default `2`. */
  retries?: number;
  /** Base delay of the exponential backoff, in milliseconds. Default `200`. */
  baseDelayMs?: number;
  /** Ceiling of a single delay, in milliseconds. Default `5000`. */
  maxDelayMs?: number;
  /** When `true`, methods that are not idempotent are retried as well. */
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
  /** Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Default: `Math.random`. */
  random?: () => number;
  /** Default: `Date.now`. */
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

/**
 * Thrown when a retryable request is given up on, i.e. when every attempt
 * allowed by {@link RetryOptions.retries} failed.
 */
export class RetryError extends Error {
  /** Number of `deps.fetch` calls that were made. */
  readonly attempts: number;
  /** The failure of the last attempt. */
  readonly lastError: unknown;

  constructor(attempts: number, lastError: unknown) {
    super(`Request failed after ${attempts} attempt${attempts === 1 ? "" : "s"}`);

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
  const signal = init.signal;

  // An already aborted signal short-circuits the call: no attempt at all.
  if (signal !== undefined && signal.aborted) {
    throw signal.reason;
  }

  const retry = init.retry === undefined
    ? undefined
    : resolveRetry(init.retry);

  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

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

  // Every attempt uses the very same URL, method, headers and body.
  const request: RequestInit = { method, headers, body };

  if (signal !== undefined) {
    request.signal = signal;
  }

  const attemptsAllowed = retry === undefined ? 1 : retry.retries + 1;
  const methodMayRetry = retry === undefined ||
    retry.retryNonIdempotent ||
    IDEMPOTENT_METHODS.has(method);

  let attempts = 0;
  let lastError: unknown;

  for (;;) {
    attempts += 1;

    const outcome = await runAttempt(url, request, deps);

    if (outcome.kind === "json") {
      return outcome.value;
    }

    if (outcome.kind === "empty") {
      return undefined;
    }

    const failure = outcome.failure;

    // A failure seen while the signal is already aborted is dropped in favour
    // of the abort reason, and nothing else is started.
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }

    if (retry === undefined || !failure.retryable || !methodMayRetry) {
      throw failure.error;
    }

    lastError = failure.error;

    if (attempts >= attemptsAllowed) {
      throw new RetryError(attempts, lastError);
    }

    // The upcoming retry is numbered like the attempt that just failed.
    const delayMs = nextDelay(attempts, retry, failure, random, now);

    await sleepOrAbort(delayMs, sleep, signal);

    // The signal may have been aborted while we were sleeping.
    if (signal !== undefined && signal.aborted) {
      throw signal.reason;
    }
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

const DEFAULT_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 200;
const DEFAULT_MAX_DELAY_MS = 5000;

/** Response statuses that are always worth another attempt. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

/** Methods that may be repeated without changing the outcome. */
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "PUT",
  "DELETE",
  "OPTIONS",
]);

/** `Retry-After` as a plain number of seconds. */
const SECONDS = /^[0-9]+$/;

/** {@link RetryOptions} with every default filled in and validated. */
interface RetrySettings {
  retries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  retryNonIdempotent: boolean;
}

/** Why a single attempt failed. */
interface Failure {
  /** A rejection of `deps.fetch`, or the {@link HttpError} for a status. */
  readonly error: unknown;
  /** Whether this kind of failure may be retried. */
  readonly retryable: boolean;
  /** Raw `Retry-After` header of the failed response, if there was one. */
  readonly retryAfter: string | undefined;
}

/** Result of one attempt, without the parts the caller has to decide on. */
type Attempt =
  | { readonly kind: "json"; readonly value: unknown }
  | { readonly kind: "empty" }
  | { readonly kind: "failed"; readonly failure: Failure };

const defaultSleep: (ms: number) => Promise<void> = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function resolveRetry(retry: RetryOptions): RetrySettings {
  const retries = retry.retries ?? DEFAULT_RETRIES;

  if (!isCount(retries)) {
    throw new RangeError(
      `retries must be an integer of 0 or more, got ${show(retries)}`,
    );
  }

  const baseDelayMs = retry.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;

  if (!isDelay(baseDelayMs)) {
    throw new RangeError(
      `baseDelayMs must be a finite number of 0 or more, got ${
        show(baseDelayMs)
      }`,
    );
  }

  const maxDelayMs = retry.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;

  if (!isDelay(maxDelayMs)) {
    throw new RangeError(
      `maxDelayMs must be a finite number of 0 or more, got ${
        show(maxDelayMs)
      }`,
    );
  }

  return {
    retries,
    baseDelayMs,
    maxDelayMs,
    retryNonIdempotent: retry.retryNonIdempotent ?? false,
  };
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isDelay(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function show(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/**
 * Performs a single attempt. Only the `deps.fetch` call itself is allowed to
 * fail here: a status becomes an {@link HttpError}, while a body that is not
 * JSON, or a body that cannot be read, is left to reject the caller.
 */
async function runAttempt(
  url: string,
  request: RequestInit,
  deps: Deps,
): Promise<Attempt> {
  let response: Response;

  try {
    response = await deps.fetch(url, request);
  } catch (error) {
    return {
      kind: "failed",
      failure: { error, retryable: true, retryAfter: undefined },
    };
  }

  if (response.ok) {
    if (response.status === 204) {
      return { kind: "empty" };
    }

    return { kind: "json", value: await response.json() };
  }

  return {
    kind: "failed",
    failure: {
      error: new HttpError(response.status, await response.text()),
      retryable: RETRYABLE_STATUSES.has(response.status),
      retryAfter: retryAfterHeader(response),
    },
  };
}

function retryAfterHeader(response: Response): string | undefined {
  const headers = response.headers as Headers | undefined;

  if (headers === undefined || typeof headers.get !== "function") {
    return undefined;
  }

  return headers.get("retry-after") ?? undefined;
}

/**
 * Delay before retry number `k` (the first retry is 1). A usable
 * `Retry-After` header replaces the backoff and is applied without jitter.
 */
function nextDelay(
  k: number,
  settings: RetrySettings,
  failure: Failure,
  random: () => number,
  now: () => number,
): number {
  const hinted = retryAfterDelay(failure.retryAfter, settings, now);

  if (hinted !== undefined) {
    return hinted;
  }

  const backoff = Math.min(
    settings.maxDelayMs,
    settings.baseDelayMs * 2 ** (k - 1),
  );

  return Math.floor(backoff * random());
}

/** `undefined` when the header is absent or cannot be understood. */
function retryAfterDelay(
  header: string | undefined,
  settings: RetrySettings,
  now: () => number,
): number | undefined {
  if (header === undefined) {
    return undefined;
  }

  let wait: number;

  if (SECONDS.test(header)) {
    wait = Number(header) * 1000;
  } else {
    const parsed = Date.parse(header);

    if (Number.isNaN(parsed)) {
      return undefined;
    }

    wait = Math.max(0, parsed - now());
  }

  return Math.min(wait, settings.maxDelayMs);
}

/**
 * Sleeps for `ms`, but rejects with the signal's reason as soon as the signal
 * is aborted, without waiting for `sleep` to settle.
 */
async function sleepOrAbort(
  ms: number,
  sleep: (ms: number) => Promise<void>,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal === undefined || typeof signal.addEventListener !== "function") {
    await sleep(ms);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const forget = (): void => {
      signal.removeEventListener("abort", onAbort);
    };

    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };

    signal.addEventListener("abort", onAbort, { once: true });

    let pending: Promise<unknown>;

    try {
      pending = Promise.resolve(sleep(ms));
    } catch (error) {
      forget();
      reject(error);
      return;
    }

    pending.then(
      () => {
        forget();
        resolve();
      },
      (error: unknown) => {
        forget();
        reject(error);
      },
    );
  });
}
