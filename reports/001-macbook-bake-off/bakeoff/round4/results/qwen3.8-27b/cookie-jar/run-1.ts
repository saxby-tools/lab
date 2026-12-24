export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

export function createJar(): CookieJar {
  interface StoredCookie {
    name: string;
    value: string;
    domain: string;
    path: string;
    hostOnly: boolean;
    secure: boolean;
    expiry: number | null;
    creationTime: number;
    insertOrder: number;
  }

  const cookies: StoredCookie[] = [];
  let insertCounter = 0;

  function defaultPath(pathname: string): string {
    if (pathname === "/") return "/";
    const lastSlash = pathname.lastIndexOf("/");
    if (lastSlash <= 0) return "/";
    return pathname.substring(0, lastSlash);
  }

  function pathMatches(cookiePath: string, requestPath: string): boolean {
    if (requestPath === cookiePath) return true;
    if (cookiePath.endsWith("/")) return requestPath.startsWith(cookiePath);
    if (requestPath.startsWith(cookiePath) && requestPath[cookiePath.length] === "/")
      return true;
    return false;
  }

  function domainMatches(cookie: StoredCookie, host: string): boolean {
    if (cookie.hostOnly) return host === cookie.domain;
    if (host === cookie.domain) return true;
    return host.endsWith("." + cookie.domain);
  }

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const url = new URL(requestUrl);
      const requestHost = url.hostname;
      const requestPath = url.pathname;
      const isSecure = url.protocol === "https:";

      const parts = header.split(";");
      if (parts.length === 0) return;

      // First part: name=value
      const firstPart = parts[0].trim();
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx === -1) return;

      const cookieName = firstPart.substring(0, eqIdx).trim();
      const cookieValue = firstPart.substring(eqIdx + 1).trim();
      if (cookieName === "") return;

      // Parse attributes – last occurrence wins
      let domainRaw: string | null = null;
      let pathRaw: string | null = null;
      let expiresRaw: string | null = null;
      let maxAgeRaw: string | null = null;
      let secure = false;

      for (let i = 1; i < parts.length; i++) {
        const part = parts[i].trim();
        if (part === "") continue;

        const attrEq = part.indexOf("=");
        let attrName: string;
        let attrValue: string;
        if (attrEq === -1) {
          attrName = part;
          attrValue = "";
        } else {
          attrName = part.substring(0, attrEq).trim();
          attrValue = part.substring(attrEq + 1).trim();
        }

        switch (attrName.toUpperCase()) {
          case "DOMAIN":
            domainRaw = attrValue;
            break;
          case "PATH":
            pathRaw = attrValue;
            break;
          case "EXPIRES":
            expiresRaw = attrValue;
            break;
          case "MAX-AGE":
            maxAgeRaw = attrValue;
            break;
          case "SECURE":
            secure = true;
            break;
          case "HTTPONLy":
            // Accepted, no effect
            break;
          default:
            break;
        }
      }

      // Process Domain
      let domain: string | null = null; // null means no Domain attribute
      if (domainRaw !== null) {
        let d = domainRaw.toLowerCase();
        if (d.startsWith(".")) d = d.slice(1);
        if (d !== "") domain = d;
      }

      // Process Path
      let path: string | null = null; // null means no Path attribute
      if (pathRaw !== null) {
        if (pathRaw.startsWith("/")) path = pathRaw;
      }

      // Process Expires
      let expires: number | null = null;
      if (expiresRaw !== null) {
        const t = Date.parse(expiresRaw);
        if (!isNaN(t)) expires = t;
      }

      // Process Max-Age
      let maxAge: number | null = null;
      if (maxAgeRaw !== null) {
        if (/^-?\d+$/.test(maxAgeRaw)) {
          maxAge = parseInt(maxAgeRaw, 10);
        }
      }

      // Validation: Secure cookie on non-secure URL
      if (secure && !isSecure) return;

      // __Secure- prefix requires Secure
      if (cookieName.startsWith("__Secure-") && !secure) return;

      // __Host- prefix requires Secure, no Domain, Path=/.
      if (cookieName.startsWith("__Host-")) {
        if (!secure) return;
        if (domain !== null) return;
        if (path === null || path !== "/") return;
      }

      // Determine cookie domain
      let cookieDomain: string;
      let hostOnly: boolean;
      if (domain === null) {
        cookieDomain = requestHost;
        hostOnly = true;
      } else {
        if (requestHost !== domain && !requestHost.endsWith("." + domain)) return;
        cookieDomain = domain;
        hostOnly = false;
      }

      // Determine cookie path
      const cookiePath: string = path !== null ? path : defaultPath(requestPath);

      // Determine expiry – Max-Age beats Expires
      let expiry: number | null = null;
      if (maxAge !== null) {
        expiry = now + maxAge * 1000;
      } else if (expires !== null) {
        expiry = expires;
      }

      // If new cookie is already expired, remove any existing with same identity
      if (expiry !== null && now >= expiry) {
        for (let i = cookies.length - 1; i >= 0; i--) {
          const c = cookies[i];
          if (c.name === cookieName && c.domain === cookieDomain && c.path === cookiePath) {
            cookies.splice(i, 1);
          }
        }
        return;
      }

      // Find existing non-expired cookie with same identity
      let existingIdx = -1;
      for (let i = 0; i < cookies.length; i++) {
        const c = cookies[i];
        if (c.name === cookieName && c.domain === cookieDomain && c.path === cookiePath) {
          if (c.expiry === null || now < c.expiry) {
            existingIdx = i;
            break;
          }
        }
      }

      if (existingIdx !== -1) {
        const old = cookies[existingIdx];
        cookies[existingIdx] = {
          name: cookieName,
          value: cookieValue,
          domain: cookieDomain,
          path: cookiePath,
          hostOnly,
          secure,
          expiry,
          creationTime: old.creationTime,
          insertOrder: old.insertOrder,
        };
      } else {
        cookies.push({
          name: cookieName,
          value: cookieValue,
          domain: cookieDomain,
          path: cookiePath,
          hostOnly,
          secure,
          expiry,
          creationTime: now,
          insertOrder: insertCounter++,
        });
      }
    },

    cookieHeader(url: string, now: number): string {
      const parsedUrl = new URL(url);
      const host = parsedUrl.hostname;
      const path = parsedUrl.pathname;
      const isSecure = parsedUrl.protocol === "https:";

      const matching: StoredCookie[] = [];
      for (const c of cookies) {
        if (c.expiry !== null && now >= c.expiry) continue;
        if (!domainMatches(c, host)) continue;
        if (!pathMatches(c.path, path)) continue;
        if (c.secure && !isSecure) continue;
        matching.push(c);
      }

      matching.sort((a, b) => {
        if (a.path.length !== b.path.length) return b.path.length - a.path.length;
        if (a.creationTime !== b.creationTime) return a.creationTime - b.creationTime;
        return a.insertOrder - b.insertOrder;
      });

      return matching.map((c) => `${c.name}=${c.value}`).join("; ");
    },
  };
}
