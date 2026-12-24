/**
 * A cookie store for an HTTP client.
 *
 * `setCookie` folds one `Set-Cookie` header into the jar, `cookieHeader`
 * builds the `Cookie` header for a later request. Every rule below follows
 * the task specification.
 */

export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

/** A cookie exactly as the jar keeps it. */
interface StoredCookie {
  name: string;
  value: string;
  /** Lower-cased domain the cookie is sent to. */
  domain: string;
  /** True when the header carried no (effective) Domain attribute. */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  /** Expiry in milliseconds since the epoch, or null when there is none. */
  expires: number | null;
  createdAt: number;
  /** Insertion counter; only ever used to break sorting ties. */
  order: number;
}

/** Attributes the table knows about, already lower-cased. */
const KNOWN_ATTRIBUTES: ReadonlySet<string> = new Set([
  "domain",
  "path",
  "expires",
  "max-age",
  "secure",
  "httponly",
]);

const SECURE_PREFIX = "__Secure-";
const HOST_PREFIX = "__Host-";

/** Optional `-` followed by one or more ASCII digits. */
const MAX_AGE = /^-?\d+$/;
const LEADING_DOT = /^\./;
const SP = " \t";

/** Remove spaces and tabs from both ends. */
function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && SP.includes(text[start] as string)) start++;
  while (end > start && SP.includes(text[end - 1] as string)) end--;
  return text.slice(start, end);
}

interface Pair {
  name: string;
  value: string;
}

/** Split `name=value` at the first `=`; null when there is no `=` or an empty name. */
function parsePair(section: string): Pair | null {
  const eq = section.indexOf("=");
  if (eq === -1) return null;
  const name = trim(section.slice(0, eq));
  if (name === "") return null;
  return { name, value: trim(section.slice(eq + 1)) };
}

/**
 * Read every attribute after the first section. Names are lower-cased, unknown
 * and empty ones are dropped, and for a repeated name only the last value stays.
 */
function parseAttributes(sections: string[]): Map<string, string> {
  const attributes = new Map<string, string>();
  for (let i = 1; i < sections.length; i++) {
    const section = trim(sections[i] as string);
    if (section === "") continue;
    const eq = section.indexOf("=");
    const name = (eq === -1 ? section : trim(section.slice(0, eq))).toLowerCase();
    const value = eq === -1 ? "" : trim(section.slice(eq + 1));
    if (name === "" || !KNOWN_ATTRIBUTES.has(name)) continue;
    attributes.set(name, value);
  }
  return attributes;
}

/** The directory of the request path, per the default-path rule. */
function defaultPath(pathname: string): string {
  const last = pathname.lastIndexOf("/");
  // No slash, or a single leading one: the whole path is already `/`.
  if (last <= 0) return "/";
  return pathname.slice(0, last);
}

/** True when `host` is `domain` or sits under it as a sub-domain. */
function domainAccepts(domain: string, host: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** True when the cookie's path applies to the request path. */
function pathMatches(cookiePath: string, pathname: string): boolean {
  if (!pathname.startsWith(cookiePath)) return false;
  if (pathname === cookiePath) return true;
  if (cookiePath.endsWith("/")) return true;
  return pathname[cookiePath.length] === "/";
}

/** A valid Max-Age beats a valid Expires, whichever came first in the header. */
function expiryOf(attributes: Map<string, string>, now: number): number | null {
  const maxAge = attributes.get("max-age");
  if (maxAge !== undefined && MAX_AGE.test(maxAge)) {
    return now + Number(maxAge) * 1000;
  }
  const expires = attributes.get("expires");
  if (expires !== undefined) {
    const time = Date.parse(expires);
    if (!Number.isNaN(time)) return time;
  }
  return null;
}

function identityKey(name: string, domain: string, path: string): string {
  return `${name}\u0000${domain}\u0000${path}`;
}

function isExpired(cookie: StoredCookie, now: number): boolean {
  return cookie.expires !== null && now >= cookie.expires;
}

export function createJar(): CookieJar {
  const cookies = new Map<string, StoredCookie>();
  let inserted = 0;

  /** Expired cookies act as if they were absent, so drop them from storage. */
  function dropExpired(now: number): void {
    for (const [id, cookie] of cookies) {
      if (isExpired(cookie, now)) cookies.delete(id);
    }
  }

  function setCookie(header: string, requestUrl: string, now: number): void {
    const request = new URL(requestUrl);
    const sections = header.split(";");

    // Step 1: the cookie pair. A bad pair leaves the jar untouched.
    const pair = parsePair(sections[0] ?? "");
    if (pair === null) return;

    const attributes = parseAttributes(sections);
    const host = request.hostname.toLowerCase();
    const requestPath = request.pathname;
    const requestIsSecure = request.protocol === "https:";

    // An empty Domain value counts as no Domain attribute at all.
    const rawDomain = attributes.get("domain") ?? "";
    const domain = rawDomain === "" ? null : rawDomain.toLowerCase().replace(LEADING_DOT, "");

    // A Path only counts when it starts with `/`.
    const rawPath = attributes.get("path");
    const path = rawPath !== undefined && rawPath.startsWith("/") ? rawPath : defaultPath(requestPath);

    const secure = attributes.has("secure");

    // Secure cookies over insecure requests.
    if (secure && !requestIsSecure) return;
    // Name prefixes are case-sensitive.
    if (pair.name.startsWith(SECURE_PREFIX) && !secure) return;
    if (
      pair.name.startsWith(HOST_PREFIX) &&
      (!secure || domain !== null || rawPath !== "/")
    ) return;
    // The request host must lie inside the given domain.
    if (domain !== null && !domainAccepts(domain, host)) return;

    const expires = expiryOf(attributes, now);
    const hostOnly = domain === null;
    const cookieDomain = hostOnly ? host : domain;

    dropExpired(now);

    const id = identityKey(pair.name, cookieDomain, path);

    // Already expired: delete the stored twin and keep nothing.
    if (expires !== null && now >= expires) {
      cookies.delete(id);
      return;
    }

    const existing = cookies.get(id);
    if (existing !== undefined) {
      // Replace everything except the creation time (and the insertion order).
      existing.value = pair.value;
      existing.domain = cookieDomain;
      existing.hostOnly = hostOnly;
      existing.path = path;
      existing.secure = secure;
      existing.expires = expires;
      return;
    }

    cookies.set(id, {
      name: pair.name,
      value: pair.value,
      domain: cookieDomain,
      hostOnly,
      path,
      secure,
      expires,
      createdAt: now,
      order: inserted++,
    });
  }

  function cookieHeader(url: string, now: number): string {
    const request = new URL(url);
    const host = request.hostname.toLowerCase();
    const requestPath = request.pathname;
    const requestIsSecure = request.protocol === "https:";

    dropExpired(now);

    const matching: StoredCookie[] = [];
    for (const cookie of cookies.values()) {
      if (isExpired(cookie, now)) continue;
      if (cookie.hostOnly ? host !== cookie.domain : !domainAccepts(cookie.domain, host)) continue;
      if (!pathMatches(cookie.path, requestPath)) continue;
      if (cookie.secure && !requestIsSecure) continue;
      matching.push(cookie);
    }

    matching.sort((a, b) => {
      if (a.path.length !== b.path.length) return b.path.length - a.path.length;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.order - b.order;
    });

    let header = "";
    for (const cookie of matching) {
      if (header !== "") header += "; ";
      header += `${cookie.name}=${cookie.value}`;
    }
    return header;
  }

  return { setCookie, cookieHeader };
}
