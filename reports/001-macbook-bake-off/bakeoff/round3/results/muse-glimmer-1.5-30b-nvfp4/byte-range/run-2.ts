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

function isAllAsciiDigits(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function parseRange(value: string): ParsedRange | null {
  const prefix = "bytes=";
  if (!value.startsWith(prefix)) return null;
  const rest = value.slice(prefix.length);
  if (rest.length === 0) return null;

  if (rest.startsWith("-")) {
    const countText = rest.slice(1);
    if (!isAllAsciiDigits(countText)) return null;
    return { kind: "suffix", count: BigInt(countText) };
  }

  const hyphenIndex = rest.indexOf("-");
  if (hyphenIndex === -1) return null;
  if (rest.indexOf("-", hyphenIndex + 1) !== -1) return null;

  const startText = rest.slice(0, hyphenIndex);
  const endText = rest.slice(hyphenIndex + 1);
  if (!isAllAsciiDigits(startText)) return null;

  if (endText.length === 0) {
    return { kind: "from", start: BigInt(startText) };
  }
  if (!isAllAsciiDigits(endText)) return null;

  const start = BigInt(startText);
  const end = BigInt(endText);
  if (end < start) return null;
  return { kind: "range", start, end };
}

function resolveRange(
  range: ParsedRange,
  length: number,
): { start: number; end: number } | null {
  if (length === 0) return null;
  switch (range.kind) {
    case "range": {
      if (range.start >= BigInt(length)) return null;
      return {
        start: Number(range.start),
        end: range.end >= BigInt(length) ? length - 1 : Number(range.end),
      };
    }
    case "from": {
      if (range.start >= BigInt(length)) return null;
      return { start: Number(range.start), end: length - 1 };
    }
    case "suffix": {
      if (range.count === 0n) return null;
      if (range.count >= BigInt(length)) {
        return { start: 0, end: length - 1 };
      }
      return { start: length - Number(range.count), end: length - 1 };
    }
  }
  return null;
}

function stripWeak(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function ifNoneMatchMatches(value: string, etag: string): boolean {
  const target = stripWeak(etag);
  for (const part of value.split(",")) {
    const candidate = part.trim();
    if (candidate === "*") return true;
    if (candidate !== "" && stripWeak(candidate) === target) return true;
  }
  return false;
}

function ifRangeMatches(
  value: string,
  etag: string,
  fileSeconds: number,
): boolean {
  if (value.startsWith('"') || value.startsWith("W/")) {
    return value === etag &&
      !value.startsWith("W/") &&
      !etag.startsWith("W/");
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return Math.floor(parsed / 1000) === fileSeconds;
}

function baseHeaders(file: FileInfo): Record<string, string> {
  return {
    "ETag": file.etag,
    "Last-Modified": file.lastModified.toUTCString(),
    "Accept-Ranges": "bytes",
  };
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const isHead = request.method === "HEAD";

  if (request.method !== "GET" && !isHead) {
    return new Response(null, {
      status: 405,
      headers: { "Allow": "GET, HEAD" },
    });
  }

  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);
  const base = baseHeaders(file);

  const respond200 = (): Response => new Response(
    isHead ? null : file.bytes,
    {
      status: 200,
      headers: {
        ...base,
        "Content-Type": file.contentType,
        "Content-Length": String(length),
      },
    },
  );

  const respond304 = (): Response => new Response(null, {
    status: 304,
    headers: base,
  });

  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (ifNoneMatchMatches(ifNoneMatch, file.etag)) {
      return respond304();
    }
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
  const range = rangeValue === null ? null : parseRange(rangeValue);
  if (range === null) {
    return respond200();
  }

  const ifRange = request.headers.get("If-Range");
  if (ifRange !== null && !ifRangeMatches(ifRange, file.etag, fileSeconds)) {
    return respond200();
  }

  const resolved = resolveRange(range, length);
  if (resolved === null) {
    return new Response(null, {
      status: 416,
      headers: {
        ...base,
        "Content-Range": `bytes */${length}`,
      },
    });
  }

  const { start, end } = resolved;
  return new Response(
    isHead ? null : file.bytes.slice(start, end + 1),
    {
      status: 206,
      headers: {
        ...base,
        "Content-Type": file.contentType,
        "Content-Length": String(end - start + 1),
        "Content-Range": `bytes ${start}-${end}/${length}`,
      },
    },
  );
}
