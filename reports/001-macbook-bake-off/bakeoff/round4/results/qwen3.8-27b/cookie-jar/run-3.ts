export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

export function createJar(): CookieJar {
  interface StoredCookie {
    name: string;
    value: string;
    domain: string;
    hostOnly: boolean;
    path: string;
    secure: boolean;
    expiry: number | null;
    creationTime: number;
    order: number;
  }

  const cookies: StoredCookie[] = [];
  let orderCounter = 0;

  function trim(s: string): string {
    return s.replace(/^[ \t]+|[ \t]+$/, "");
  }

  function pathMatches(p: string, c: string): boolean {
    if (p === c) return true;
    if (p.startsWith(c)) {
      if (c.endsWith("/")) return true;
      if (p[c.length] === "/") return true;
    }
    return false;
  }

  function setCookie(header: string, requestUrl: string, now: number): void {
    const parts = header.split(";");

    // First part: cookie pair
    const firstPart = trim(parts[0]);
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx === -1) return;
    const name = trim(firstPart.substring(0, eqIdx));
    const value = trim(firstPart.substring(eqIdx + 1));
    if (name === "") return;

    // Parse attributes
    let domain: string | null = null;
    let hasDomain = false;
    let path: string | null = null;
    let hasPath = false;
    let expires: number | null = null;
    let maxAgeVal: number | null = null;
    let hasMaxAge = false;
    let secure = false;
    let hasSecure = false;

    for (let i = 1; i < parts.length; i++) {
      const raw = trim(parts[i]);
      if (raw === "") continue;

      const aEqIdx = raw.indexOf("=");
      let attrName: string;
      let attrValue: string;
      if (aEqIdx === -1) {
        attrName = raw;
        attrValue = "";
      } else {
        attrName = trim(raw.substring(0, aEqIdx));
        attrValue = trim(raw.substring(aEqIdx + 1));
      }

      if (attrName === "") continue;

      const upper = attrName.toUpperCase();

      switch (upper) {
        case "DOMAIN": {
          if (attrValue === "") {
            hasDomain = false;
            domain = null;
          } else {
            let d = attrValue.toLowerCase();
            if (d.startsWith(".")) d = d.substring(1);
            domain = d;
            hasDomain = true;
          }
          break;
        }
        case "PATH": {
          if (attrValue.startsWith("/")) {
            path = attrValue;
            hasPath = true;
          } else {
            hasPath = false;
            path = null;
          }
          break;
        }
        case "EXPIRES": {
          const parsed = Date.parse(attrValue);
          if (!Number.isNaN(parsed)) {
            expires = parsed;
          }
          break;
        }
        case "MAX-AGE": {
          if (/^-?\d+$/.test(attrValue)) {
            maxAgeVal = parseInt(attrValue, 10);
            hasMaxAge = true;
          }
          break;
        }
        case "SECURE": {
          secure = true;
          hasSecure = true;
          break;
        }
        case "HTTPONLY": {
          // accepted, no effect
          break;
        }
        default:
          // unknown attribute, skip
          break;
      }
    }

    // Compute expiry: Max-Age beats Expires regardless of order
    let expiry: number | null = null;
    if (hasMaxAge) {
      expiry = now + maxAgeVal! * 1000;
    } else if (expires !== null) {
      expiry = expires;
    }

    // Resolve domain
    const reqUrl = new URL(requestUrl);
    const reqHost = reqUrl.hostname;
    const reqSecure = reqUrl.protocol === "https:";

    let cookieDomain: string;
    let hostOnly: boolean;

    if (!hasDomain) {
      cookieDomain = reqHost;
      hostOnly = true;
    } else {
      const d = domain!;
      if (reqHost !== d && !reqHost.endsWith("." + d)) {
        return;
      }
      cookieDomain = d;
      hostOnly = false;
    }

    // Resolve path
    let cookiePath: string;
    if (hasPath) {
      cookiePath = path!;
    } else {
      const reqPath = reqUrl.pathname;
      if (reqPath === "/") {
        cookiePath = "/";
      } else {
        const lastSlash = reqPath.lastIndexOf("/");
        if (lastSlash <= 0) {
          cookiePath = "/";
        } else {
          cookiePath = reqPath.substring(0, lastSlash);
        }
      }
    }

    // Secure / prefix validation
    if (hasSecure && !reqSecure) {
      return;
    }
    if (name.startsWith("__Secure-") && !hasSecure) {
      return;
    }
    if (name.startsWith("__Host-")) {
      if (!hasSecure || hasDomain || !hasPath || path !== "/") {
        return;
      }
    }

    // Expired check
    if (expiry !== null && now >= expiry) {
      // Remove any stored cookie with same identity
      const idx = cookies.findIndex(
        (c) => c.name === name && c.domain === cookieDomain && c.path === cookiePath,
      );
      if (idx !== -1) {
        cookies.splice(idx, 1);
      }
      return;
    }

    // Find existing non-expired cookie with same identity
    const existingIdx = cookies.findIndex(
      (c) =>
        c.name === name &&
        c.domain === cookieDomain &&
        c.path === cookiePath &&
        (c.expiry === null || now < c.expiry),
    );

    if (existingIdx !== -1) {
      const existing = cookies[existingIdx];
      cookies[existingIdx] = {
        name,
        value,
        domain: cookieDomain,
        hostOnly,
        path: cookiePath,
        secure,
        expiry,
        creationTime: existing.creationTime,
        order: existing.order,
      };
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
        order: orderCounter++,
      });
    }
  }

  function cookieHeader(url: string, now: number): string {
    const reqUrl = new URL(url);
    const host = reqUrl.hostname;
    const path = reqUrl.pathname;
    const isSecure = reqUrl.protocol === "https:";

    const matching: StoredCookie[] = [];

    for (const c of cookies) {
      // Skip expired
      if (c.expiry !== null && now >= c.expiry) continue;

      // Domain match
      if (c.hostOnly) {
        if (c.domain !== host) continue;
      } else {
        if (host !== c.domain && !host.endsWith("." + c.domain)) continue;
      }

      // Path match
      if (!pathMatches(path, c.path)) continue;

      // Secure
      if (c.secure && !isSecure) continue;

      matching.push(c);
    }

    // Sort: longer paths first, then earlier creation time, then earlier order
    matching.sort((a, b) => {
      if (a.path.length !== b.path.length) return b.path.length - a.path.length;
      if (a.creationTime !== b.creationTime) return a.creationTime - b.creationTime;
      return a.order - b.order;
    });

    return matching.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  return { setCookie, cookieHeader };
}
