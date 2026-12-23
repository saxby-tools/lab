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

export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

function trimSpacesTabs(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && (s.charCodeAt(start) === 32 || s.charCodeAt(start) === 9)) start++;
  while (end > start && (s.charCodeAt(end - 1) === 32 || s.charCodeAt(end - 1) === 9)) end--;
  return s.slice(start, end);
}

function defaultPath(path: string): string {
  let lastSlash = -1;
  let count = 0;
  for (let i = 0; i < path.length; i++) {
    if (path.charCodeAt(i) === 47) {
      count++;
      lastSlash = i;
    }
  }
  if (count <= 1) return "/";
  return path.slice(0, lastSlash);
}

function pathMatches(cookiePath: string, reqPath: string): boolean {
  if (reqPath === cookiePath) return true;
  if (reqPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith("/")) return true;
    if (reqPath.charCodeAt(cookiePath.length) === 47) return true;
  }
  return false;
}

export function createJar(): CookieJar {
  const cookies: StoredCookie[] = [];
  let orderCounter = 0;

  function setCookie(header: string, requestUrl: string, now: number): void {
    const url = new URL(requestUrl);
    const host = url.hostname;
    const requestPath = url.pathname;
    const isSecureUrl = url.protocol === "https:";

    const parts = header.split(";");

    // --- First pair: name=value ---
    const first = trimSpacesTabs(parts[0] ?? "");
    const eqIdx = first.indexOf("=");
    if (eqIdx === -1) return;
    const name = trimSpacesTabs(first.slice(0, eqIdx));
    const value = trimSpacesTabs(first.slice(eqIdx + 1));
    if (name === "") return;

    // --- Attributes (last occurrence wins) ---
    let lastDomain: string | undefined;
    let lastPath: string | undefined;
    let lastExpires: string | undefined;
    let lastMaxAge: string | undefined;
    let secure = false;

    for (let i = 1; i < parts.length; i++) {
      const part = trimSpacesTabs(parts[i]);
      if (part === "") continue;

      const aEq = part.indexOf("=");
      let aName: string;
      let aVal: string;
      if (aEq === -1) {
        aName = part;
        aVal = "";
      } else {
        aName = trimSpacesTabs(part.slice(0, aEq));
        aVal = trimSpacesTabs(part.slice(aEq + 1));
      }

      switch (aName.toLowerCase()) {
        case "domain":
          lastDomain = aVal;
          break;
        case "path":
          lastPath = aVal;
          break;
        case "expires":
          lastExpires = aVal;
          break;
        case "max-age":
          lastMaxAge = aVal;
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

    // --- Prefix / security gate-keeping ---

    // __Secure- requires Secure attribute
    if (name.startsWith("__Secure-") && !secure) return;

    // __Host- requires Secure + no Domain + Path === "/"
    if (name.startsWith("__Host-")) {
      if (!secure) return;
      if (lastDomain !== undefined && lastDomain !== "") return;
      if (lastPath !== "/") return;
    }

    // Secure cookie on non-secure URL
    if (secure && !isSecureUrl) return;

    // --- Domain ---
    let cookieDomain: string;
    let hostOnly: boolean;

    if (lastDomain === undefined || lastDomain === "") {
      cookieDomain = host;
      hostOnly = true;
    } else {
      let d = lastDomain.toLowerCase();
      if (d.charCodeAt(0) === 46) d = d.slice(1); // strip one leading '.'
      cookieDomain = d;
      hostOnly = false;
      if (host !== cookieDomain && !host.endsWith("." + cookieDomain)) return;
    }

    // --- Path ---
    let cookiePath: string;
    if (lastPath !== undefined && lastPath.charCodeAt(0) === 47) {
      cookiePath = lastPath;
    } else {
      cookiePath = defaultPath(requestPath);
    }

    // --- Expiry (Max-Age beats Expires regardless of order) ---
    let expiry: number | null = null;

    if (lastMaxAge !== undefined && /^-?[0-9]+$/.test(lastMaxAge)) {
      expiry = now + Number(lastMaxAge) * 1000;
    }

    if (expiry === null && lastExpires !== undefined) {
      const t = Date.parse(lastExpires);
      if (!Number.isNaN(t)) expiry = t;
    }

    // --- Store / replace / delete ---
    if (expiry !== null && now >= expiry) {
      // Expired now: remove any existing cookie with same identity
      const idx = cookies.findIndex(
        c => c.name === name && c.domain === cookieDomain && c.path === cookiePath,
      );
      if (idx !== -1) cookies.splice(idx, 1);
      return;
    }

    const idx = cookies.findIndex(
      c => c.name === name && c.domain === cookieDomain && c.path === cookiePath,
    );
    if (idx !== -1) {
      const c = cookies[idx]!;
      c.value = value;
      c.secure = secure;
      c.expiry = expiry;
      c.hostOnly = hostOnly;
      // creationTime and insertOrder are preserved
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
        insertOrder: orderCounter++,
      });
    }
  }

  function cookieHeader(url: string, now: number): string {
    const parsed = new URL(url);
    const host = parsed.hostname;
    const reqPath = parsed.pathname;
    const isSecureUrl = parsed.protocol === "https:";

    const matching: StoredCookie[] = [];

    for (const c of cookies) {
      if (c.expiry !== null && now >= c.expiry) continue;

      if (c.hostOnly) {
        if (host !== c.domain) continue;
      } else {
        if (host !== c.domain && !host.endsWith("." + c.domain)) continue;
      }

      if (!pathMatches(c.path, reqPath)) continue;

      if (c.secure && !isSecureUrl) continue;

      matching.push(c);
    }

    matching.sort((a, b) => {
      if (b.path.length !== a.path.length) return b.path.length - a.path.length;
      if (a.creationTime !== b.creationTime) return a.creationTime - b.creationTime;
      return a.insertOrder - b.insertOrder;
    });

    return matching.map(c => `${c.name}=${c.value}`).join("; ");
  }

  return { setCookie, cookieHeader };
}
