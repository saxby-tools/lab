export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const method = request.method;

  // Step 1: method must be GET or HEAD
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const isHead = method === "HEAD";

  function baseHeaders(): Headers {
    const h = new Headers();
    h.set("ETag", file.etag);
    h.set("Last-Modified", file.lastModified.toUTCString());
    h.set("Accept-Ranges", "bytes");
    return h;
  }

  // Step 2: If-None-Match
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (checkIfNoneMatch(ifNoneMatch, file.etag)) {
      return new Response(null, { status: 304, headers: baseHeaders() });
    }
    // Does not match → skip step 3, go to step 4
    return handleRange(request, file, length, isHead, baseHeaders());
  }

  // Step 3: If-Modified-Since
  const ifModSince = request.headers.get("If-Modified-Since");
  if (ifModSince !== null) {
    const parsed = Date.parse(ifModSince);
    if (!Number.isNaN(parsed)) {
      const fileSec = Math.floor(file.lastModified.getTime() / 1000);
      const sinceSec = Math.floor(parsed / 1000);
      if (fileSec <= sinceSec) {
        return new Response(null, { status: 304, headers: baseHeaders() });
      }
    }
    // NaN or still modified → fall through to step 4
  }

  // Steps 4-7
  return handleRange(request, file, length, isHead, baseHeaders());
}

// ─── If-None-Match ───────────────────────────────────────────────────────────

function checkIfNoneMatch(value: string, etag: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "*") return true;
  const parts = trimmed.split(",");
  for (const part of parts) {
    const tag = part.trim();
    if (tag.length === 0) continue;
    if (tag === "*") return true;
    if (weakEtagMatch(tag, etag)) return true;
  }
  return false;
}

function weakEtagMatch(a: string, b: string): boolean {
  const ac = a.startsWith("W/") ? a.slice(2) : a;
  const bc = b.startsWith("W/") ? b.slice(2) : b;
  return ac === bc;
}

// ─── Range handling (steps 4-7) ──────────────────────────────────────────────

interface ParsedRange {
  start: number;
  end: number;
  satisfiable: boolean;
}

function handleRange(
  request: Request,
  file: FileInfo,
  length: number,
  isHead: boolean,
  headers: Headers,
): Response {
  const rangeVal = request.headers.get("Range");

  // Step 4: no usable Range → 200
  if (rangeVal === null) {
    return fullResponse(file, length, isHead, headers);
  }

  const parsed = parseRange(rangeVal, length);
  if (parsed === null) {
    // Not usable → treated as absent → 200
    return fullResponse(file, length, isHead, headers);
  }

  // Step 5: If-Range
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !checkIfRange(ifRange, file)) {
    return fullResponse(file, length, isHead, headers);
  }

  // Step 6: unsatisfiable → 416
  if (!parsed.satisfiable) {
    const h = headers;
    h.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers: h });
  }

  // Step 7: 206
  return partialResponse(file, parsed.start, parsed.end, length, isHead, headers);
}

function parseRange(
  value: string,
  length: number,
): ParsedRange | null {
  if (!value.startsWith("bytes=")) return null;
  const spec = value.slice(6);

  // A-B form
  const mAB = spec.match(/^(\d+)-(\d+)$/);
  if (mAB) {
    const a = Number(mAB[1]);
    const b = Number(mAB[2]);
    if (b < a) return null; // not usable
    if (length === 0) return { start: 0, end: 0, satisfiable: false };
    if (a >= length) return { start: a, end: b, satisfiable: false };
    const end = b > length - 1 ? length - 1 : b;
    return { start: a, end, satisfiable: true };
  }

  // A- form
  const mA = spec.match(/^(\d+)-$/);
  if (mA) {
    const a = Number(mA[1]);
    if (length === 0) return { start: 0, end: 0, satisfiable: false };
    if (a >= length) return { start: a, end: length - 1, satisfiable: false };
    return { start: a, end: length - 1, satisfiable: true };
  }

  // -N form
  const mN = spec.match(/^-(\d+)$/);
  if (mN) {
    const n = Number(mN[1]);
    if (n === 0) return { start: 0, end: 0, satisfiable: false };
    if (length === 0) return { start: 0, end: 0, satisfiable: false };
    if (n >= length) {
      return { start: 0, end: length - 1, satisfiable: true };
    }
    const start = length - n;
    return { start, end: length - 1, satisfiable: true };
  }

  return null;
}

// ─── If-Range ────────────────────────────────────────────────────────────────

function checkIfRange(value: string, file: FileInfo): boolean {
  // Entity tag: starts with " or W/
  if (value.startsWith('"') || value.startsWith("W/")) {
    // Strong comparison: identical and neither weak
    if (value.startsWith("W/")) return false;
    if (file.etag.startsWith("W/")) return false;
    return value === file.etag;
  }
  // Otherwise: HTTP date
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  const fileSec = Math.floor(file.lastModified.getTime() / 1000);
  const sinceSec = Math.floor(parsed / 1000);
  return fileSec === sinceSec;
}

// ─── Response builders ───────────────────────────────────────────────────────

function fullResponse(
  file: FileInfo,
  length: number,
  isHead: boolean,
  headers: Headers,
): Response {
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(length));
  const body = isHead ? null : file.bytes;
  return new Response(body, { status: 200, headers });
}

function partialResponse(
  file: FileInfo,
  start: number,
  end: number,
  length: number,
  isHead: boolean,
  headers: Headers,
): Response {
  const rangeLen = end - start + 1;
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(rangeLen));
  headers.set("Content-Range", `bytes ${start}-${end}/${length}`);
  const body = isHead ? null : file.bytes.slice(start, end + 1);
  return new Response(body, { status: 206, headers });
}
