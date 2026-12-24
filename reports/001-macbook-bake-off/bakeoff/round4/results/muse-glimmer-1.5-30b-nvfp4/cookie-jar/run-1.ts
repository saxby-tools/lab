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
  seq: number;
}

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

function defaultPath(pathname: string): string {
  if (pathname === "" || !pathname.startsWith("/")) {
    return "/";
  }
  const firstSlash = pathname.indexOf("/");
  const lastSlash = pathname.lastIndexOf("/");
  if (firstSlash === lastSlash) {
    return "/";
  }
  return pathname.slice(0, lastSlash);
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

export function createJar(): CookieJar {
  const cookies = new Map<string, StoredCookie>();
  let nextSeq = 0;

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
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

      // Collect attributes; last appearance wins.
      const attrs = new Map<string, string>();
      for (let i = 1; i < parts.length; i++) {
        const part = parts[i];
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
        if (
          key === "domain" ||
          key === "path" ||
          key === "expires" ||
          key === "max-age" ||
          key === "secure" ||
          key === "httponly"
        ) {
          attrs.set(key, attrValue);
        }
      }

      const secure = attrs.has("secure");

      let hasDomainAttr = false;
      let domainAttrValue = "";
      const rawDomain = attrs.get("domain");
      if (rawDomain !== undefined && rawDomain !== "") {
        let d = rawDomain.toLowerCase();
        if (d.startsWith(".")) {
          d = d.slice(1);
        }
        if (d !== "") {
          hasDomainAttr = true;
          domainAttrValue = d;
        }
      }

      let hasPathAttr = false;
      let pathAttrValue = "";
      const rawPath = attrs.get("path");
      if (rawPath !== undefined && rawPath.startsWith("/")) {
        hasPathAttr = true;
        pathAttrValue = rawPath;
      }

      if (name.startsWith("__Secure-") && !secure) {
        return;
      }
      if (name.startsWith("__Host-")) {
        if (!secure || hasDomainAttr || !(hasPathAttr && pathAttrValue === "/")) {
          return;
        }
      }

      const req = new URL(requestUrl);
      const requestHost = req.hostname.toLowerCase();
      const requestPath = req.pathname;
      const isRequestSecure = req.protocol === "https:";

      if (secure && !isRequestSecure) {
        return;
      }

      let domain: string;
      let hostOnly: boolean;
      if (!hasDomainAttr) {
        hostOnly = true;
        domain = requestHost;
      } else {
        hostOnly = false;
        domain = domainAttrValue;
        if (!(requestHost === domain || requestHost.endsWith("." + domain))) {
          return;
        }
      }

      const path = hasPathAttr ? pathAttrValue : defaultPath(requestPath);

      let expiry: number | undefined;
      const rawMaxAge = attrs.get("max-age");
      if (rawMaxAge !== undefined && /^-?[0-9]+$/.test(rawMaxAge)) {
        expiry = now + Number(rawMaxAge) * 1000;
      } else {
        const rawExpires = attrs.get("expires");
        if (rawExpires !== undefined) {
          const parsed = Date.parse(rawExpires);
          if (!Number.isNaN(parsed)) {
            expiry = parsed;
          }
        }
      }

      const identityKey = JSON.stringify([name, domain, path]);

      if (expiry !== undefined && now >= expiry) {
        cookies.delete(identityKey);
        return;
      }

      const existing = cookies.get(identityKey);
      if (
        existing !== undefined &&
        !(existing.expiry !== undefined && now >= existing.expiry)
      ) {
        existing.value = value;
        existing.secure = secure;
        existing.expiry = expiry;
        existing.hostOnly = hostOnly;
        // Preserve creationTime and seq.
      } else {
        cookies.set(identityKey, {
          name,
          value,
          domain,
          path,
          hostOnly,
          secure,
          expiry,
          creationTime: now,
          seq: nextSeq++,
        });
      }
    },

    cookieHeader(url: string, now: number): string {
      const u = new URL(url);
      const host = u.hostname.toLowerCase();
      const requestPath = u.pathname;
      const isSecure = u.protocol === "https:";

      const matching: StoredCookie[] = [];
      for (const cookie of cookies.values()) {
        if (cookie.expiry !== undefined && now >= cookie.expiry) {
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
        if (cookie.secure && !isSecure) {
          continue;
        }
        matching.push(cookie);
      }

      matching.sort((a, b) => {
        if (b.path.length !== a.path.length) {
          return b.path.length - a.path.length;
        }
        if (a.creationTime !== b.creationTime) {
          return a.creationTime - b.creationTime;
        }
        return a.seq - b.seq;
      });

      return matching.map((c) => `${c.name}=${c.value}`).join("; ");
    },
  };
}
