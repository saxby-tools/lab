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
  expiry: number | null;
  creationTime: number;
  insertOrder: number;
}

function trim(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && (s.charCodeAt(start) === 32 || s.charCodeAt(start) === 9)) start++;
  while (end > start && (s.charCodeAt(end - 1) === 32 || s.charCodeAt(end - 1) === 9)) end--;
  return s.substring(start, end);
}

function defaultPath(pathname: string): string {
  const lastSlash = pathname.lastIndexOf("/");
  return lastSlash > 0 ? pathname.substring(0, lastSlash) : "/";
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (requestPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith("/")) return true;
    if (requestPath[cookiePath.length] === "/") return true;
  }
  return false;
}

export function createJar(): CookieJar {
  const cookies: StoredCookie[] = [];
  let insertCounter = 0;

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const parts = header.split(";");

      // Parse the cookie pair (first part)
      const firstTrimmed = trim(parts[0]);
      const eqIdx = firstTrimmed.indexOf("=");
      if (eqIdx === -1) return;

      const name = trim(firstTrimmed.substring(0, eqIdx));
      if (name === "") return;

      const value = trim(firstTrimmed.substring(eqIdx + 1));

      // Parse attributes
      let hasDomain = false;
      let domain = "";
      let hasPath = false;
      let pathAttr = "";
      let hasExpires = false;
      let expires = 0;
      let hasMaxAge = false;
      let maxAge = 0;
      let secure = false;

      for (let i = 1; i < parts.length; i++) {
        const part = trim(parts[i]);
        if (part === "") continue;

        const aEq = part.indexOf("=");
        let attrName: string;
        let attrValue: string;
        if (aEq === -1) {
          attrName = part;
          attrValue = "";
        } else {
          attrName = trim(part.substring(0, aEq));
          attrValue = trim(part.substring(aEq + 1));
        }

        switch (attrName.toLowerCase()) {
          case "domain": {
            if (attrValue === "") {
              hasDomain = false;
              domain = "";
            } else {
              let d = attrValue.toLowerCase();
              if (d.startsWith(".")) d = d.substring(1);
              if (d === "") {
                hasDomain = false;
                domain = "";
              } else {
                hasDomain = true;
                domain = d;
              }
            }
            break;
          }
          case "path": {
            if (attrValue.startsWith("/")) {
              hasPath = true;
              pathAttr = attrValue;
            } else {
              hasPath = false;
              pathAttr = "";
            }
            break;
          }
          case "expires": {
            const t = Date.parse(attrValue);
            if (!Number.isNaN(t)) {
              hasExpires = true;
              expires = t;
            }
            break;
          }
          case "max-age": {
            if (/^-?\d+$/.test(attrValue)) {
              hasMaxAge = true;
              maxAge = Number(attrValue);
            }
            break;
          }
          case "secure": {
            secure = true;
            break;
          }
          case "httponly":
            break;
          default:
            break;
        }
      }

      const reqUrl = new URL(requestUrl);
      const requestHost = reqUrl.hostname.toLowerCase();
      const isSecure = reqUrl.protocol === "https:";

      // Secure attribute on a non-secure URL → ignore
      if (secure && !isSecure) return;

      // __Secure- prefix requires Secure
      if (name.startsWith("__Secure-") && !secure) return;

      // __Host- prefix requires Secure, no Domain, Path=/
      if (name.startsWith("__Host-")) {
        if (!secure || hasDomain || !hasPath || pathAttr !== "/") return;
      }

      // Determine domain and host-only flag
      let cookieDomain: string;
      let hostOnly: boolean;

      if (hasDomain) {
        if (requestHost !== domain && !requestHost.endsWith("." + domain)) return;
        cookieDomain = domain;
        hostOnly = false;
      } else {
        cookieDomain = requestHost;
        hostOnly = true;
      }

      // Determine path
      let cookiePath: string;
      if (hasPath) {
        cookiePath = pathAttr;
      } else {
        cookiePath = defaultPath(reqUrl.pathname);
      }

      // Determine expiry (Max-Age beats Expires regardless of order)
      let expiry: number | null;
      if (hasMaxAge) {
        expiry = now + maxAge * 1000;
      } else if (hasExpires) {
        expiry = expires;
      } else {
        expiry = null;
      }

      // If expired at store time, remove any existing cookie with same identity
      if (expiry !== null && now >= expiry) {
        const idx = cookies.findIndex(
          (c) => c.name === name && c.domain === cookieDomain && c.path === cookiePath
        );
        if (idx !== -1) cookies.splice(idx, 1);
        return;
      }

      // Replace existing or insert new
      const existingIdx = cookies.findIndex(
        (c) => c.name === name && c.domain === cookieDomain && c.path === cookiePath
      );
      if (existingIdx !== -1) {
        const c = cookies[existingIdx];
        c.value = value;
        c.secure = secure;
        c.expiry = expiry;
        c.hostOnly = hostOnly;
      } else {
        cookies.push({
          name,
          value,
          domain: cookieDomain,
          hostOnly,
          path: cookiePath,
          secure,
          expiry,
          creationTime: now,
          insertOrder: insertCounter++,
        });
      }
    },

    cookieHeader(url: string, now: number): string {
      const targetUrl = new URL(url);
      const host = targetUrl.hostname.toLowerCase();
      const path = targetUrl.pathname;
      const isSecure = targetUrl.protocol === "https:";

      const matched: StoredCookie[] = [];

      for (const cookie of cookies) {
        if (cookie.expiry !== null && now >= cookie.expiry) continue;

        if (cookie.hostOnly) {
          if (host !== cookie.domain) continue;
        } else {
          if (host !== cookie.domain && !host.endsWith("." + cookie.domain)) continue;
        }

        if (!pathMatches(path, cookie.path)) continue;

        if (cookie.secure && !isSecure) continue;

        matched.push(cookie);
      }

      matched.sort((a, b) => {
        if (b.path.length !== a.path.length) return b.path.length - a.path.length;
        if (a.creationTime !== b.creationTime) return a.creationTime - b.creationTime;
        return a.insertOrder - b.insertOrder;
      });

      return matched.map((c) => `${c.name}=${c.value}`).join("; ");
    },
  };
}
