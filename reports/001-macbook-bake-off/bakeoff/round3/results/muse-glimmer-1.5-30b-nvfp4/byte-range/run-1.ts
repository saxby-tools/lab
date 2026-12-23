export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

type ParsedRange =
  | { kind: "fromTo"; a: bigint; b: bigint }
  | { kind: "fromEnd"; a: bigint }
  | { kind: "suffix"; n: bigint };

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function matchesIfNoneMatch(value: string, etag: string): boolean {
  const target = stripWeak(etag);
  for (const raw of value.split(",")) {
    const part = raw.trim();
    if (part === "*") return true;
    if (part !== "" && stripWeak(part) === target) return true;
  }
  return false;
}

function parseRange(value: string): ParsedRange | null {
  const fromTo = /^bytes=(\d+)-(\d+)$/.exec(value);
  if (fromTo) {
    const aStr = fromTo[1];
    const bStr = fromTo[2];
    if (aStr === undefined || bStr === undefined) return null;
    const a = BigInt(aStr);
    const b = BigInt(bStr);
    if (b < a) return null;
    return { kind: "fromTo", a, b };
  }

  const fromEnd = /^bytes=(\d+)-$/.exec(value);
  if (fromEnd) {
    const aStr = fromEnd[1];
    if (aStr === undefined) return null;
    return { kind: "fromEnd", a: BigInt(aStr) };
  }

  const suffix = /^bytes=-(\d+)$/.exec(value);
  if (suffix) {
    const nStr = suffix[1];
    if (nStr === undefined) return null;
    return { kind: "suffix", n: BigInt(nStr) };
  }

  return null;
}

function matchesIfRange(
  value: string,
  etag: string,
  fileSeconds: number,
): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
    if (value.startsWith("W/") || etag.startsWith("W/")) return false;
    return value === etag;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

export function serve(request: Request, file: FileInfo): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const isHead = request.method === "HEAD";
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
  const lastModified = file.lastModified.toUTCString();

  const baseHeaders = (): Headers => {
    const headers = new Headers();
    headers.set("ETag", file.etag);
    headers.set("Last-Modified", lastModified);
    headers.set("Accept-Ranges", "bytes");
    return headers;
  };

  const respond200 = (): Response => {
    const headers = baseHeaders();
    headers.set("Content-Type", file.contentType);
    headers.set("Content-Length", String(length));
    return new Response(isHead ? null : file.bytes.slice(), {
      status: 200,
      headers,
    });
  };

  const respond304 = (): Response => {
    return new Response(null, { status: 304, headers: baseHeaders() });
  };

  const respond416 = (): Response => {
    const headers = baseHeaders();
    headers.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers });
  };

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (matchesIfNoneMatch(ifNoneMatch, file.etag)) {
      return respond304();
    }
    // If-None-Match present but not matching: skip If-Modified-Since.
  } else {
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifModifiedSince !== null) {
      const parsed = Date.parse(ifModifiedSince);
      if (!Number.isNaN(parsed)) {
        if (fileSeconds <= Math.floor(parsed / 1000)) {
          return respond304();
        }
      }
    }
  }

  const rangeHeader = request.headers.get("Range");
  const range = rangeHeader === null ? null : parseRange(rangeHeader);
  if (range === null) {
    return respond200();
  }

  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !matchesIfRange(ifRange, file.etag, fileSeconds)) {
    return respond200();
  }

  if (length === 0) {
    return respond416();
  }

  let start: number;
  let end: number;

  if (range.kind === "suffix") {
    if (range.n === 0n) return respond416();
    if (range.n >= BigInt(length)) {
      start = 0;
    } else {
      start = length - Number(range.n);
    }
    end = length - 1;
  } else {
    if (range.a >= BigInt(length)) return respond416();
    start = Number(range.a);
    if (range.kind === "fromTo") {
      end = range.b >= BigInt(length) ? length - 1 : Number(range.b);
    } else {
      end = length - 1;
    }
  }

  const headers = baseHeaders();
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Content-Range", `bytes ${start}-${end}/${length}`);
  return new Response(isHead ? null : file.bytes.slice(start, end + 1), {
    status: 206,
    headers,
  });
}
