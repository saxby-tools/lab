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
  return requestPath.charAt(cookiePath.length) === "/";
}

function isExpired(expiry: number | undefined, now: number): boolean {
  return expiry !== undefined && now >= expiry;
}

export function createJar(): CookieJar {
  const store = new Map<string, StoredCookie>();
  let nextSeq = 0;

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const parts = header.split(";");
      const firstPart = parts[0];
      const firstEq = firstPart.indexOf("=");
      if (firstEq === -1) {
        return;
      }
      const name = trimSpacesAndTabs(firstPart.slice(0, firstEq));
      const value = trimSpacesAndTabs(firstPart.slice(firstEq + 1));
      if (name === "") {
        return;
      }

      let domainRaw: string | undefined;
      let pathRaw: string | undefined;
      let expiresRaw: string | undefined;
      let maxAgeRaw: string | undefined;
      let secure = false;

      for (let i = 1; i < parts.length; i++) {
        const part = parts[i];
        const eq = part.indexOf("=");
        const attrName = trimSpacesAndTabs(eq === -1 ? part : part.slice(0, eq));
        if (attrName === "") {
          continue;
        }
        const attrValue = eq === -1 ? "" : trimSpacesAndTabs(part.slice(eq + 1));

        switch (attrName.toLowerCase()) {
          case "domain":
            domainRaw = attrValue;
            break;
          case "path":
            pathRaw = attrValue;
            break;
          case "expires":
            expiresRaw = attrValue;
            break;
          case "max-age":
            maxAgeRaw = attrValue;
            break;
          case "secure":
            secure = true;
            break;
          case "httponly":
            break;
          default:
            break;
        }
      }

      let domainAttr: string | undefined;
      if (domainRaw !== undefined && domainRaw !== "") {
        let d = domainRaw.toLowerCase();
        if (d.startsWith(".")) {
          d = d.slice(1);
        }
        if (d !== "") {
          domainAttr = d;
        }
      }

      let pathAttr: string | undefined;
      if (pathRaw !== undefined && pathRaw.startsWith("/")) {
        pathAttr = pathRaw;
      }

      let expiresExpiry: number | undefined;
      if (expiresRaw !== undefined) {
        const parsed = Date.parse(expiresRaw);
        if (!Number.isNaN(parsed)) {
          expiresExpiry = parsed;
        }
      }

      let maxAgeExpiry: number | undefined;
      if (maxAgeRaw !== undefined && /^-?[0-9]+$/.test(maxAgeRaw)) {
        maxAgeExpiry = now + Number(maxAgeRaw) * 1000;
      }

      const expiry = maxAgeExpiry !== undefined ? maxAgeExpiry : expiresExpiry;

      const url = new URL(requestUrl);
      const requestHost = url.hostname.toLowerCase();
      const requestPath = url.pathname;
      const requestSecure = url.protocol === "https:";

      let domain: string;
      let hostOnly: boolean;
      if (domainAttr === undefined) {
        domain = requestHost;
        hostOnly = true;
      } else {
        if (
          requestHost !== domainAttr &&
          !requestHost.endsWith("." + domainAttr)
        ) {
          return;
        }
        domain = domainAttr;
        hostOnly = false;
      }

      const path = pathAttr !== undefined ? pathAttr : defaultPath(requestPath);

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
        if (domainAttr !== undefined) {
          return;
        }
        if (pathAttr !== "/") {
          return;
        }
      }

      const key = JSON.stringify([name, domain, path]);

      if (isExpired(expiry, now)) {
        store.delete(key);
        return;
      }

      const existing = store.get(key);
      if (existing !== undefined && !isExpired(existing.expiry, now)) {
        store.set(key, {
          name,
          value,
          domain,
          path,
          hostOnly,
          secure,
          expiry,
          creationTime: existing.creationTime,
          seq: existing.seq,
        });
      } else {
        store.set(key, {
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

    cookieHeader(urlString: string, now: number): string {
      const url = new URL(urlString);
      const host = url.hostname.toLowerCase();
      const requestPath = url.pathname;
      const isSecure = url.protocol === "https:";

      const matches: StoredCookie[] = [];

      for (const cookie of store.values()) {
        if (isExpired(cookie.expiry, now)) {
          continue;
        }
        if (cookie.hostOnly) {
          if (host !== cookie.domain) {
            continue;
          }
        } else if (
          host !== cookie.domain &&
          !host.endsWith("." + cookie.domain)
        ) {
          continue;
        }
        if (!pathMatches(cookie.path, requestPath)) {
          continue;
        }
        if (cookie.secure && !isSecure) {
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

      return matches.map((c) => `${c.name}=${c.value}`).join("; ");
    },
  };
}
