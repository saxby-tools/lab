export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  hostOnly: boolean;
  secure: boolean;
  expiry: number | undefined;
  creationTime: number;
  sequence: number;
}

function trimSpaceTab(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === " " || value[start] === "\t")) {
    start++;
  }
  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) {
    end--;
  }
  return value.slice(start, end);
}

function computeDefaultPath(requestPath: string): string {
  if (requestPath === "" || !requestPath.startsWith("/")) {
    return "/";
  }
  const lastSlash = requestPath.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "/";
  }
  return requestPath.slice(0, lastSlash);
}

function doesPathMatch(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) {
    return true;
  }
  if (!requestPath.startsWith(cookiePath)) {
    return false;
  }
  if (cookiePath.endsWith("/")) {
    return true;
  }
  return (
    requestPath.length > cookiePath.length &&
    requestPath.charAt(cookiePath.length) === "/"
  );
}

export function createJar(): CookieJar {
  const cookies = new Map<string, StoredCookie>();
  let nextSequence = 0;

  function setCookie(header: string, requestUrl: string, now: number): void {
    const request = new URL(requestUrl);
    const requestHost = request.hostname.toLowerCase();
    const requestPath = request.pathname;
    const requestSecure = request.protocol === "https:";

    const parts = header.split(";");
    const firstPart = parts[0] ?? "";
    const firstEquals = firstPart.indexOf("=");
    if (firstEquals === -1) {
      return;
    }
    const name = trimSpaceTab(firstPart.slice(0, firstEquals));
    if (name === "") {
      return;
    }
    const value = trimSpaceTab(firstPart.slice(firstEquals + 1));

    const lastAttributes = new Map<string, string>();
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (trimSpaceTab(part) === "") {
        continue;
      }
      const equals = part.indexOf("=");
      const attrName = trimSpaceTab(equals === -1 ? part : part.slice(0, equals));
      if (attrName === "") {
        continue;
      }
      const attrValue = trimSpaceTab(equals === -1 ? "" : part.slice(equals + 1));
      const lowerName = attrName.toLowerCase();
      if (
        lowerName === "domain" ||
        lowerName === "path" ||
        lowerName === "expires" ||
        lowerName === "max-age" ||
        lowerName === "secure" ||
        lowerName === "httponly"
      ) {
        lastAttributes.set(lowerName, attrValue);
      }
    }

    const domainRaw = lastAttributes.get("domain");
    let hasDomain = false;
    let domainValue: string | undefined;
    if (domainRaw !== undefined && domainRaw !== "") {
      let lowered = domainRaw.toLowerCase();
      if (lowered.startsWith(".")) {
        lowered = lowered.slice(1);
      }
      hasDomain = true;
      domainValue = lowered;
    }

    const pathRaw = lastAttributes.get("path");
    const pathValue =
      pathRaw !== undefined && pathRaw.startsWith("/") ? pathRaw : undefined;

    const secure = lastAttributes.has("secure");

    let expiry: number | undefined;
    const maxAgeRaw = lastAttributes.get("max-age");
    if (maxAgeRaw !== undefined && /^-?[0-9]+$/.test(maxAgeRaw)) {
      expiry = now + Number(maxAgeRaw) * 1000;
    } else {
      const expiresRaw = lastAttributes.get("expires");
      if (expiresRaw !== undefined) {
        const parsed = Date.parse(expiresRaw);
        if (!Number.isNaN(parsed)) {
          expiry = parsed;
        }
      }
    }

    if (secure && !requestSecure) {
      return;
    }
    if (name.startsWith("__Secure-") && !secure) {
      return;
    }
    if (
      name.startsWith("__Host-") &&
      !(secure && !hasDomain && pathRaw === "/")
    ) {
      return;
    }

    let domain: string;
    let hostOnly: boolean;
    if (!hasDomain) {
      domain = requestHost;
      hostOnly = true;
    } else {
      if (domainValue === undefined) {
        return;
      }
      domain = domainValue;
      if (requestHost !== domain && !requestHost.endsWith("." + domain)) {
        return;
      }
      hostOnly = false;
    }

    const path = pathValue !== undefined ? pathValue : computeDefaultPath(requestPath);

    const key = JSON.stringify([name, domain, path]);
    const existing = cookies.get(key);

    if (expiry !== undefined && now >= expiry) {
      cookies.delete(key);
      return;
    }

    if (
      existing !== undefined &&
      (existing.expiry === undefined || now < existing.expiry)
    ) {
      existing.value = value;
      existing.secure = secure;
      existing.expiry = expiry;
      existing.hostOnly = hostOnly;
      return;
    }

    cookies.set(key, {
      name,
      value,
      domain,
      path,
      hostOnly,
      secure,
      expiry,
      creationTime: now,
      sequence: nextSequence++,
    });
  }

  function cookieHeader(url: string, now: number): string {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const requestPath = parsed.pathname;
    const secureUrl = parsed.protocol === "https:";

    const matches: StoredCookie[] = [];
    for (const cookie of cookies.values()) {
      if (cookie.expiry !== undefined && now >= cookie.expiry) {
        continue;
      }
      if (cookie.hostOnly) {
        if (host !== cookie.domain) {
          continue;
        }
      } else if (host !== cookie.domain && !host.endsWith("." + cookie.domain)) {
        continue;
      }
      if (cookie.secure && !secureUrl) {
        continue;
      }
      if (!doesPathMatch(cookie.path, requestPath)) {
        continue;
      }
      matches.push(cookie);
    }

    matches.sort(
      (a, b) =>
        b.path.length - a.path.length ||
        a.creationTime - b.creationTime ||
        a.sequence - b.sequence,
    );

    return matches.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }

  return { setCookie, cookieHeader };
}
