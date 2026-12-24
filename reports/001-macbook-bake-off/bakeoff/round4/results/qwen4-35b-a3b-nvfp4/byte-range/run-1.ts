/**
 * Answers a single request for a single file: conditional requests
 * (If-None-Match / If-Modified-Since) and single byte ranges.
 */

export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

/** The only methods this handler answers. */
const ALLOWED_METHODS = "GET, HEAD";

/**
 * The only usable Range header: the lower-case text `bytes=` followed by
 * exactly one of `A-B`, `A-` or `-N`, where each part is one or more ASCII
 * digits. Anything else (another unit, stray whitespace or characters, a list
 * of ranges, `B` less than `A`) is not matched and is treated as absent.
 */
const RANGE_PATTERN = /^bytes=(?:([0-9]+)-([0-9]*)|-(\d+))$/;

type RangeSpec =
  | { readonly kind: "both"; readonly first: number; readonly last: number }
  | { readonly kind: "open"; readonly first: number }
  | { readonly kind: "suffix"; readonly count: number };

/** An inclusive, already clamped byte span. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** Drops a leading `W/`, leaving the opaque tag for a weak comparison. */
function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function isWeak(tag: string): boolean {
  return tag.startsWith("W/");
}

/** Weak comparison: strip `W/` from both sides, then compare exactly. */
function weakEqual(a: string, b: string): boolean {
  return stripWeak(a) === stripWeak(b);
}

/** Strong comparison: identical, and neither side may be weak. */
function strongEqual(a: string, b: string): boolean {
  return a === b && !isWeak(a) && !isWeak(b);
}

/**
 * Does an If-None-Match value match `etag`? The value is `*` or a comma
 * separated list of entity tags with optional whitespace around the commas.
 */
function ifNoneMatchMatches(value: string, etag: string): boolean {
  for (const part of value.split(",")) {
    const tag = part.trim();
    if (tag.length === 0) continue;
    if (tag === "*") return true;
    if (weakEqual(tag, etag)) return true;
  }
  return false;
}

/**
 * Does an If-Range value match the current representation? An entity tag is
 * compared strongly; anything else is an HTTP date and must have the same
 * whole seconds as `file.lastModified`.
 */
function ifRangeMatches(
  value: string,
  etag: string,
  fileSeconds: number,
): boolean {
  if (value.startsWith("\"") || value.startsWith("W/")) {
    return strongEqual(value, etag);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

/** Parses a usable Range value, or null when it is not usable. */
function parseRangeHeader(value: string): RangeSpec | null {
  const match = RANGE_PATTERN.exec(value);
  if (match === null) return null;
  if (match[3] !== undefined) {
    return { kind: "suffix", count: Number(match[3]) };
  }
  if (match[2] !== undefined && match[2] !== "") {
    return { kind: "both", first: Number(match[1]), last: Number(match[2]) };
  }
  return { kind: "open", first: Number(match[1]) };
}

/**
 * Resolves a usable range against the file, or returns null when the range
 * cannot be satisfied. A satisfiable range is clamped to the file.
 */
function resolveSpan(spec: RangeSpec, length: number): Span | null {
  if (length === 0) return null;

  switch (spec.kind) {
    case "both":
      if (spec.first >= length) return null;
      return { start: spec.first, end: Math.min(spec.last, length - 1) };
    case "open":
      if (spec.first >= length) return null;
      return { start: spec.first, end: length - 1 };
    case "suffix":
      if (spec.count === 0) return null;
      return { start: Math.max(0, length - spec.count), end: length - 1 };
  }
}

export function serve(request: Request, file: FileInfo): Response {
  const method = request.method;

  // 1. Only GET and HEAD are answered, and nothing else comes with them.
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { Allow: ALLOWED_METHODS },
    });
  }

  const headers = request.headers;
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  // Carried by every response except 405.
  const common: Record<string, string> = {
    ETag: file.etag,
    "Last-Modified": file.lastModified.toUTCString(),
    "Accept-Ranges": "bytes",
  };

  const full = (): Response =>
    new Response(method === "HEAD" ? null : new Uint8Array(file.bytes), {
      status: 200,
      headers: {
        ...common,
        "Content-Type": file.contentType,
        "Content-Length": String(length),
      },
    });

  // 2. If-None-Match, when present, settles the conditional request; a miss
  //    skips If-Modified-Since entirely.
  const ifNoneMatch = headers.get("if-none-match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return new Response(null, { status: 304, headers: { ...common } });
    }
  } else {
    // 3. If-Modified-Since, when present and readable.
    const ifModifiedSince = headers.get("if-modified-since");
    if (ifModifiedSince !== null) {
      const since = Date.parse(ifModifiedSince);
      if (
        !Number.isNaN(since) && fileSeconds <= Math.floor(since / 1000)
      ) {
        return new Response(null, { status: 304, headers: { ...common } });
      }
    }
  }

  // 4. A usable Range header, unless 5. throws it away.
  const rangeHeader = headers.get("range");
  let spec = rangeHeader === null ? null : parseRangeHeader(rangeHeader);

  if (spec !== null) {
    const ifRange = headers.get("if-range");
    if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
      spec = null;
    }
  }

  if (spec === null) return full();

  // 6. The range cannot be satisfied.
  const span = resolveSpan(spec, length);
  if (span === null) {
    return new Response(null, {
      status: 416,
      headers: { ...common, "Content-Range": `bytes */${length}` },
    });
  }

  // 7. Partial content.
  const count = span.end - span.start + 1;
  return new Response(
    method === "HEAD" ? null : new Uint8Array(file.bytes, span.start, count),
    {
      status: 206,
      headers: {
        ...common,
        "Content-Type": file.contentType,
        "Content-Length": String(count),
        "Content-Range": `bytes ${span.start}-${span.end}/${length}`,
      },
    },
  );
}
