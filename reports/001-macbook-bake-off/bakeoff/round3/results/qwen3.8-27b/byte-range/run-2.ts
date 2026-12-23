export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const method = request.method;
  const isHead = method === "HEAD";

  // Step 1: method not GET or HEAD
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  function commonHeaders(): Headers {
    const h = new Headers();
    h.set("ETag", file.etag);
    h.set("Last-Modified", file.lastModified.toUTCString());
    h.set("Accept-Ranges", "bytes");
    return h;
  }

  function make200(): Response {
    const h = commonHeaders();
    h.set("Content-Type", file.contentType);
    h.set("Content-Length", String(length));
    return new Response(isHead ? null : file.bytes, { status: 200, headers: h });
  }

  function make304(): Response {
    const h = commonHeaders();
    return new Response(null, { status: 304, headers: h });
  }

  function make416(): Response {
    const h = commonHeaders();
    h.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers: h });
  }

  function make206(start: number, end: number): Response {
    const h = commonHeaders();
    h.set("Content-Type", file.contentType);
    h.set("Content-Length", String(end - start + 1));
    h.set("Content-Range", `bytes ${start}-${end}/${length}`);
    const body = isHead ? null : file.bytes.slice(start, end + 1);
    return new Response(body, { status: 206, headers: h });
  }

  // Step 2: If-None-Match
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return make304();
    }
    // Does not match → skip step 3, go to step 4
    return handleRangeSteps(request, length, fileSeconds, make200, make416, make206, file);
  }

  // Step 3: If-Modified-Since
  const ifModifiedSince = request.headers.get("If-Modified-Since");
  if (ifModifiedSince !== null) {
    const parsed = Date.parse(ifModifiedSince);
    if (!Number.isNaN(parsed)) {
      const sinceSeconds = Math.floor(parsed / 1000);
      if (fileSeconds <= sinceSeconds) {
        return make304();
      }
    }
    // NaN → treat as absent, fall through to step 4
  }

  // Steps 4–7
  return handleRangeSteps(request, length, fileSeconds, make200, make416, make206, file);
}

function handleRangeSteps(
  request: Request,
  length: number,
  fileSeconds: number,
  make200: () => Response,
  make416: () => Response,
  make206: (start: number, end: number) => Response,
  file: FileInfo,
): Response {
  const rangeHeader = request.headers.get("Range");

  // Step 4: no usable Range → 200
  if (rangeHeader === null) {
    return make200();
  }

  const parsed = parseRange(rangeHeader, length);

  if (parsed === null) {
    // Not usable → treated as absent → 200
    return make200();
  }

  // Step 5: If-Range present and does not match → 200
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file, fileSeconds)) {
    return make200();
  }

  // Step 6: cannot be satisfied → 416
  if (parsed === "unsatisfiable") {
    return make416();
  }

  // Step 7: 206
  return make206(parsed.start, parsed.end);
}

// Returns a parsed range, "unsatisfiable", or null (not usable)
function parseRange(
  header: string,
  length: number,
): { start: number; end: number } | "unsatisfiable" | null {
  if (!header.startsWith("bytes=")) return null;
  const spec = header.slice(6);

  // Reject lists of ranges
  if (spec.includes(",")) return null;

  // A-B
  let m = spec.match(/^(\d+)-(\d+)$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    // B < A → not usable
    if (b < a) return null;
    if (length === 0) return "unsatisfiable";
    if (a >= length) return "unsatisfiable";
    return { start: a, end: Math.min(b, length - 1) };
  }

  // A-
  m = spec.match(/^(\d+)-$/);
  if (m) {
    const a = Number(m[1]);
    if (length === 0) return "unsatisfiable";
    if (a >= length) return "unsatisfiable";
    return { start: a, end: length - 1 };
  }

  // -N
  m = spec.match(/^-(\d+)$/);
  if (m) {
    const n = Number(m[1]);
    if (n === 0) return "unsatisfiable";
    if (length === 0) return "unsatisfiable";
    if (n >= length) return { start: 0, end: length - 1 };
    return { start: length - n, end: length - 1 };
  }

  return null;
}

function ifNoneMatchMatches(value: string, etag: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "*") return true;

  const tags = trimmed.split(",").map((t) => t.trim());
  for (const tag of tags) {
    if (tag.length === 0) continue;
    if (weakCompare(tag, etag)) return true;
  }
  return false;
}

function weakCompare(a: string, b: string): boolean {
  const ta = a.startsWith("W/") ? a.slice(2) : a;
  const tb = b.startsWith("W/") ? b.slice(2) : b;
  return ta === tb;
}

function ifRangeMatches(value: string, file: FileInfo, fileSeconds: number): boolean {
  // Entity tag: starts with " or W/
  if (value.startsWith('"') || value.startsWith("W/")) {
    // Strong comparison: neither may be weak, and must be identical
    if (value.startsWith("W/")) return false;
    if (file.etag.startsWith("W/")) return false;
    return value === file.etag;
  }
  // Otherwise treat as HTTP date
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}
