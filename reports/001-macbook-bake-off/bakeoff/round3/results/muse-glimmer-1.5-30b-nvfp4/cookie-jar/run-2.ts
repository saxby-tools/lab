export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  secure: boolean;
  expiry: number | undefined;
  creationTime: number;
  seq: number;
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
  return requestPath.length > cookiePath.length &&
    requestPath[cookiePath.length] === "/";
}

function isExpiredCookie(cookie: StoredCookie, now: number): boolean {
  return cookie.expiry !== undefined && now >= cookie.expiry;
}

const MAX_AGE_PATTERN = /^-?[0-9]+$/;

export function createJar(): CookieJar {
  const cookies = new Map<string, StoredCookie>();
  let nextSeq = 0;

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const parts = header.split(";");
      const firstPart: string = parts[0] as string;
      const pairEq = firstPart.indexOf("=");
      if (pairEq === -1) {
        return;
      }
      const name = trimSpaceTab(firstPart.slice(0, pairEq));
      const value = trimSpaceTab(firstPart.slice(pairEq + 1));
      if (name === "") {
        return;
      }

      // Last appearance of each known attribute wins.
      const attributes = new Map<string, string>();
      for (let i = 1; i < parts.length; i++) {
        const part: string = parts[i] as string;
        const attrEq = part.indexOf("=");
        let attrName: string;
        let attrValue: string;
        if (attrEq === -1) {
          attrName = trimSpaceTab(part);
          attrValue = "";
        } else {
          attrName = trimSpaceTab(part.slice(0, attrEq));
          attrValue = trimSpaceTab(part.slice(attrEq + 1));
        }
        if (attrName === "") {
          continue;
        }
        const lowerName = attrName.toLowerCase();
        if (
          lowerName !== "domain" &&
          lowerName !== "path" &&
          lowerName !== "expires" &&
          lowerName !== "max-age" &&
          lowerName !== "secure" &&
          lowerName !== "httponly"
        ) {
          continue;
        }
        attributes.set(lowerName, attrValue);
      }

      let hasDomain = false;
      let domainAttr = "";
      const rawDomain = attributes.get("domain");
      if (rawDomain !== undefined && rawDomain !== "") {
        hasDomain = true;
        domainAttr = rawDomain.toLowerCase();
        if (domainAttr.startsWith(".")) {
          domainAttr = domainAttr.slice(1);
        }
      }

      let hasPath = false;
      let pathAttr = "";
      const rawPath = attributes.get("path");
      if (rawPath !== undefined && rawPath.startsWith("/")) {
        hasPath = true;
        pathAttr = rawPath;
      }

      let expiresExpiry: number | undefined = undefined;
      const rawExpires = attributes.get("expires");
      if (rawExpires !== undefined) {
        const parsed = Date.parse(rawExpires);
        if (!Number.isNaN(parsed)) {
          expiresExpiry = parsed;
        }
      }

      let maxAgeExpiry: number | undefined = undefined;
      const rawMaxAge = attributes.get("max-age");
      if (rawMaxAge !== undefined && MAX_AGE_PATTERN.test(rawMaxAge)) {
        maxAgeExpiry = now + Number(rawMaxAge) * 1000;
      }

      const expiry: number | undefined = maxAgeExpiry !== undefined
        ? maxAgeExpiry
        : expiresExpiry;

      const secure = attributes.has("secure");

      const requestUrlObj = new URL(requestUrl);
      const requestHost = requestUrlObj.hostname.toLowerCase();
      const requestPath = requestUrlObj.pathname;
      const requestSecure = requestUrlObj.protocol === "https:";

      let domain: string;
      let hostOnly: boolean;
      if (hasDomain) {
        if (
          !(requestHost === domainAttr ||
            requestHost.endsWith("." + domainAttr))
        ) {
          return;
        }
        domain = domainAttr;
        hostOnly = false;
      } else {
        domain = requestHost;
        hostOnly = true;
      }

      const path = hasPath ? pathAttr : defaultPath(requestPath);

      if (secure && !requestSecure) {
        return;
      }
      if (name.startsWith("__Secure-") && !secure) {
        return;
      }
      if (name.startsWith("__Host-")) {
        if (!secure || hasDomain || !hasPath || pathAttr !== "/") {
          return;
        }
      }

      const key = JSON.stringify([name, domain, path]);
      const existing = cookies.get(key);

      if (expiry !== undefined && now >= expiry) {
        if (existing !== undefined) {
          cookies.delete(key);
        }
        return;
      }

      if (existing !== undefined && !isExpiredCookie(existing, now)) {
        cookies.set(key, {
          name,
          value,
          domain,
          hostOnly,
          path,
          secure,
          expiry,
          creationTime: existing.creationTime,
          seq: existing.seq,
        });
        return;
      }

      if (existing !== undefined) {
        cookies.delete(key);
      }
      cookies.set(key, {
        name,
        value,
        domain,
        hostOnly,
        path,
        secure,
        expiry,
        creationTime: now,
        seq: nextSeq++,
      });
    },

    cookieHeader(url: string, now: number): string {
      const urlObj = new URL(url);
      const host = urlObj.hostname.toLowerCase();
      const requestPath = urlObj.pathname;
      const isSecure = urlObj.protocol === "https:";

      const matched: StoredCookie[] = [];
      for (const cookie of cookies.values()) {
        if (isExpiredCookie(cookie, now)) {
          continue;
        }
        if (cookie.hostOnly) {
          if (host !== cookie.domain) {
            continue;
          }
        } else if (
          !(host === cookie.domain ||
            host.endsWith("." + cookie.domain))
        ) {
          continue;
        }
        if (!pathMatches(cookie.path, requestPath)) {
          continue;
        }
        if (cookie.secure && !isSecure) {
          continue;
        }
        matched.push(cookie);
      }

      matched.sort((a, b) => {
        if (b.path.length !== a.path.length) {
          return b.path.length - a.path.length;
        }
        if (a.creationTime !== b.creationTime) {
          return a.creationTime - b.creationTime;
        }
        return a.seq - b.seq;
      });

      return matched.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    },
  };
}
