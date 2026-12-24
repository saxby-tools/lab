export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

export function serve(request: Request, file: FileInfo): Response {
  const method = request.method;
  const length = file.bytes.byteLength;
  const etag = file.etag;
  const lastModifiedStr = file.lastModified.toUTCString();
  const isHead = method === "HEAD";
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  // Step 1: method not GET/HEAD
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }

  const common = (): Headers => {
    const h = new Headers();
    h.set("ETag", etag);
    h.set("Last-Modified", lastModifiedStr);
    h.set("Accept-Ranges", "bytes");
    return h;
  };

  // Step 2: If-None-Match
  const inm = request.headers.get("If-None-Match");
  if (inm !== null) {
    if (matchIfNoneMatch(inm, etag)) {
      return new Response(null, { status: 304, headers: common() });
    }
    // does not match → skip step 3, go to step 4
    return handleRange(request, file, length, etag, isHead, common, fileSeconds);
  }

  // Step 3: If-Modified-Since
  const ims = request.headers.get("If-Modified-Since");
  if (ims !== null) {
    const parsed = Date.parse(ims);
    if (!Number.isNaN(parsed)) {
      const sinceSeconds = Math.floor(parsed / 1000);
      if (fileSeconds <= sinceSeconds) {
        return new Response(null, { status: 304, headers: common() });
      }
    }
    // NaN or file modified → fall through to step 4
  }

  // Steps 4–7
  return handleRange(request, file, length, etag, isHead, common, fileSeconds);
}

// ─── range / conditional helpers ────────────────────────────────────

interface Range {
  a?: number;
  b?: number;
  n?: number;
}

function handleRange(
  request: Request,
  file: FileInfo,
  length: number,
  etag: string,
  isHead: boolean,
  common: () => Headers,
  fileSeconds: number,
): Response {
  const rangeHeader = request.headers.get("Range");

  // Step 4: no usable Range → 200
  if (rangeHeader === null || !isUsableRange(rangeHeader)) {
    return make200(file, length, isHead, common);
  }

  // Step 5: If-Range present and does not match → 200
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !matchIfRange(ifRange, etag, fileSeconds)) {
    return make200(file, length, isHead, common);
  }

  const range = parseRange(rangeHeader);

  // Step 6: unsatisfiable → 416
  if (isUnsatisfiable(range, length)) {
    const h = common();
    h.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers: h });
  }

  // Step 7: 206
  const { start, end } = clampRange(range, length);
  const bodyLen = end - start + 1;

  const h = common();
  h.set("Content-Type", file.contentType);
  h.set("Content-Length", String(bodyLen));
  h.set("Content-Range", `bytes ${start}-${end}/${length}`);

  const body: ArrayBuffer | null = isHead ? null : file.bytes.slice(start, end + 1);
  return new Response(body, { status: 206, headers: h });
}

function make200(
  file: FileInfo,
  length: number,
  isHead: boolean,
  common: () => Headers,
): Response {
  const h = common();
  h.set("Content-Type", file.contentType);
  h.set("Content-Length", String(length));
  const body: ArrayBuffer | null = isHead ? null : file.bytes;
  return new Response(body, { status: 200, headers: h });
}

// ─── If-None-Match ──────────────────────────────────────────────────

function matchIfNoneMatch(headerValue: string, etag: string): boolean {
  const val = headerValue.trim();
  if (val === "*") return true;

  const etagWeak = etag.startsWith("W/") ? etag.slice(2) : etag;
  const tags = val.split(",");
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i].trim();
    if (tag === "*") return true;
    const tagWeak = tag.startsWith("W/") ? tag.slice(2) : tag;
    if (tagWeak === etagWeak) return true;
  }
  return false;
}

// ─── If-Range ───────────────────────────────────────────────────────

function matchIfRange(value: string, etag: string, fileSeconds: number): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
    // entity tag – strong comparison
    if (value.startsWith("W/")) return false;
    if (etag.startsWith("W/")) return false;
    return value === etag;
  }
  // date
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

// ─── Range parsing ──────────────────────────────────────────────────

function isUsableRange(header: string): boolean {
  if (!header.startsWith("bytes=")) return false;
  const v = header.slice(6);

  const mAB = v.match(/^(\d+)-(\d+)$/);
  if (mAB) return parseInt(mAB[1], 10) <= parseInt(mAB[2], 10);

  if (/^\d+-$/.test(v)) return true;
  if (/^-\d+$/.test(v)) return true;

  return false;
}

function parseRange(header: string): Range {
  const v = header.slice(6);

  const mAB = v.match(/^(\d+)-(\d+)$/);
  if (mAB) return { a: parseInt(mAB[1], 10), b: parseInt(mAB[2], 10) };

  const mA = v.match(/^(\d+)-$/);
  if (mA) return { a: parseInt(mA[1], 10) };

  const mN = v.match(/^-(\d+)$/);
  if (mN) return { n: parseInt(mN[1], 10) };

  // unreachable when isUsableRange returned true
  return {};
}

function isUnsatisfiable(r: Range, length: number): boolean {
  if (length === 0) return true;
  if (r.a !== undefined && r.a >= length) return true;
  if (r.n !== undefined && r.n === 0) return true;
  return false;
}

function clampRange(r: Range, length: number): { start: number; end: number } {
  if (r.a !== undefined && r.b !== undefined) {
    return { start: r.a, end: Math.min(r.b, length - 1) };
  }
  if (r.a !== undefined) {
    return { start: r.a, end: length - 1 };
  }
  // -N
  const n = r.n!;
  if (n >= length) return { start: 0, end: length - 1 };
  return { start: length - n, end: length - 1 };
}
