export interface FileInfo {
  bytes: ArrayBuffer;
  etag: string;
  lastModified: Date;
  contentType: string;
}

export function serve(request: Request, file: FileInfo): Response {
  const length = file.bytes.byteLength;
  const fileSeconds = Math.floor(file.lastModified.getTime() / 1000);

  // 1. Method check
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { "Allow": "GET, HEAD" },
    });
  }

  const headers = request.headers;

  // Helper for common headers
  const getCommonHeaders = () => {
    return {
      "ETag": file.etag,
      "Last-Modified": file.lastModified.toUTCString(),
      "Accept-Ranges": "bytes",
    };
  };

  // Weak comparison for ETags
  const stripWeak = (tag: string) => tag.startsWith("W/") ? tag.slice(2) : tag;

  // 2. If-None-Match
  const ifNoneMatch = headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    let match = false;
    if (ifNoneMatch === "*") {
      match = true;
    } else {
      const tags = ifNoneMatch.split(",").map(t => t.trim());
      const strippedFileEtag = stripWeak(file.etag);
      if (tags.some(t => stripWeak(t) === strippedFileEtag)) {
        match = true;
      }
    }

    if (match) {
      return new Response(null, { status: 304, headers: getCommonHeaders() });
    }
    // If it does not match, skip step 3 and go to step 4.
    // We jump directly to the Range logic.
  } else {
    // 3. If-Modified-Since (only if If-None-Match is absent)
    const ifModifiedSince = headers.get("If-Modified-Since");
    if (ifModifiedSince !== null) {
      const parsed = Date.parse(ifModifiedSince);
      if (!isNaN(parsed)) {
        const sinceSeconds = Math.floor(parsed / 1000);
        if (fileSeconds <= sinceSeconds) {
          return new Response(null, { status: 304, headers: getCommonHeaders() });
        }
      }
    }
  }

  // Range Parsing
  const rangeHeader = headers.get("Range");
  let usableRange: { start: number; end: number } | null = null;

  if (rangeHeader !== null && rangeHeader.startsWith("bytes=")) {
    const rangeVal = rangeHeader.slice(6);
    const dashIndex = rangeVal.indexOf("-");

    if (dashIndex !== -1) {
      const left = rangeVal.slice(0, dashIndex);
      const right = rangeVal.slice(dashIndex + 1);

      const isDigits = (s: string) => s.length > 0 && /^\d+$/.test(s);

      if (isDigits(left) && isDigits(right)) {
        // Form A-B
        const A = parseInt(left, 10);
        const B = parseInt(right, 10);
        if (B >= A) {
          usableRange = { start: A, end: B };
        }
      } else if (isDigits(left) && right === "") {
        // Form A-
        usableRange = { start: parseInt(left, 10), end: length - 1 };
      } else if (left === "" && isDigits(right)) {
        // Form -N
        const N = parseInt(right, 10);
        usableRange = { start: length - N, end: length - 1 };
      }
    }
  }

  // 4. No usable Range
  if (usableRange === null) {
    const body = request.method === "HEAD" ? null : file.bytes;
    return new Response(body, {
      status: 200,
      headers: {
        ...getCommonHeaders(),
        "Content-Type": file.contentType,
        "Content-Length": length.toString(),
      },
    });
  }

  // 5. If-Range
  const ifRange = headers.get("If-Range");
  let rangeMatches = true;
  if (ifRange !== null) {
    rangeMatches = false;
    if (ifRange.startsWith('"') || ifRange.startsWith("W/")) {
      // Strong comparison
      if (ifRange === file.etag && !ifRange.startsWith("W/") && !file.etag.startsWith("W/")) {
        rangeMatches = true;
      }
    } else {
      // Date comparison
      const parsed = Date.parse(ifRange);
      if (!isNaN(parsed) && Math.floor(parsed / 1000) === fileSeconds) {
        rangeMatches = true;
      }
    }
  }

  if (!rangeMatches) {
    const body = request.method === "HEAD" ? null : file.bytes;
    return new Response(body, {
      status: 200,
      headers: {
        ...getCommonHeaders(),
        "Content-Type": file.contentType,
        "Content-Length": length.toString(),
      },
    });
  }

  // 6. Range Satisfaction
  // Determine if original N was 0 or A was too high
  const rangeVal = rangeHeader!.slice(6);
  const isLastN = rangeVal.startsWith("-");
  const N = isLastN ? parseInt(rangeVal.slice(1), 10) : null;
  const A = !isLastN ? parseInt(rangeVal.split("-")[0], 10) : null;

  if (length === 0 || (A !== null && A >= length) || (N !== null && N === 0)) {
    return new Response(null, {
      status: 416,
      headers: {
        ...getCommonHeaders(),
        "Content-Range": `bytes */${length}`,
      },
    });
  }

  // 7. 206 Partial Content
  // Clamping
  const start = Math.max(0, usableRange.start);
  const end = Math.min(usableRange.end, length - 1);
  const contentLen = end - start + 1;

  const body = (request.method === "HEAD") 
    ? null 
    : new Uint8Array(file.bytes).slice(start, end + 1);

  return new Response(body, {
    status: 206,
    headers: {
      ...getCommonHeaders(),
      "Content-Type": file.contentType,
      "Content-Length": contentLen.toString(),
      "Content-Range": `bytes ${start}-${end}/${length}`,
    },
  });
}
