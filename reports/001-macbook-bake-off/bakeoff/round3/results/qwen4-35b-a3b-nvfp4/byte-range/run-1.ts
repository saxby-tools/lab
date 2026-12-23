/**
 * Answer one request for one static file: conditional requests plus single
 * byte ranges.
 *
 * This module deliberately does not import anything.
 */

export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

/**
 * A single, usable `Range` header value.
 *
 * The numeric parts are kept as digit strings so that absurdly large values
 * cannot be confused by anything but numeric comparison.
 */
type RangeSpec =
  | { readonly kind: "first"; readonly from: string; readonly to: string } // A-B
  | { readonly kind: "open"; readonly from: string } // A-
  | { readonly kind: "suffix"; readonly to: string }; // -N

/**
 * The whole header value must be exactly `bytes=` plus one of the three
 * supported forms. Anything else (another unit, whitespace, a comma separated
 * list, `A-B` with `B` below `A`) yields `null`, i.e. no usable range.
 */
const RANGE_HEADER = /^bytes=(\d*)-(\d*)$/;

function parseRange(value: string): RangeSpec | null {
  const match = RANGE_HEADER.exec(value);
  if (match === null) return null;
  const from = match[1];
  const to = match[2];
  if (from === "" && to === "") return null; // `bytes=-`
  if (from === "") return { kind: "suffix", to };
  if (to === "") return { kind: "open", from };
  if (Number(to) < Number(from)) return null; // B less than A
  return { kind: "first", from, to };
}

function isWeak(tag: string): boolean {
  return tag.startsWith("W/");
}

/** Drop a leading `W/`, if any. */
function stripWeakness(tag: string): string {
  return isWeak(tag) ? tag.slice(2) : tag;
}

function weaklyEqual(a: string, b: string): boolean {
  return stripWeakness(a) === stripWeakness(b);
}

function stronglyEqual(a: string, b: string): boolean {
  return a === b && !isWeak(a) && !isWeak(b);
}

/** `If-None-Match`: `*`, or a comma separated list compared weakly. */
function ifNoneMatchMatches(value: string, etag: string): boolean {
  const list = value.trim();
  if (list === "*") return true;
  if (list === "") return false;
  for (const candidate of list.split(",")) {
    const tag = candidate.trim();
    if (tag !== "" && weaklyEqual(tag, etag)) return true;
  }
  return false;
}

/** `If-Modified-Since`: unreadable dates behave as if the header were absent. */
function notModifiedSince(value: string, fileSeconds: number): boolean {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return fileSeconds <= Math.floor(parsed / 1000);
}

/** `If-Range`: an entity tag (strongly compared) or an HTTP date. */
function ifRangeMatches(value: string, etag: string, fileSeconds: number): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
    return stronglyEqual(value, etag);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

/**
 * Clamp a usable range against the file. Returns `null` when the range cannot
 * be satisfied.
 */
function resolveRange(range: RangeSpec, length: number): { start: number; end: number } | null {
  if (length === 0) return null;
  if (range.kind === "suffix") {
    const count = Number(range.to);
    if (count === 0) return null;
    const start = count > length ? 0 : length - count;
    return { start, end: length - 1 };
  }
  const start = Number(range.from);
  if (start >= length) return null;
  const end = range.kind === "open" ? length - 1 : Math.min(Number(range.to), length - 1);
  return { start, end };
}

function conditionalHeaders(file: FileInfo): Headers {
  const headers = new Headers();
  headers.set("ETag", file.etag);
  headers.set("Last-Modified", file.lastModified.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  return headers;
}

function notModified(file: FileInfo): Response {
  return new Response(null, { status: 304, headers: conditionalHeaders(file) });
}

function wholeFile(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const headers = conditionalHeaders(file);
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(length));
  // A HEAD response carries the headers a GET would get, but no body.
  const body = request.method === "HEAD" ? null : file.bytes;
  return new Response(body, { status: 200, headers });
}

function unsatisfiableRange(file: FileInfo): Response {
  const headers = conditionalHeaders(file);
  headers.set("Content-Range", `bytes */${file.bytes.byteLength}`);
  return new Response(null, { status: 416, headers });
}

function partialContent(
  request: Request,
  file: FileInfo,
  start: number,
  end: number,
): Response {
  const length = file.bytes.byteLength;
  const headers = conditionalHeaders(file);
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Content-Range", `bytes ${start}-${end}/${length}`);
  const body = request.method === "HEAD" ? null : file.bytes.slice(start, end + 1);
  return new Response(body, { status: 206, headers });
}

export function serve(request: Request, file: FileInfo): Response {
  // 1. Method check.
  if (request.method !== "GET" && request.method !== "HEAD") {
    const headers = new Headers();
    headers.set("Allow", "GET, HEAD");
    return new Response(null, { status: 405, headers });
  }

  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  // 2. and 3. Conditional requests.
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) return notModified(file);
    // A mismatched `If-None-Match` suppresses `If-Modified-Since`.
  } else {
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifModifiedSince !== null && notModifiedSince(ifModifiedSince, fileSeconds)) {
      return notModified(file);
    }
  }

  // 4. Ranges.
  const rangeValue = request.headers.get("Range");
  const range = rangeValue === null ? null : parseRange(rangeValue);
  if (range === null) return wholeFile(request, file);

  // 5. `If-Range` guards a usable range only.
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
    return wholeFile(request, file);
  }

  // 6. and 7.
  const resolved = resolveRange(range, file.bytes.byteLength);
  if (resolved === null) return unsatisfiableRange(file);
  return partialContent(request, file, resolved.start, resolved.end);
}
