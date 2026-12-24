export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

export function serve(request: Request, file: FileInfo): Response {
  const method = request.method;
  const isHead = method === "HEAD";
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
  const lastModifiedStr = file.lastModified.toUTCString();

  // ── Step 1 ──────────────────────────────────────────────────────────
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  function commonHeaders(): Headers {
    const h = new Headers();
    h.set("ETag", file.etag);
    h.set("Last-Modified", lastModifiedStr);
    h.set("Accept-Ranges", "bytes");
    return h;
  }

  // ── Step 2: If-None-Match ───────────────────────────────────────────
  const inm = request.headers.get("If-None-Match");
  if (inm !== null) {
    if (inmMatches(inm, file.etag)) {
      return new Response(null, { status: 304, headers: commonHeaders() });
    }
    // Does not match → skip step 3, go to step 4
    return steps4to7(request, file, length, isHead, fileSeconds, lastModifiedStr);
  }

  // ── Step 3: If-Modified-Since ───────────────────────────────────────
  const ims = request.headers.get("If-Modified-Since");
  if (ims !== null) {
    const parsed = Date.parse(ims);
    if (!Number.isNaN(parsed)) {
      const sinceSec = Math.floor(parsed / 1000);
      if (fileSeconds <= sinceSec) {
        return new Response(null, { status: 304, headers: commonHeaders() });
      }
    }
    // Unreadable or file was modified → fall through to step 4
  }

  // ── Steps 4–7 ───────────────────────────────────────────────────────
  return steps4to7(request, file, length, isHead, fileSeconds, lastModifiedStr);
}

// ── helpers ────────────────────────────────────────────────────────────

function inmMatches(value: string, etag: string): boolean {
  const fileTag = etag.replace(/^W\//, "");
  return value.split(",").some((raw) => {
    const tag = raw.trim();
    if (tag === "*") return true;
    if (tag === "") return false;
    return tag.replace(/^W\//, "") === fileTag;
  });
}

function steps4to7(
  request: Request,
  file: FileInfo,
  length: number,
  isHead: boolean,
  fileSeconds: number,
  lastModifiedStr: string,
): Response {
  const rangeHeader = request.headers.get("Range");
  let range: { start: number; end: number } | null = null;
  let unsatisfiable = false;

  if (rangeHeader !== null) {
    const r = parseRange(rangeHeader, length);
    if (r !== null) {
      if (r.unsatisfiable) {
        unsatisfiable = true;
      } else {
        range = { start: r.start, end: r.end };
      }
    }
  }

  // Step 4: no usable Range → 200
  if (range === null && !unsatisfiable) {
    return make200(file, length, isHead, lastModifiedStr);
  }

  // Step 5: If-Range does not match → 200
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
    return make200(file, length, isHead, lastModifiedStr);
  }

  // Step 6: range cannot be satisfied → 416
  if (unsatisfiable) {
    const h = new Headers();
    h.set("ETag", file.etag);
    h.set("Last-Modified", lastModifiedStr);
    h.set("Accept-Ranges", "bytes");
    h.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers: h });
  }

  // Step 7: 206
  const start = range!.start;
  const end = range!.end;
  const bodyLen = end - start + 1;

  const h = new Headers();
  h.set("ETag", file.etag);
  h.set("Last-Modified", lastModifiedStr);
  h.set("Accept-Ranges", "bytes");
  h.set("Content-Type", file.contentType);
  h.set("Content-Length", String(bodyLen));
  h.set("Content-Range", `bytes ${start}-${end}/${length}`);

  const body: BodyInit | null = isHead
    ? null
    : new Uint8Array(file.bytes, start, bodyLen);

  return new Response(body, { status: 206, headers: h });
}

function parseRange(
  header: string,
  length: number,
): { start: number; end: number; unsatisfiable: boolean } | null {
  if (!header.startsWith("bytes=")) return null;
  const rest = header.slice(6);

  // A-B
  let m = rest.match(/^(\d+)-(\d+)$/);
  if (m !== null) {
    const A = parseInt(m[1], 10);
    const B = parseInt(m[2], 10);
    if (B < A) return null; // not usable
    if (length === 0 || A >= length) {
      return { start: A, end: B, unsatisfiable: true };
    }
    return { start: A, end: Math.min(B, length - 1), unsatisfiable: false };
  }

  // A-
  m = rest.match(/^(\d+)-$/);
  if (m !== null) {
    const A = parseInt(m[1], 10);
    if (length === 0 || A >= length) {
      return { start: A, end: length - 1, unsatisfiable: true };
    }
    return { start: A, end: length - 1, unsatisfiable: false };
  }

  // -N
  m = rest.match(/^-(\d+)$/);
  if (m !== null) {
    const N = parseInt(m[1], 10);
    if (N === 0 || length === 0) {
      return { start: 0, end: 0, unsatisfiable: true };
    }
    const start = N > length ? 0 : length - N;
    return { start, end: length - 1, unsatisfiable: false };
  }

  // Anything else (whitespace, extra units, comma lists, …) → not usable
  return null;
}

function ifRangeMatches(value: string, etag: string, fileSeconds: number): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
    // Entity-tag: strong comparison – neither side may be weak
    if (value.startsWith("W/") || etag.startsWith("W/")) return false;
    return value === etag;
  }
  // HTTP-date
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

function make200(
  file: FileInfo,
  length: number,
  isHead: boolean,
  lastModifiedStr: string,
): Response {
  const h = new Headers();
  h.set("ETag", file.etag);
  h.set("Last-Modified", lastModifiedStr);
  h.set("Accept-Ranges", "bytes");
  h.set("Content-Type", file.contentType);
  h.set("Content-Length", String(length));

  const body: BodyInit | null = isHead ? null : file.bytes;
  return new Response(body, { status: 200, headers: h });
}
