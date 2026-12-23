export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
  const isHead = request.method === "HEAD";

  // Step 1: method check
  if (request.method !== "GET" && !isHead) {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  function commonHeaders(): Headers {
    const h = new Headers();
    h.set("ETag", file.etag);
    h.set("Last-Modified", file.lastModified.toUTCString());
    h.set("Accept-Ranges", "bytes");
    return h;
  }

  function fullResponse(): Response {
    const h = commonHeaders();
    h.set("Content-Type", file.contentType);
    h.set("Content-Length", String(length));
    if (isHead) {
      return new Response(null, { status: 200, headers: h });
    }
    return new Response(file.bytes, { status: 200, headers: h });
  }

  // Step 2: If-None-Match
  const inm = request.headers.get("If-None-Match");
  if (inm !== null) {
    if (ifNoneMatchMatches(inm, file.etag)) {
      return new Response(null, { status: 304, headers: commonHeaders() });
    }
    // Does not match → skip step 3, go to step 4
    return handleRange(request, file, length, fileSeconds, isHead, commonHeaders, fullResponse);
  }

  // Step 3: If-Modified-Since
  const ims = request.headers.get("If-Modified-Since");
  if (ims !== null) {
    const parsed = Date.parse(ims);
    if (!Number.isNaN(parsed)) {
      const sinceSeconds = Math.floor(parsed / 1000);
      if (fileSeconds <= sinceSeconds) {
        return new Response(null, { status: 304, headers: commonHeaders() });
      }
    }
  }

  // Steps 4–7
  return handleRange(request, file, length, fileSeconds, isHead, commonHeaders, fullResponse);
}

function ifNoneMatchMatches(header: string, etag: string): boolean {
  const trimmed = header.trim();
  if (trimmed === "*") return true;

  const weakEtag = etag.startsWith("W/") ? etag.slice(2) : etag;
  const tags = trimmed.split(",");

  for (const raw of tags) {
    const tag = raw.trim();
    if (tag === "") continue;
    const weak = tag.startsWith("W/") ? tag.slice(2) : tag;
    if (weak === weakEtag) return true;
  }
  return false;
}

function handleRange(
  request: Request,
  file: FileInfo,
  length: number,
  fileSeconds: number,
  isHead: boolean,
  commonHeaders: () => Headers,
  fullResponse: () => Response,
): Response {
  const rangeHeader = request.headers.get("Range");

  // Step 4: no usable Range → 200
  if (rangeHeader === null) return fullResponse();

  const spec = parseRange(rangeHeader);
  if (spec === null) return fullResponse();

  // Step 5: If-Range
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file, fileSeconds)) {
    return fullResponse();
  }

  // Step 6: not satisfiable → 416
  if (!isSatisfiable(spec, length)) {
    const h = commonHeaders();
    h.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers: h });
  }

  // Step 7: 206
  const { start, end } = computeRange(spec, length);
  const h = commonHeaders();
  h.set("Content-Type", file.contentType);
  h.set("Content-Length", String(end - start + 1));
  h.set("Content-Range", `bytes ${start}-${end}/${length}`);

  if (isHead) {
    return new Response(null, { status: 206, headers: h });
  }

  const slice = new Uint8Array(file.bytes).slice(start, end + 1);
  return new Response(slice, { status: 206, headers: h });
}

type RangeSpec =
  | { type: "ab"; a: number; b: number }
  | { type: "a_"; a: number }
  | { type: "_n"; n: number };

function parseRange(header: string): RangeSpec | null {
  if (!header.startsWith("bytes=")) return null;
  const s = header.slice(6);

  // A-B
  const mAB = s.match(/^(\d+)-(\d+)$/);
  if (mAB) {
    const a = Number(mAB[1]);
    const b = Number(mAB[2]);
    if (b < a) return null; // not usable
    return { type: "ab", a, b };
  }

  // A-
  const mA = s.match(/^(\d+)-$/);
  if (mA) {
    return { type: "a_", a: Number(mA[1]) };
  }

  // -N
  const mN = s.match(/^-(\d+)$/);
  if (mN) {
    return { type: "_n", n: Number(mN[1]) };
  }

  return null;
}

function isSatisfiable(spec: RangeSpec, length: number): boolean {
  if (length === 0) return false;
  if (spec.type === "ab" || spec.type === "a_") {
    if (spec.a >= length) return false;
  }
  if (spec.type === "_n" && spec.n === 0) return false;
  return true;
}

function computeRange(spec: RangeSpec, length: number): { start: number; end: number } {
  switch (spec.type) {
    case "ab":
      return { start: spec.a, end: Math.min(spec.b, length - 1) };
    case "a_":
      return { start: spec.a, end: length - 1 };
    case "_n":
      if (spec.n > length) return { start: 0, end: length - 1 };
      return { start: length - spec.n, end: length - 1 };
  }
}

function ifRangeMatches(header: string, file: FileInfo, fileSeconds: number): boolean {
  // Entity tag (starts with " or W/) → strong comparison
  if (header.startsWith('"') || header.startsWith("W/")) {
    // Weak tag on either side never matches
    if (header.startsWith("W/")) return false;
    if (file.etag.startsWith("W/")) return false;
    return header === file.etag;
  }

  // HTTP date
  const parsed = Date.parse(header);
  if (Number.isNaN(parsed)) return false;
  const sinceSeconds = Math.floor(parsed / 1000);
  return sinceSeconds === fileSeconds;
}
