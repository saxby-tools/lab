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

  let cookies: StoredCookie[] = [];
  let counter = 0;

  function trim(s: string): string {
    return s.replace(/^[ \t]+|[ \t]+$/g, "");
  }

  function defaultPath(reqPath: string): string {
    if (reqPath === "/") return "/";
    const lastSlash = reqPath.lastIndexOf("/");
    if (lastSlash === 0) return "/";
    return reqPath.slice(0, lastSlash);
  }

  function pathMatches(cookiePath: string, reqPath: string): boolean {
    if (reqPath === cookiePath) return true;
    if (cookiePath.endsWith("/") && reqPath.startsWith(cookiePath)) return true;
    if (
      reqPath.startsWith(cookiePath) &&
      reqPath.length > cookiePath.length &&
      reqPath[cookiePath.length] === "/"
    )
      return true;
    return false;
  }

  function setCookie(header: string, requestUrl: string, now: number): void {
    const reqUrl = new URL(requestUrl);
    const reqHost = reqUrl.hostname;
    const reqPath = reqUrl.pathname;
    const reqSecure = reqUrl.protocol === "https:";

    const parts = header.split(";");

    // First part: name=value
    const pairPart = trim(parts[0]);
    const eqIdx = pairPart.indexOf("=");
    if (eqIdx === -1) return;
    const name = trim(pairPart.slice(0, eqIdx));
    const value = trim(pairPart.slice(eqIdx + 1));
    if (name === "") return;

    // Parse attributes
    let domainAttr: string | null = null;
    let pathAttr: string | null = null;
    let expiresAttr: number | null = null;
    let maxAgeAttr: number | null = null;
    let hasMaxAge = false;
    let secure = false;

    for (let i = 1; i < parts.length; i++) {
      const part = trim(parts[i]);
      if (part === "") continue;

      const attrEqIdx = part.indexOf("=");
      let attrName: string;
      let attrValue: string;
      if (attrEqIdx === -1) {
        attrName = part;
        attrValue = "";
      } else {
        attrName = trim(part.slice(0, attrEqIdx));
        attrValue = trim(part.slice(attrEqIdx + 1));
      }

      switch (attrName.toLowerCase()) {
        case "domain": {
          if (attrValue === "") {
            domainAttr = null;
          } else {
            const processed = attrValue.toLowerCase().replace(/^\./, "");
            domainAttr = processed === "" ? null : processed;
          }
          break;
        }
        case "path":
          pathAttr = attrValue.startsWith("/") ? attrValue : null;
          break;
        case "expires": {
          const exp = Date.parse(attrValue);
          expiresAttr = isNaN(exp) ? null : exp;
          break;
        }
        case "max-age":
          if (/^-\d+$/.test(attrValue)) {
            maxAgeAttr = parseInt(attrValue, 10);
            hasMaxAge = true;
          } else {
            hasMaxAge = false;
            maxAgeAttr = null;
          }
          break;
        case "secure":
          secure = true;
          break;
        case "httponly":
          // accepted, no effect
          break;
        default:
          break;
      }
    }

    // Secure attribute with non-secure request URL → ignore
    if (secure && !reqSecure) return;

    // __Secure- prefix requires Secure attribute
    if (name.startsWith("__Secure-") && !secure) return;

    // __Host- prefix requires Secure, no Domain, Path=/
    if (name.startsWith("__Host-")) {
      if (!secure || domainAttr !== null || pathAttr !== "/") return;
    }

    // Determine cookie domain
    let cookieDomain: string;
    let hostOnly: boolean;
    if (domainAttr === null) {
      cookieDomain = reqHost;
      hostOnly = true;
    } else {
      if (reqHost !== domainAttr && !reqHost.endsWith("." + domainAttr)) {
        return;
      }
      cookieDomain = domainAttr;
      hostOnly = false;
    }

    // Determine cookie path
    const cookiePath = pathAttr !== null ? pathAttr : defaultPath(reqPath);

    // Determine expiry
    let expiry: number | null = null;
    if (hasMaxAge && maxAgeAttr !== null) {
      expiry = now + maxAgeAttr * 1000;
    } else if (expiresAttr !== null) {
      expiry = expiresAttr;
    }

    // If expired at now, remove any existing cookie with same identity
    if (expiry !== null && now >= expiry) {
      cookies = cookies.filter(
        (c) =>
          !(
            c.name === name &&
            c.domain === cookieDomain &&
            c.path === cookiePath
          ),
      );
      return;
    }

    // Check for existing cookie with same identity
    const existingIdx = cookies.findIndex(
      (c) =>
        c.name === name &&
        c.domain === cookieDomain &&
        c.path === cookiePath,
    );

    if (existingIdx !== -1) {
      cookies[existingIdx] = {
        name,
        value,
        domain: cookieDomain,
        path: cookiePath,
        hostOnly,
        secure,
        expiry,
        creationTime: cookies[existingIdx].creationTime,
        insertOrder: cookies[existingIdx].insertOrder,
      };
    } else {
      cookies.push({
        name,
        value,
        domain: cookieDomain,
        path: cookiePath,
        hostOnly,
        secure,
        expiry,
        creationTime: now,
        insertOrder: counter++,
      });
    }
  }

  function cookieHeader(url: string, now: number): string {
    const u = new URL(url);
    const host = u.hostname;
    const path = u.pathname;
    const isSecure = u.protocol === "https:";

    const matching = cookies.filter((c) => {
      if (c.expiry !== null && now >= c.expiry) return false;

      if (c.hostOnly) {
        if (host !== c.domain) return false;
      } else {
        if (host !== c.domain && !host.endsWith("." + c.domain)) return false;
      }

      if (!pathMatches(c.path, path)) return false;

      if (c.secure && !isSecure) return false;

      return true;
    });

    matching.sort((a, b) => {
      if (a.path.length !== b.path.length) return b.path.length - a.path.length;
      if (a.creationTime !== b.creationTime)
        return a.creationTime - b.creationTime;
      return a.insertOrder - b.insertOrder;
    });

    return matching.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  return { setCookie, cookieHeader };
}
