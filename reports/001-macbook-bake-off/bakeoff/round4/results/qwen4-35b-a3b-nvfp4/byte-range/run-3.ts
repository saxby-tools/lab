/**
 * The answer a static file server gives to one request for one file:
 * conditional requests and single byte ranges.
 *
 * The rules implemented here are the ones this server defines for itself;
 * where they differ from the HTTP RFCs, these rules win.
 */

export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

/** The only methods a non-405 response may come from. */
const ALLOW = "GET, HEAD";

/** `bytes=A-B` and `bytes=A-` — and nothing else. */
const RANGE_FROM_START = /^bytes=([0-9]+)-([0-9]*)$/;

/** `bytes=-N` — and nothing else. */
const RANGE_LAST_BYTES = /^bytes=-([0-9]+)$/;

/**
 * A parsed `Range` value.  The numbers stay as digit text so that absurd
 * values (`bytes=99999999999999999999-`) compare correctly against the file
 * length instead of losing precision in a double.
 */
type ByteRange =
  | { kind: "from"; start: string; end: string | null }
  | { kind: "suffix"; count: string };

/** A resolved, inclusive byte interval. */
interface Interval {
  start: number;
  end: number;
}

export function serve(request: Request, file: FileInfo): Response {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: ALLOW } });
  }

  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
  const headOnly = method === "HEAD";

  // 2. `If-None-Match`.  When the header is present and does not match,
  //    step 3 is skipped entirely.
  const noneMatch = request.headers.get("If-None-Match");
  if (noneMatch === null) {
    // 3. `If-Modified-Since`, read with `Date.parse` and compared in whole
    //    seconds; an unreadable value behaves like an absent one.
    const since = request.headers.get("If-Modified-Since");
    if (since !== null) {
      const sinceMs = Date.parse(since);
      if (!Number.isNaN(sinceMs) && fileSeconds <= Math.floor(sinceMs / 1000)) {
        return notModified(file);
      }
    }
  } else if (etagListMatches(noneMatch, file.etag)) {
    return notModified(file);
  }

  // 4. Without a usable `Range` the whole file is the answer.
  const range = parseRange(request.headers.get("Range"));
  if (range !== null) {
    // 5. `If-Range` only matters for a usable range, and a value that does
    //    not match drops the range in favour of the full response.
    const ifRange = request.headers.get("If-Range");
    if (ifRange === null || ifRangeMatches(ifRange, file, fileSeconds)) {
      const interval = resolveRange(range, length);
      // 6. unsatisfiable / 7. partial.
      return interval === null
        ? unsatisfiable(file, length)
        : partial(file, length, interval, headOnly);
    }
  }

  return whole(file, length, headOnly);
}

/** `304` with the entity headers and nothing else. */
function notModified(file: FileInfo): Response {
  return new Response(null, { status: 304, headers: entityHeaders(file) });
}

/** `200`, the whole file (or just its headers for HEAD). */
function whole(file: FileInfo, length: number, headOnly: boolean): Response {
  const headers = entityHeaders(file);
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(length));
  // The response borrows the buffer: a `Response` never detaches a `BodyInit`,
  // so the caller keeps what it passed in.
  return new Response(headOnly ? null : file.bytes, {
    status: 200,
    headers,
  });
}

/** `206` for one byte interval (or just its headers for HEAD). */
function partial(
  file: FileInfo,
  length: number,
  { start, end }: Interval,
  headOnly: boolean,
): Response {
  const headers = entityHeaders(file);
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Content-Range", `bytes ${start}-${end}/${length}`);
  return new Response(headOnly ? null : file.bytes.slice(start, end + 1), {
    status: 206,
    headers,
  });
}

/** `416` for a usable but unsatisfiable range. */
function unsatisfiable(file: FileInfo, length: number): Response {
  const headers = entityHeaders(file);
  headers.set("Content-Range", `bytes */${length}`);
  return new Response(null, { status: 416, headers });
}

/** The headers every response except 405 carries. */
function entityHeaders(file: FileInfo): Headers {
  const headers = new Headers();
  headers.set("ETag", file.etag);
  headers.set("Last-Modified", file.lastModified.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  return headers;
}

/**
 * Parse a `Range` header, returning `null` for anything that is not usable:
 * another unit, any stray whitespace or extra character, a list of ranges and
 * `A-B` with B before A.
 */
function parseRange(value: string | null): ByteRange | null {
  if (value === null) return null;

  const suffix = RANGE_LAST_BYTES.exec(value);
  if (suffix !== null) return { kind: "suffix", count: suffix[1] };

  const from = RANGE_FROM_START.exec(value);
  if (from === null) return null;

  const start = from[1];
  const end = from[2];
  if (end !== "" && compareDigits(end, start) < 0) return null;
  return { kind: "from", start, end: end === "" ? null : end };
}

/**
 * Clamp a usable range to the file, or report that it cannot be satisfied.
 */
function resolveRange(range: ByteRange, length: number): Interval | null {
  if (length === 0) return null;
  const last = length - 1;

  if (range.kind === "suffix") {
    // `-N` with N = 0 is unsatisfiable; N past the end means the whole file.
    if (compareDigits(range.count, "0") <= 0) return null;
    const count = compareDigits(range.count, String(last)) >= 0
      ? length
      : Number(range.count);
    return { start: length - count, end: last };
  }

  // `A` at or past the end is unsatisfiable.
  if (compareDigits(range.start, String(length)) >= 0) return null;
  const start = Number(range.start);
  // `B` at or past the end is clamped, which is still a 206.
  const end = range.end === null || compareDigits(range.end, String(last)) > 0
    ? last
    : Number(range.end);
  return { start, end };
}

/**
 * `*`, or any tag of a comma separated list equal to the entity tag under weak
 * comparison.
 */
function etagListMatches(value: string, etag: string): boolean {
  const list = value.trim();
  if (list === "*") return true;
  const wanted = stripWeakness(etag);
  for (const candidate of list.split(",")) {
    if (stripWeakness(candidate.trim()) === wanted) return true;
  }
  return false;
}

/**
 * `If-Range` as an entity tag (strong comparison, never weak) or as an HTTP
 * date whose whole seconds equal the file's.
 */
function ifRangeMatches(value: string, file: FileInfo, fileSeconds: number): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
    return !isWeak(value) && !isWeak(file.etag) && value === file.etag;
  }
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && Math.floor(parsed / 1000) === fileSeconds;
}

function isWeak(tag: string): boolean {
  return tag.startsWith("W/");
}

function stripWeakness(tag: string): string {
  return isWeak(tag) ? tag.slice(2) : tag;
}

/**
 * Compare two non-negative integers written as digit strings, without going
 * through a double.
 */
function compareDigits(a: string, b: string): number {
  const left = a.replace(/^0+/, "") || "0";
  const right = b.replace(/^0+/, "") || "0";
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left < right) return -1;
  return left > right ? 1 : 0;
}
