/**
 * Answers a single request for a single file: conditional requests and
 * single byte ranges, with the precedence defined by the page.
 */

export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

/**
 * The only usable `Range` values: lower-case `bytes=` followed by exactly one
 * of `A-B`, `A-` or `-N` (A, B, N one or more ASCII digits). Anything else —
 * another unit, inner whitespace, a list of ranges, `B` below `A` — is
 * rejected here and treated as no `Range` header at all.
 */
const RANGE_FORM = /^bytes=(\d+-\d+|\d+-|-\d+)$/;

type SingleRange =
  | { readonly kind: "closed"; readonly first: number; readonly last: number }
  | { readonly kind: "open"; readonly first: number }
  | { readonly kind: "suffix"; readonly count: number };

/** A range that has been applied to a concrete length; `last` is inclusive. */
interface ResolvedRange {
  readonly first: number;
  readonly last: number;
}

function isWeak(tag: string): boolean {
  return tag.startsWith("W/");
}

function stripWeakness(tag: string): string {
  return isWeak(tag) ? tag.slice(2) : tag;
}

/**
 * `If-None-Match`: `*` always matches, otherwise any tag in the comma list
 * matches by weak comparison.
 */
function ifNoneMatchMatches(value: string, etag: string): boolean {
  const self = stripWeakness(etag);
  for (const candidate of value.split(",")) {
    const tag = candidate.trim();
    if (tag === "") continue;
    if (tag === "*") return true;
    if (stripWeakness(tag) === self) return true;
  }
  return false;
}

/** Whole seconds; HTTP dates are whole seconds, `lastModified` may not be. */
function secondsOf(millis: number): number {
  return Math.floor(millis / 1000);
}

/**
 * Parses the usable range forms. Returns `null` when the value is not usable.
 */
function parseSingleRange(value: string | null): SingleRange | null {
  if (value === null) return null;
  const match = RANGE_FORM.exec(value);
  if (match === null) return null;
  const form = match[1];

  if (form.startsWith("-")) {
    // `-N`: the last N bytes.
    return { kind: "suffix", count: Number(form.slice(1)) };
  }

  const dash = form.indexOf("-");
  if (dash === form.length - 1) {
    // `A-`: A through the end of the file.
    return { kind: "open", first: Number(form.slice(0, dash)) };
  }

  // `A-B`
  const parts = form.split("-");
  const first = Number(parts[0]);
  const last = Number(parts[1]);
  if (last < first) return null; // not usable at all
  return { kind: "closed", first, last };
}

/**
 * Applies a usable range to a length. Returns `null` when the range cannot be
 * satisfied; a satisfiable range is clamped to the file.
 */
function resolveRange(range: SingleRange, length: number): ResolvedRange | null {
  if (length === 0) return null;
  switch (range.kind) {
    case "closed":
      if (range.first >= length) return null;
      return { first: range.first, last: Math.min(range.last, length - 1) };
    case "open":
      if (range.first >= length) return null;
      return { first: range.first, last: length - 1 };
    case "suffix":
      if (range.count === 0) return null;
      return { first: length - Math.min(range.count, length), last: length - 1 };
  }
}

/**
 * `If-Range`: an entity tag compared strongly (weak on either side never
 * matches), or an HTTP date whose whole seconds equal the file's.
 */
function ifRangeMatches(value: string, etag: string, fileSeconds: number): boolean {
  if (value.startsWith("\"") || value.startsWith("W/")) {
    return !isWeak(value) && !isWeak(etag) && value === etag;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && secondsOf(parsed) === fileSeconds;
}

function conditionalHeaders(file: FileInfo): Record<string, string> {
  return {
    ETag: file.etag,
    "Last-Modified": file.lastModified.toUTCString(),
    "Accept-Ranges": "bytes",
  };
}

function notModified(file: FileInfo): Response {
  return new Response(null, { status: 304, headers: conditionalHeaders(file) });
}

function fullFile(file: FileInfo, length: number, sendsBody: boolean): Response {
  const headers = conditionalHeaders(file);
  headers["Content-Type"] = file.contentType;
  headers["Content-Length"] = String(length);
  return new Response(sendsBody ? file.bytes : null, { status: 200, headers });
}

function partialFile(
  file: FileInfo,
  length: number,
  range: ResolvedRange,
  sendsBody: boolean,
): Response {
  const headers = conditionalHeaders(file);
  headers["Content-Type"] = file.contentType;
  headers["Content-Length"] = String(range.last - range.first + 1);
  headers["Content-Range"] = `bytes ${range.first}-${range.last}/${length}`;
  const body = sendsBody ? file.bytes.slice(range.first, range.last + 1) : null;
  return new Response(body, { status: 206, headers });
}

function unsatisfiable(file: FileInfo, length: number): Response {
  const headers = conditionalHeaders(file);
  headers["Content-Range"] = `bytes */${length}`;
  return new Response(null, { status: 416, headers });
}

export function serve(request: Request, file: FileInfo): Response {
  // 1. Only GET and HEAD are allowed; nothing else on this response.
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const length = file.bytes.byteLength;
  const fileSeconds = secondsOf(file.lastModified.getTime());
  // A HEAD gets a GET's status and headers, but never a body.
  const sendsBody = method === "GET";

  // 2. If-None-Match; a non-matching one skips If-Modified-Since entirely.
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return notModified(file);
    }
  } else {
    // 3. If-Modified-Since, when present and readable.
    const ifModifiedSince = request.headers.get("if-modified-since");
    if (ifModifiedSince !== null) {
      const since = Date.parse(ifModifiedSince);
      if (!Number.isNaN(since) && fileSeconds <= secondsOf(since)) {
        return notModified(file);
      }
    }
  }

  // 4. No usable Range: the whole file.
  const range = parseSingleRange(request.headers.get("range"));
  if (range === null) {
    return fullFile(file, length, sendsBody);
  }

  // 5. If-Range that does not match: the whole file, even for a range that
  //    could not have been satisfied.
  const ifRange = request.headers.get("if-range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
    return fullFile(file, length, sendsBody);
  }

  // 6. A usable range that cannot be satisfied.
  const resolved = resolveRange(range, length);
  if (resolved === null) {
    return unsatisfiable(file, length);
  }

  // 7. The requested part of the file.
  return partialFile(file, length, resolved, sendsBody);
}
