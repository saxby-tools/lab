/**
 * Answers a single static request for a single file: conditional requests
 * (ETag / Last-Modified) and single byte ranges.
 *
 * This module has no imports and is safe to call repeatedly with the same
 * `FileInfo` (the underlying bytes are copied, never detached).
 */

export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

/* ------------------------------------------------------------------ *
 * Range parsing
 * ------------------------------------------------------------------ */

const ASCII_DIGITS = /^[0-9]+$/;

/** A syntactically usable `bytes=` range spec, before clamping. */
type RangeSpec =
  | { readonly kind: "first"; readonly start: number } // A-
  | { readonly kind: "suffix"; readonly count: number } // -N
  | { readonly kind: "closed"; readonly start: number; readonly end: number }; // A-B

/** A usable spec resolved against the real length, after clamping. */
type Resolved =
  | { readonly satisfiable: false }
  | { readonly satisfiable: true; readonly start: number; readonly end: number };

const RANGE_PREFIX = "bytes=";

/** Digits of any length collapse to a safe sentinel instead of Infinity/NaN. */
function parseDigits(digits: string): number {
  const trimmed = digits.replace(/^0+/, "");
  if (trimmed === "") return 0;
  if (trimmed.length > 15) return Number.MAX_SAFE_INTEGER;
  return Number(trimmed);
}

/**
 * Returns the usable range carried by a `Range` header value, or null when
 * the value is not usable (any other unit, stray whitespace or characters,
 * a list of ranges, or a closed range whose end precedes its start).
 */
function parseRange(value: string): RangeSpec | null {
  if (!value.startsWith(RANGE_PREFIX)) return null;

  const spec = value.slice(RANGE_PREFIX.length);
  const dash = spec.indexOf("-");
  if (dash < 0) return null;

  const head = spec.slice(0, dash);
  const tail = spec.slice(dash + 1);

  // Anything past the first dash (including another dash) makes it unusable.
  if (tail.indexOf("-") >= 0) return null;

  // Each side is either one or more ASCII digits, or empty.
  if (head !== "" && !ASCII_DIGITS.test(head)) return null;
  if (tail !== "" && !ASCII_DIGITS.test(tail)) return null;
  if (head === "" && tail === "") return null; // "-" alone

  if (head === "") return { kind: "suffix", count: parseDigits(tail) }; // -N
  if (tail === "") return { kind: "first", start: parseDigits(head) }; // A-

  const start = parseDigits(head);
  const end = parseDigits(tail);
  if (end < start) return null; // A-B with B < A

  return { kind: "closed", start, end };
}

function resolveRange(spec: RangeSpec, length: number): Resolved {
  if (length === 0) return { satisfiable: false };

  switch (spec.kind) {
    case "first":
      return spec.start >= length
        ? { satisfiable: false }
        : { satisfiable: true, start: spec.start, end: length - 1 };
    case "suffix":
      if (spec.count === 0) return { satisfiable: false };
      return {
        satisfiable: true,
        start: Math.max(0, length - spec.count),
        end: length - 1,
      };
    case "closed":
      if (spec.start >= length) return { satisfiable: false };
      return {
        satisfiable: true,
        start: spec.start,
        end: Math.min(spec.end, length - 1),
      };
  }
}

/* ------------------------------------------------------------------ *
 * Entity tags and dates
 * ------------------------------------------------------------------ */

function isWeak(tag: string): boolean {
  return tag.startsWith("W/");
}

/** The tag with a single leading `W/` removed. */
function withoutWeakness(tag: string): string {
  return isWeak(tag) ? tag.slice(2) : tag;
}

/**
 * `If-None-Match`: either `*` (always matching) or a comma separated list of
 * entity tags, compared by weak comparison.
 */
function ifNoneMatchMatches(value: string, etag: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "*") return true;

  const target = withoutWeakness(etag);
  for (const candidate of trimmed.split(",")) {
    const tag = candidate.trim();
    if (tag === "") continue;
    if (withoutWeakness(tag) === target) return true;
  }
  return false;
}

/**
 * `If-Range`: an entity tag compared by strong comparison, or an HTTP date
 * whose whole seconds equal the file's. Anything else never matches.
 */
function ifRangeMatches(value: string, etag: string, fileSeconds: number): boolean {
  const candidate = value.trim();

  if (candidate.startsWith("\"") || candidate.startsWith("W/")) {
    // A weak tag on either side never matches.
    if (isWeak(candidate) || isWeak(etag)) return false;
    return candidate === etag;
  }

  const parsed = Date.parse(candidate);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

/* ------------------------------------------------------------------ *
 * Responses
 * ------------------------------------------------------------------ */

function commonHeaders(file: FileInfo): Headers {
  const headers = new Headers();
  headers.set("ETag", file.etag);
  headers.set("Last-Modified", file.lastModified.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  return headers;
}

function notModified(headers: Headers): Response {
  return new Response(null, { status: 304, headers });
}

function unsatisfiable(headers: Headers, length: number): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Range", `bytes */${length}`);
  return new Response(null, { status: 416, headers: responseHeaders });
}

/** Step 4's 200: the whole file (or just its headers, for HEAD). */
function wholeFile(isHead: boolean, file: FileInfo, headers: Headers): Response {
  const length = file.bytes.byteLength;
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", file.contentType);
  responseHeaders.set("Content-Length", String(length));
  return new Response(isHead ? null : file.bytes.slice(0), {
    status: 200,
    headers: responseHeaders,
  });
}

/** Step 7's 206: exactly the clamped range (or just its headers, for HEAD). */
function partial(
  isHead: boolean,
  file: FileInfo,
  headers: Headers,
  start: number,
  end: number,
): Response {
  const length = file.bytes.byteLength;
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", file.contentType);
  responseHeaders.set("Content-Length", String(end - start + 1));
  responseHeaders.set("Content-Range", `bytes ${start}-${end}/${length}`);
  return new Response(isHead ? null : file.bytes.slice(start, end + 1), {
    status: 206,
    headers: responseHeaders,
  });
}

/* ------------------------------------------------------------------ *
 * serve
 * ------------------------------------------------------------------ */

export function serve(request: Request, file: FileInfo): Response {
  const method = request.method;

  // 1. Only GET and HEAD are allowed.
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const isHead = method === "HEAD";
  const headers = commonHeaders(file);
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  // 2. If-None-Match, when present, decides; a non-match skips step 3.
  const noneMatch = request.headers.get("If-None-Match");
  if (noneMatch !== null) {
    if (ifNoneMatchMatches(noneMatch, file.etag)) {
      return notModified(headers);
    }
    return wholeFile(isHead, file, headers);
  }

  // 3. If-Modified-Since, when present and readable.
  const modifiedSince = request.headers.get("If-Modified-Since");
  if (modifiedSince !== null) {
    const parsed = Date.parse(modifiedSince);
    if (!Number.isNaN(parsed)) {
      const sinceSeconds = Math.floor(parsed / 1000);
      if (fileSeconds <= sinceSeconds) return notModified(headers);
    }
  }

  // 4. No usable Range header: serve the whole file.
  const rangeValue = request.headers.get("Range");
  const spec = rangeValue === null ? null : parseRange(rangeValue);
  if (spec === null) return wholeFile(isHead, file, headers);

  // 5. If-Range, when present and not matching, ignores the Range header.
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
    return wholeFile(isHead, file, headers);
  }

  // 6. Unsatisfiable range.
  const resolved = resolveRange(spec, length);
  if (!resolved.satisfiable) return unsatisfiable(headers, length);

  // 7. Partial content.
  return partial(isHead, file, headers, resolved.start, resolved.end);
}
