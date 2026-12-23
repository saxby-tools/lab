export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

export function serve(request: Request, file: FileInfo): Response {
  const method = request.method;
  const length = file.bytes.byteLength;
  const isHead = method === "HEAD";

  // Step 1: method not GET/HEAD → 405
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: new Headers([["Allow", "GET, HEAD"]]),
    });
  }

  const baseHeaders = (): Headers => {
    const h = new Headers();
    h.set("ETag", file.etag);
    h.set("Last-Modified", file.lastModified.toUTCString());
    h.set("Accept-Ranges", "bytes");
    return h;
  };

  const respond200 = (): Response => {
    const h = baseHeaders();
    h.set("Content-Type", file.contentType);
    h.set("Content-Length", String(length));
    return new Response(isHead ? null : file.bytes, { status: 200, headers: h });
  };

  const respond304 = (): Response => {
    const h = baseHeaders();
    return new Response(null, { status: 304, headers: h });
  };

  // Step 2: If-None-Match
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return respond304();
    }
    // no match → skip step 3, go to step 4
    return doRangeSteps(request, file, length, isHead, baseHeaders, respond200);
  }

  // Step 3: If-Modified-Since
  const ifModSince = request.headers.get("If-Modified-Since");
  if (ifModSince !== null) {
    const parsed = Date.parse(ifModSince);
    if (!Number.isNaN(parsed)) {
      const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
      const sinceSeconds = Math.floor(parsed / 1000);
      if (fileSeconds <= sinceSeconds) {
        return respond304();
      }
    }
    // NaN → treat as absent, fall through
  }

  // Steps 4-7
  return doRangeSteps(request, file, length, isHead, baseHeaders, respond200);
}

function doRangeSteps(
  request: Request,
  file: FileInfo,
  length: number,
  isHead: boolean,
  baseHeaders: () => Headers,
  respond200: () => Response,
): Response {
  const rangeHeader = request.headers.get("Range");
  const rangeInfo = rangeHeader !== null ? parseRange(rangeHeader) : null;

  // Step 4: no usable Range → 200
  if (rangeInfo === null) {
    return respond200();
  }

  // Step 5: If-Range present and does not match → 200
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file)) {
    return respond200();
  }

  // Step 6: range cannot be satisfied → 416
  const satisfied = checkSatisfiable(rangeInfo, length);
  if (satisfied === null) {
    const h = baseHeaders();
    h.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers: h });
  }

  // Step 7: 206
  const { start, end } = satisfied;
  const contentLength = end - start + 1;
  const h = baseHeaders();
  h.set("Content-Type", file.contentType);
  h.set("Content-Length", String(contentLength));
  h.set("Content-Range", `bytes ${start}-${end}/${length}`);
  const body = isHead ? null : file.bytes.slice(start, end + 1);
  return new Response(body, { status: 206, headers: h });
}

// ── If-None-Match ────────────────────────────────────────────────────────────

function ifNoneMatchMatches(value: string, etag: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "*") return true;
  const tags = trimmed.split(",");
  for (const raw of tags) {
    const tag = raw.trim();
    if (tag.length === 0) continue;
    if (weakEtagEqual(tag, etag)) return true;
  }
  return false;
}

function weakEtagEqual(a: string, b: string): boolean {
  const an = a.startsWith("W/") ? a.slice(2) : a;
  const bn = b.startsWith("W/") ? b.slice(2) : b;
  return an === bn;
}

// ── If-Range ─────────────────────────────────────────────────────────────────

function ifRangeMatches(value: string, file: FileInfo): boolean {
  // Entity tag path: value starts with " or W/
  if (value.startsWith('"') || value.startsWith("W/")) {
    // Strong comparison: identical AND neither weak
    if (value.startsWith("W/")) return false;
    if (file.etag.startsWith("W/")) return false;
    return value === file.etag;
  }
  // Date path
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
  const sinceSeconds = Math.floor(parsed / 1000);
  return fileSeconds === sinceSeconds;
}

// ── Range parsing ────────────────────────────────────────────────────────────

interface ParsedRange {
  type: "AB" | "A" | "N";
  a: number;
  b: number; // for AB
  n: number; // for N
}

function parseRange(header: string): ParsedRange | null {
  if (!header.startsWith("bytes=")) return null;
  const spec = header.slice(6);

  // A-B (both ends, zero-based inclusive)
  const mAB = spec.match(/^[0-9]+-[0-9]+$/);
  if (mAB) {
    const dashIdx = spec.indexOf("-");
    const a = parseInt(spec.slice(0, dashIdx), 10);
    const b = parseInt(spec.slice(dashIdx + 1), 10);
    if (b < a) return null;
    return { type: "AB", a, b, n: 0 };
  }

  // A- (from A to end)
  const mA = spec.match(/^[0-9]+-$/);
  if (mA) {
    const a = parseInt(spec.slice(0, spec.length - 1), 10);
    return { type: "A", a, b: 0, n: 0 };
  }

  // -N (last N bytes)
  const mN = spec.match(/^-[0-9]+$/);
  if (mN) {
    const n = parseInt(spec.slice(1), 10);
    return { type: "N", a: 0, b: 0, n };
  }

  return null;
}

function checkSatisfiable(
  info: ParsedRange,
  length: number,
): { start: number; end: number } | null {
  if (length === 0) return null;

  switch (info.type) {
    case "AB": {
      if (info.a >= length) return null;
      return { start: info.a, end: Math.min(info.b, length - 1) };
    }
    case "A": {
      if (info.a >= length) return null;
      return { start: info.a, end: length - 1 };
    }
    case "N": {
      if (info.n === 0) return null;
      if (info.n > length) {
        return { start: 0, end: length - 1 };
      }
      return { start: length - info.n, end: length - 1 };
    }
  }
}
