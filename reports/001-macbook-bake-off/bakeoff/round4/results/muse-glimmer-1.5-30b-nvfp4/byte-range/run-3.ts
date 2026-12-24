export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

interface ParsedRange {
  satisfiable: boolean;
  start: number;
  end: number;
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function matchesIfNoneMatch(value: string, etag: string): boolean {
  if (value.trim() === "*") {
    return true;
  }
  const opaque = stripWeakPrefix(etag);
  for (const part of value.split(",")) {
    if (stripWeakPrefix(part.trim()) === opaque) {
      return true;
    }
  }
  return false;
}

function matchesIfRange(
  value: string,
  etag: string,
  fileSeconds: number,
): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
    // Strong comparison: identical, and neither side may be weak.
    if (value.startsWith("W/") || etag.startsWith("W/")) {
      return false;
    }
    return value === etag;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return false;
  }
  return Math.floor(parsed / 1000) === fileSeconds;
}

function isAsciiDigits(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) {
      return false;
    }
  }
  return true;
}

function parseRange(value: string, length: number): ParsedRange | null {
  if (!value.startsWith("bytes=")) {
    return null;
  }

  const spec = value.slice("bytes=".length);
  const hyphen = spec.indexOf("-");
  if (hyphen === -1 || spec.indexOf("-", hyphen + 1) !== -1) {
    return null;
  }

  const first = spec.slice(0, hyphen);
  const second = spec.slice(hyphen + 1);
  if (first === "" && second === "") {
    return null;
  }
  if (!isAsciiDigits(first) || !isAsciiDigits(second)) {
    return null;
  }

  const lengthBig = BigInt(length);

  if (first !== "" && second !== "") {
    const a = BigInt(first);
    const b = BigInt(second);
    if (b < a) {
      return null;
    }
    if (length === 0 || a >= lengthBig) {
      return { satisfiable: false, start: 0, end: -1 };
    }
    return {
      satisfiable: true,
      start: Number(a),
      end: Number(b < lengthBig ? b : lengthBig - 1n),
    };
  }

  if (first !== "") {
    const a = BigInt(first);
    if (length === 0 || a >= lengthBig) {
      return { satisfiable: false, start: 0, end: -1 };
    }
    return { satisfiable: true, start: Number(a), end: length - 1 };
  }

  const n = BigInt(second);
  if (length === 0 || n === 0n) {
    return { satisfiable: false, start: 0, end: -1 };
  }
  if (n > lengthBig) {
    return { satisfiable: true, start: 0, end: length - 1 };
  }
  return { satisfiable: true, start: length - Number(n), end: length - 1 };
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const method = request.method;

  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const isHead = method === "HEAD";
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  const baseHeaders = (): Headers => {
    const headers = new Headers();
    headers.set("ETag", file.etag);
    headers.set("Last-Modified", file.lastModified.toUTCString());
    headers.set("Accept-Ranges", "bytes");
    return headers;
  };

  const respond304 = (): Response =>
    new Response(null, { status: 304, headers: baseHeaders() });

  const respond200 = (): Response => {
    const headers = baseHeaders();
    headers.set("Content-Type", file.contentType);
    headers.set("Content-Length", String(length));
    return new Response(isHead ? null : file.bytes, {
      status: 200,
      headers,
    });
  };

  // Step 2: If-None-Match.
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (matchesIfNoneMatch(ifNoneMatch, file.etag)) {
      return respond304();
    }
    // A present but non-matching If-None-Match skips If-Modified-Since.
  } else {
    // Step 3: If-Modified-Since.
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifModifiedSince !== null) {
      const parsed = Date.parse(ifModifiedSince);
      if (
        !Number.isNaN(parsed) &&
        fileSeconds <= Math.floor(parsed / 1000)
      ) {
        return respond304();
      }
    }
  }

  // Step 4: Usable Range.
  const rangeHeader = request.headers.get("Range");
  const range = rangeHeader === null ? null : parseRange(rangeHeader, length);
  if (range === null) {
    return respond200();
  }

  // Step 5: If-Range.
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !matchesIfRange(ifRange, file.etag, fileSeconds)) {
    return respond200();
  }

  // Step 6: Unsatisfiable range.
  if (!range.satisfiable) {
    const headers = baseHeaders();
    headers.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers });
  }

  // Step 7: Satisfiable range.
  const headers = baseHeaders();
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(range.end - range.start + 1));
  headers.set(
    "Content-Range",
    `bytes ${range.start}-${range.end}/${length}`,
  );
  return new Response(
    isHead ? null : file.bytes.slice(range.start, range.end + 1),
    { status: 206, headers },
  );
}
