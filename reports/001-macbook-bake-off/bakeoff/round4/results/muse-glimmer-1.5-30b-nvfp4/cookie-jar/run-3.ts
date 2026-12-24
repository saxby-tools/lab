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
  expires: number | undefined;
  creationTime: number;
  seq: number;
}

function trimSpaceTab(s: string): string {
  let start = 0;
  while (start < s.length && (s[start] === " " || s[start] === "\t")) {
    start++;
  }
  let end = s.length;
  while (end > start && (s[end - 1] === " " || s[end - 1] === "\t")) {
    end--;
  }
  return s.slice(start, end);
}

function defaultPath(pathname: string): string {
  const lastSlash = pathname.lastIndexOf("/");
  if (lastSlash <= 0) return "/";
  return pathname.slice(0, lastSlash);
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.length > cookiePath.length &&
    requestPath[cookiePath.length] === "/";
}

export function createJar(): CookieJar {
  const cookies: StoredCookie[] = [];
  let nextSeq = 0;

  function setCookie(header: string, requestUrl: string, now: number): void {
    const parts = header.split(";");

    // Cookie pair.
    const first = parts[0];
    const firstEq = first.indexOf("=");
    if (firstEq === -1) return;
    const name = trimSpaceTab(first.slice(0, firstEq));
    const value = trimSpaceTab(first.slice(firstEq + 1));
    if (name === "") return;

    // Attributes: only the last appearance of each counts.
    let domainRaw: string | undefined;
    let pathRaw: string | undefined;
    let expiresRaw: string | undefined;
    let maxAgeRaw: string | undefined;
    let secure = false;

    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      const eq = part.indexOf("=");
      let attrName: string;
      let attrValue: string;
      if (eq === -1) {
        attrName = trimSpaceTab(part);
        attrValue = "";
      } else {
        attrName = trimSpaceTab(part.slice(0, eq));
        attrValue = trimSpaceTab(part.slice(eq + 1));
      }
      if (attrName === "") continue;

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

    // Effective Domain attribute.
    let domainAttr: string | undefined;
    if (domainRaw !== undefined) {
      let d = domainRaw.toLowerCase();
      if (d.startsWith(".")) d = d.slice(1);
      if (d !== "") domainAttr = d;
    }

    // Effective Path attribute.
    let pathAttr: string | undefined;
    if (pathRaw !== undefined && pathRaw.startsWith("/")) {
      pathAttr = pathRaw;
    }

    // Expiry: a valid Max-Age beats Expires.
    let expiry: number | undefined;
    if (maxAgeRaw !== undefined && /^-?[0-9]+$/.test(maxAgeRaw)) {
      expiry = now + Number(maxAgeRaw) * 1000;
    } else if (expiresRaw !== undefined) {
      const parsed = Date.parse(expiresRaw);
      if (!Number.isNaN(parsed)) expiry = parsed;
    }

    const reqUrl = new URL(requestUrl);
    const reqHost = reqUrl.hostname.toLowerCase();
    const reqPath = reqUrl.pathname;
    const isSecureReq = reqUrl.protocol === "https:";

    // Domain validation.
    let cookieDomain: string;
    let hostOnly: boolean;
    if (domainAttr !== undefined) {
      if (!(reqHost === domainAttr || reqHost.endsWith("." + domainAttr))) {
        return;
      }
      cookieDomain = domainAttr;
      hostOnly = false;
    } else {
      cookieDomain = reqHost;
      hostOnly = true;
    }

    // Secure and name-prefix rules.
    if (secure && !isSecureReq) return;
    if (name.startsWith("__Secure-") && !secure) return;
    if (name.startsWith("__Host-")) {
      if (!secure || domainAttr !== undefined || pathRaw !== "/") return;
    }

    const cookiePath = pathAttr !== undefined
      ? pathAttr
      : defaultPath(reqPath);

    const findExisting = () =>
      cookies.findIndex(
        (c) =>
          c.name === name && c.domain === cookieDomain && c.path === cookiePath,
      );

    // Already-expired new cookie: delete the stored identity, store nothing.
    if (expiry !== undefined && now >= expiry) {
      const idx = findExisting();
      if (idx !== -1) cookies.splice(idx, 1);
      return;
    }

    const existingIdx = findExisting();
    if (existingIdx !== -1) {
      const existing = cookies[existingIdx];
      const existingExpired =
        existing.expires !== undefined && now >= existing.expires;
      if (!existingExpired) {
        // Replace, preserving creation time and storage order.
        cookies[existingIdx] = {
          name,
          value,
          domain: cookieDomain,
          path: cookiePath,
          hostOnly,
          secure,
          expires: expiry,
          creationTime: existing.creationTime,
          seq: existing.seq,
        };
        return;
      }
      // Expired cookies act as absent.
      cookies.splice(existingIdx, 1);
    }

    cookies.push({
      name,
      value,
      domain: cookieDomain,
      path: cookiePath,
      hostOnly,
      secure,
      expires: expiry,
      creationTime: now,
      seq: nextSeq++,
    });
  }

  function cookieHeader(url: string, now: number): string {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const reqPath = u.pathname;
    const isSecure = u.protocol === "https:";

    const matched = cookies.filter((c) => {
      if (c.expires !== undefined && now >= c.expires) return false;
      if (c.hostOnly) {
        if (host !== c.domain) return false;
      } else if (!(host === c.domain || host.endsWith("." + c.domain))) {
        return false;
      }
      if (!pathMatches(c.path, reqPath)) return false;
      if (c.secure && !isSecure) return false;
      return true;
    });

    matched.sort((a, b) => {
      if (b.path.length !== a.path.length) {
        return b.path.length - a.path.length;
      }
      if (a.creationTime !== b.creationTime) {
        return a.creationTime - b.creationTime;
      }
      return a.seq - b.seq;
    });

    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  return { setCookie, cookieHeader };
}
