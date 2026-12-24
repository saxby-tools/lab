export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

type ParsedRange =
  | { kind: "closed"; a: bigint; b: bigint }
  | { kind: "open"; a: bigint }
  | { kind: "suffix"; n: bigint };

function baseHeaders(file: FileInfo): Record<string, string> {
  return {
    "ETag": file.etag,
    "Last-Modified": file.lastModified.toUTCString(),
    "Accept-Ranges": "bytes",
  };
}

function isAsciiDigits(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function parseRange(value: string): ParsedRange | null {
  if (!value.startsWith("bytes=")) return null;
  const rest = value.slice("bytes=".length);
  const dash = rest.indexOf("-");
  if (dash === -1) return null;
  if (rest.indexOf("-", dash + 1) !== -1) return null;

  const left = rest.slice(0, dash);
  const right = rest.slice(dash + 1);

  if (left === "") {
    if (!isAsciiDigits(right)) return null;
    return { kind: "suffix", n: BigInt(right) };
  }
  if (!isAsciiDigits(left)) return null;
  if (right === "") {
    return { kind: "open", a: BigInt(left) };
  }
  if (!isAsciiDigits(right)) return null;
  const a = BigInt(left);
  const b = BigInt(right);
  if (b < a) return null;
  return { kind: "closed", a, b };
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function ifNoneMatchMatches(value: string, etag: string): boolean {
  if (value.trim() === "*") return true;
  const strippedEtag = stripWeak(etag);
  for (const part of value.split(",")) {
    if (stripWeak(part.trim()) === strippedEtag) return true;
  }
  return false;
}

function ifRangeMatches(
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

function notModifiedResponse(file: FileInfo): Response {
  return new Response(null, {
    status: 304,
    headers: baseHeaders(file),
  });
}

function okResponse(isHead: boolean, file: FileInfo): Response {
  return new Response(isHead ? null : file.bytes, {
    status: 200,
    headers: {
      ...baseHeaders(file),
      "Content-Type": file.contentType,
      "Content-Length": String(file.bytes.byteLength),
    },
  });
}

function rangeNotSatisfiableResponse(file: FileInfo): Response {
  return new Response(null, {
    status: 416,
    headers: {
      ...baseHeaders(file),
      "Content-Range": `bytes */${file.bytes.byteLength}`,
    },
  });
}

function partialResponse(
  isHead: boolean,
  file: FileInfo,
  start: number,
  end: number,
): Response {
  const length = file.bytes.byteLength;
  return new Response(
    isHead ? null : file.bytes.slice(start, end + 1),
    {
      status: 206,
      headers: {
        ...baseHeaders(file),
        "Content-Type": file.contentType,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${length}`,
      },
    },
  );
}

export function serve(request: Request, file: FileInfo): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { "Allow": "GET, HEAD" },
    });
  }

  const isHead = request.method === "HEAD";
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return notModifiedResponse(file);
    }
    // Present but not matching: skip If-Modified-Since.
  } else {
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifModifiedSince !== null) {
      const parsed = Date.parse(ifModifiedSince);
      if (!Number.isNaN(parsed) && fileSeconds <= Math.floor(parsed / 1000)) {
        return notModifiedResponse(file);
      }
    }
  }

  const rangeHeader = request.headers.get("Range");
  const range = rangeHeader === null ? null : parseRange(rangeHeader);
  if (range === null) {
    return okResponse(isHead, file);
  }

  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
    return okResponse(isHead, file);
  }

  if (length === 0) {
    return rangeNotSatisfiableResponse(file);
  }
  if (
    (range.kind === "closed" || range.kind === "open") &&
    range.a >= BigInt(length)
  ) {
    return rangeNotSatisfiableResponse(file);
  }
  if (range.kind === "suffix" && range.n === 0n) {
    return rangeNotSatisfiableResponse(file);
  }

  let start: number;
  let end: number;

  if (range.kind === "closed") {
    start = Number(range.a);
    end = range.b > BigInt(length - 1) ? length - 1 : Number(range.b);
  } else if (range.kind === "open") {
    start = Number(range.a);
    end = length - 1;
  } else {
    if (range.n > BigInt(length)) {
      start = 0;
      end = length - 1;
    } else {
      start = length - Number(range.n);
      end = length - 1;
    }
  }

  return partialResponse(isHead, file, start, end);
}
