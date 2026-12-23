export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

type ParsedRange =
  | { kind: "range"; start: bigint; end: bigint }
  | { kind: "from"; start: bigint }
  | { kind: "suffix"; count: bigint };

function baseHeaders(file: FileInfo): Headers {
  const headers = new Headers();
  headers.set("ETag", file.etag);
  headers.set("Last-Modified", file.lastModified.toUTCString());
  headers.set("Accept-Ranges", "bytes");
  return headers;
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function ifNoneMatchMatches(value: string, etag: string): boolean {
  const opaqueEtag = stripWeak(etag);
  for (const part of value.split(",")) {
    const candidate = part.trim();
    if (candidate === "*") {
      return true;
    }
    if (candidate !== "" && stripWeak(candidate) === opaqueEtag) {
      return true;
    }
  }
  return false;
}

function parseRange(value: string | null): ParsedRange | null {
  if (value === null || !value.startsWith("bytes=")) {
    return null;
  }
  const spec = value.slice("bytes=".length);

  const rangeMatch = /^(\d+)-(\d+)$/.exec(spec);
  if (rangeMatch) {
    const start = BigInt(rangeMatch[1]);
    const end = BigInt(rangeMatch[2]);
    if (end < start) {
      return null;
    }
    return { kind: "range", start, end };
  }

  const fromMatch = /^(\d+)-$/.exec(spec);
  if (fromMatch) {
    return { kind: "from", start: BigInt(fromMatch[1]) };
  }

  const suffixMatch = /^-(\d+)$/.exec(spec);
  if (suffixMatch) {
    return { kind: "suffix", count: BigInt(suffixMatch[1]) };
  }

  return null;
}

function ifRangeMatches(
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

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  // 1. Method check.
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }
  const isHead = request.method === "HEAD";

  // 2. If-None-Match.
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return new Response(null, {
        status: 304,
        headers: baseHeaders(file),
      });
    }
    // A present but non-matching If-None-Match skips If-Modified-Since.
  } else {
    // 3. If-Modified-Since.
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifModifiedSince !== null) {
      const parsed = Date.parse(ifModifiedSince);
      if (!Number.isNaN(parsed) && fileSeconds <= Math.floor(parsed / 1000)) {
        return new Response(null, {
          status: 304,
          headers: baseHeaders(file),
        });
      }
    }
  }

  // 4. No usable Range header.
  const parsedRange = parseRange(request.headers.get("Range"));
  if (parsedRange === null) {
    const headers = baseHeaders(file);
    headers.set("Content-Type", file.contentType);
    headers.set("Content-Length", String(length));
    return new Response(isHead ? null : file.bytes.slice(), {
      status: 200,
      headers,
    });
  }

  // 5. If-Range.
  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
    const headers = baseHeaders(file);
    headers.set("Content-Type", file.contentType);
    headers.set("Content-Length", String(length));
    return new Response(isHead ? null : file.bytes.slice(), {
      status: 200,
      headers,
    });
  }

  // 6. Unsatisfiable range.
  const lengthBig = BigInt(length);
  let unsatisfiable = length === 0;

  if (!unsatisfiable) {
    if (
      (parsedRange.kind === "range" || parsedRange.kind === "from") &&
      parsedRange.start >= lengthBig
    ) {
      unsatisfiable = true;
    } else if (parsedRange.kind === "suffix" && parsedRange.count === 0n) {
      unsatisfiable = true;
    }
  }

  if (unsatisfiable) {
    const headers = baseHeaders(file);
    headers.set("Content-Range", `bytes */${length}`);
    return new Response(null, {
      status: 416,
      headers,
    });
  }

  // 7. Satisfiable range, clamped to the file.
  let start: number;
  let end: number;

  if (parsedRange.kind === "range") {
    start = Number(parsedRange.start);
    end = Number(parsedRange.end < lengthBig - 1n ? parsedRange.end : lengthBig - 1n);
  } else if (parsedRange.kind === "from") {
    start = Number(parsedRange.start);
    end = length - 1;
  } else {
    start = Number(
      parsedRange.count >= lengthBig ? 0n : lengthBig - parsedRange.count,
    );
    end = length - 1;
  }

  const headers = baseHeaders(file);
  headers.set("Content-Type", file.contentType);
  headers.set("Content-Length", String(end - start + 1));
  headers.set("Content-Range", `bytes ${start}-${end}/${length}`);
  return new Response(
    isHead ? null : file.bytes.slice(start, end + 1),
    { status: 206, headers },
  );
}
