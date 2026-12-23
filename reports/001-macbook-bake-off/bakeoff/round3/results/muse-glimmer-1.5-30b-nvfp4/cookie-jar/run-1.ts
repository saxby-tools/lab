export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  hostOnly: boolean;
  expiry: number | undefined;
  creationTime: number;
  seq: number;
}

const KNOWN_ATTRIBUTES = new Set([
  "domain",
  "path",
  "expires",
  "max-age",
  "secure",
  "httponly",
]);

function trimSpacesAndTabs(value: string): string {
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

function defaultPath(requestPath: string): string {
  const lastSlash = requestPath.lastIndexOf("/");
  if (lastSlash <= 0) {
    return "/";
  }
  return requestPath.slice(0, lastSlash);
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) {
    return true;
  }
  if (!requestPath.startsWith(cookiePath)) {
    return false;
  }
  if (cookiePath.endsWith("/")) {
    return true;
  }
  return requestPath[cookiePath.length] === "/";
}

function isExpired(expiry: number | undefined, now: number): boolean {
  return expiry !== undefined && now >= expiry;
}

export function createJar(): CookieJar {
  const cookies = new Map<string, StoredCookie>();
  let nextSeq = 0;

  function identityKey(name: string, domain: string, path: string): string {
    return JSON.stringify([name, domain, path]);
  }

  function setCookie(header: string, requestUrl: string, now: number): void {
    const request = new URL(requestUrl);
    const requestHost = request.hostname.toLowerCase();
    const requestPath = request.pathname;
    const requestSecure = request.protocol === "https:";

    const parts = header.split(";");
    const first = parts[0];
    const firstEq = first.indexOf("=");
    if (firstEq === -1) {
      return;
    }
    const name = trimSpacesAndTabs(first.slice(0, firstEq));
    const value = trimSpacesAndTabs(first.slice(firstEq + 1));
    if (name === "") {
      return;
    }

    const attributes = new Map<string, string>();
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (trimSpacesAndTabs(part) === "") {
        continue;
      }
      const eq = part.indexOf("=");
      let attrName: string;
      let attrValue: string;
      if (eq === -1) {
        attrName = trimSpacesAndTabs(part);
        attrValue = "";
      } else {
        attrName = trimSpacesAndTabs(part.slice(0, eq));
        attrValue = trimSpacesAndTabs(part.slice(eq + 1));
      }
      if (attrName === "") {
        continue;
      }
      const key = attrName.toLowerCase();
      if (!KNOWN_ATTRIBUTES.has(key)) {
        continue;
      }
      attributes.set(key, attrValue);
    }

    let domainAttr: string | undefined;
    let hasDomainAttr = false;
    const rawDomain = attributes.get("domain");
    if (rawDomain !== undefined && rawDomain !== "") {
      let domainValue = rawDomain.toLowerCase();
      if (domainValue.startsWith(".")) {
        domainValue = domainValue.slice(1);
      }
      domainAttr = domainValue;
      hasDomainAttr = true;
    }

    const hostOnly = !hasDomainAttr;
    const domain = hostOnly ? requestHost : domainAttr as string;

    if (!hostOnly) {
      if (!(requestHost === domain || requestHost.endsWith("." + domain))) {
        return;
      }
    }

    const secure = attributes.has("secure");

    if (secure && !requestSecure) {
      return;
    }

    if (name.startsWith("__Secure-") && !secure) {
      return;
    }

    if (name.startsWith("__Host-")) {
      if (!secure) {
        return;
      }
      if (hasDomainAttr) {
        return;
      }
      if (attributes.get("path") !== "/") {
        return;
      }
    }

    const rawPath = attributes.get("path");
    const path = rawPath !== undefined && rawPath.startsWith("/")
      ? rawPath
      : defaultPath(requestPath);

    let maxAgeExpiry: number | undefined;
    const rawMaxAge = attributes.get("max-age");
    if (rawMaxAge !== undefined && /^-?[0-9]+$/.test(rawMaxAge)) {
      maxAgeExpiry = now + Number(rawMaxAge) * 1000;
    }

    let expiresExpiry: number | undefined;
    const rawExpires = attributes.get("expires");
    if (rawExpires !== undefined) {
      const parsed = Date.parse(rawExpires);
      if (!Number.isNaN(parsed)) {
        expiresExpiry = parsed;
      }
    }

    const expiry = maxAgeExpiry !== undefined ? maxAgeExpiry : expiresExpiry;

    const key = identityKey(name, domain, path);
    const existing = cookies.get(key);

    if (isExpired(expiry, now)) {
      cookies.delete(key);
      return;
    }

    if (existing !== undefined && !isExpired(existing.expiry, now)) {
      cookies.set(key, {
        name,
        value,
        domain,
        path,
        secure,
        hostOnly,
        expiry,
        creationTime: existing.creationTime,
        seq: existing.seq,
      });
    } else {
      cookies.set(key, {
        name,
        value,
        domain,
        path,
        secure,
        hostOnly,
        expiry,
        creationTime: now,
        seq: nextSeq++,
      });
    }
  }

  function cookieHeader(url: string, now: number): string {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const requestPath = parsed.pathname;
    const secure = parsed.protocol === "https:";

    const matches: StoredCookie[] = [];
    for (const cookie of cookies.values()) {
      if (isExpired(cookie.expiry, now)) {
        continue;
      }
      if (cookie.hostOnly) {
        if (host !== cookie.domain) {
          continue;
        }
      } else if (!(host === cookie.domain || host.endsWith("." + cookie.domain))) {
        continue;
      }
      if (!pathMatches(cookie.path, requestPath)) {
        continue;
      }
      if (cookie.secure && !secure) {
        continue;
      }
      matches.push(cookie);
    }

    matches.sort((a, b) => {
      if (b.path.length !== a.path.length) {
        return b.path.length - a.path.length;
      }
      if (a.creationTime !== b.creationTime) {
        return a.creationTime - b.creationTime;
      }
      return a.seq - b.seq;
    });

    return matches.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }

  return { setCookie, cookieHeader };
}
