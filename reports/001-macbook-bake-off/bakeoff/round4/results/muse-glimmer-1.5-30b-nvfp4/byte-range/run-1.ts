export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

type ParsedRange =
  | { type: "range"; start: bigint; end: bigint }
  | { type: "open"; start: bigint }
  | { type: "suffix"; suffix: bigint };

function stripWeakPrefix(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function ifNoneMatchMatches(value: string, etag: string): boolean {
  const opaqueEtag = stripWeakPrefix(etag);
  for (const part of value.split(",")) {
    const candidate = part.trim();
    if (candidate === "*") {
      return true;
    }
    if (candidate !== "" && stripWeakPrefix(candidate) === opaqueEtag) {
      return true;
    }
  }
  return false;
}

function ifRangeMatches(
  value: string,
  etag: string,
  fileSeconds: number,
): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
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

function parseRange(value: string): ParsedRange | null {
  const bounded = /^bytes=(\d+)-(\d+)$/.exec(value);
  if (bounded !== null) {
    const startText = bounded[1];
    const endText = bounded[2];
    if (startText === undefined || endText === undefined) {
      return null;
    }
    const start = BigInt(startText);
    const end = BigInt(endText);
    if (end < start) {
      return null;
    }
    return { type: "range", start, end };
  }

  const open = /^bytes=(\d+)-$/.exec(value);
  if (open !== null) {
    const startText = open[1];
    if (startText === undefined) {
      return null;
    }
    return { type: "open", start: BigInt(startText) };
  }

  const suffix = /^bytes=-(\d+)$/.exec(value);
  if (suffix !== null) {
    const suffixText = suffix[1];
    if (suffixText === undefined) {
      return null;
    }
    return { type: "suffix", suffix: BigInt(suffixText) };
  }

  return null;
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const isHead = request.method === "HEAD";

  if (request.method !== "GET" && !isHead) {
    return new Response(null, {
      status: 405,
      headers: { Allow: "GET, HEAD" },
    });
  }

  const lastModified = file.lastModified.toUTCString();
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  const makeBaseHeaders = (): Headers => {
    const headers = new Headers();
    headers.set("ETag", file.etag);
    headers.set("Last-Modified", lastModified);
    headers.set("Accept-Ranges", "bytes");
    return headers;
  };

  const respond200 = (): Response => {
    const headers = makeBaseHeaders();
    headers.set("Content-Type", file.contentType);
    headers.set("Content-Length", String(length));
    return new Response(isHead ? null : file.bytes.slice(), {
      status: 200,
      headers,
    });
  };

  const respond304 = (): Response => {
    return new Response(null, {
      status: 304,
      headers: makeBaseHeaders(),
    });
  };

  const respond416 = (): Response => {
    const headers = makeBaseHeaders();
    headers.set("Content-Range", `bytes */${length}`);
    return new Response(null, { status: 416, headers });
  };

  const respond206 = (start: number, end: number): Response => {
    const headers = makeBaseHeaders();
    headers.set("Content-Type", file.contentType);
    headers.set("Content-Length", String(end - start + 1));
    headers.set("Content-Range", `bytes ${start}-${end}/${length}`);
    return new Response(isHead ? null : file.bytes.slice(start, end + 1), {
      status: 206,
      headers,
    });
  };

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return respond304();
    }
    // A present If-None-Match that does not match skips If-Modified-Since.
  } else {
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifModifiedSince !== null) {
      const parsed = Date.parse(ifModifiedSince);
      if (!Number.isNaN(parsed) && fileSeconds <= Math.floor(parsed / 1000)) {
        return respond304();
      }
    }
  }

  const rangeValue = request.headers.get("Range");
  const parsedRange = rangeValue === null ? null : parseRange(rangeValue);
  if (parsedRange === null) {
    return respond200();
  }

  const ifRangeValue = request.headers.get("If-Range");
  if (
    ifRangeValue !== null &&
    !ifRangeMatches(ifRangeValue, file.etag, fileSeconds)
  ) {
    return respond200();
  }

  if (length === 0) {
    return respond416();
  }

  let start: number;
  let end: number;

  if (parsedRange.type === "suffix") {
    if (parsedRange.suffix === 0n) {
      return respond416();
    }
    start = parsedRange.suffix >= BigInt(length)
      ? 0
      : length - Number(parsedRange.suffix);
    end = length - 1;
  } else {
    if (parsedRange.start >= BigInt(length)) {
      return respond416();
    }
    start = Number(parsedRange.start);
    if (parsedRange.type === "range") {
      end = parsedRange.end >= BigInt(length)
        ? length - 1
        : Number(parsedRange.end);
    } else {
      end = length - 1;
    }
  }

  return respond206(start, end);
}
