/**
 * Static file serving for a single request against a single file.
 *
 * The checks run in a fixed order — method, `If-None-Match`,
 * `If-Modified-Since`, `Range`, `If-Range`, satisfiability — and the first
 * one that produces a response wins.
 */

export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

/** A `Range` value this server is willing to serve. */
type ByteRange =
  /** `bytes=A-B`, both ends counted */
  | { readonly kind: "closed"; readonly start: bigint; readonly end: bigint }
  /** `bytes=A-`, up to the end of the file */
  | { readonly kind: "open"; readonly start: bigint }
  /** `bytes=-N`, the last N bytes */
  | { readonly kind: "suffix"; readonly count: bigint };

/** An inclusive byte span inside the file. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/**
 * The whole value must be the lower-case `bytes=` followed by exactly one of
 * `A-B`, `A-`, `-N`. That rejects other units, whitespace anywhere in the
 * value, comma separated lists and `-N`/`A-B` shapes with missing digits.
 */
const RANGE_HEADER = /^bytes=(\d*)-(\d*)$/;

function isWeak(etag: string): boolean {
  return etag.startsWith("W/");
}

/** Weak comparison: drop a leading `W/` from both sides, then compare exactly. */
function withoutWeakness(etag: string): string {
  return isWeak(etag) ? etag.slice(2) : etag;
}

/** `*` always matches; otherwise any tag in the list weak-equals the file tag. */
function matchesNoneMatch(value: string, etag: string): boolean {
  const list = value.trim();
  if (list === "*") return true;
  const target = withoutWeakness(etag);
  return list
    .split(",")
    .map((tag) => tag.trim())
    .some((tag) => tag !== "" && withoutWeakness(tag) === target);
}

/** Entity tags compare strongly; dates compare on whole seconds. */
function matchesIfRange(value: string, etag: string, fileSeconds: number): boolean {
  if (value.startsWith("\"") || value.startsWith("W/")) {
    // A weak tag on either side never matches.
    return !isWeak(value) && !isWeak(etag) && value === etag;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

function parseRange(value: string): ByteRange | null {
  const match = RANGE_HEADER.exec(value);
  if (match === null) return null;
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (startText === "" && endText === "") return null; // `bytes=-`
  if (startText === "") return { kind: "suffix", count: BigInt(endText) };
  const start = BigInt(startText);
  if (endText === "") return { kind: "open", start };
  const end = BigInt(endText);
  if (end < start) return null; // `A-B` with B less than A
  return { kind: "closed", start, end };
}

/** Clamp a usable range to the file, or report that it cannot be satisfied. */
function resolveRange(range: ByteRange, length: number): Span | null {
  if (length === 0) return null;
  const end = BigInt(length - 1);

  if (range.kind === "suffix") {
    if (range.count === 0n) return null;
    const count = range.count > end ? end + 1n : range.count;
    return { start: Number(end + 1n - count), end: length - 1 };
  }

  if (range.start > end) return null; // A is `length` or more
  if (range.kind === "open") return { start: Number(range.start), end: length - 1 };
  return {
    start: Number(range.start),
    end: Number(range.end > end ? end : range.end),
  };
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const etag = file.etag;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
  const isHead = request.method === "HEAD";

  if (request.method !== "GET" && !isHead) {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  // Present on every response but the 405.
  const common: Record<string, string> = {
    ETag: etag,
    "Last-Modified": file.lastModified.toUTCString(),
    "Accept-Ranges": "bytes",
  };

  const notModified = (): Response =>
    new Response(null, { status: 304, headers: { ...common } });

  const wholeFile = (): Response =>
    new Response(isHead ? null : file.bytes, {
      status: 200,
      headers: {
        ...common,
        "Content-Type": file.contentType,
        "Content-Length": String(length),
      },
    });

  const unsatisfiable = (): Response =>
    new Response(null, {
      status: 416,
      headers: { ...common, "Content-Range": `bytes */${length}` },
    });

  const sendSpan = ({ start, end }: Span): Response => {
    const count = end - start + 1;
    const body = isHead
      ? null
      : new Uint8Array(file.bytes, start, count);
    return new Response(body, {
      status: 206,
      headers: {
        ...common,
        "Content-Type": file.contentType,
        "Content-Length": String(count),
        "Content-Range": `bytes ${start}-${end}/${length}`,
      },
    });
  };

  /** Steps 4 to 7: the `Range` part of the negotiation. */
  const withRange = (): Response => {
    const header = request.headers.get("Range");
    const range = header === null ? null : parseRange(header);
    if (range === null) return wholeFile(); // 4. no usable range

    const ifRange = request.headers.get("If-Range");
    if (ifRange !== null && !matchesIfRange(ifRange, etag, fileSeconds)) {
      return wholeFile(); // 5. ignored range
    }

    const span = resolveRange(range, length);
    if (span === null) return unsatisfiable(); // 6.

    return sendSpan(span); // 7.
  };

  const noneMatch = request.headers.get("If-None-Match");
  if (noneMatch !== null) {
    // A non-matching `If-None-Match` suppresses `If-Modified-Since`.
    return matchesNoneMatch(noneMatch, etag) ? notModified() : withRange();
  }

  const since = request.headers.get("If-Modified-Since");
  if (since !== null) {
    const parsed = Date.parse(since);
    if (!Number.isNaN(parsed) && fileSeconds <= Math.floor(parsed / 1000)) {
      return notModified();
    }
  }

  return withRange();
}
