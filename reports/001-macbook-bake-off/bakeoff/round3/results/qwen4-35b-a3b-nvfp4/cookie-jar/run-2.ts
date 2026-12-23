/**
 * The cookie store of an HTTP client.
 *
 * A jar collects `Set-Cookie` headers as responses arrive and builds the
 * `Cookie` header of the requests that come after them.
 */

export interface CookieJar {
  /**
   * Stores the cookie of one `Set-Cookie` header, carried by the response of
   * the request to `requestUrl`. A header the rules reject leaves the jar
   * untouched.
   *
   * @param now - the current time, in milliseconds since the epoch.
   */
  setCookie(header: string, requestUrl: string, now: number): void;

  /**
   * The `Cookie` header of a request to `url`: every stored cookie that
   * applies to it, or `""` when none does.
   *
   * @param now - the current time, in milliseconds since the epoch.
   */
  cookieHeader(url: string, now: number): string;
}

/** A cookie as the jar keeps it. */
interface StoredCookie {
  name: string;
  value: string;
  /** The domain the cookie is sent to; the exact host for host-only cookies. */
  domain: string;
  path: string;
  secure: boolean;
  /** `true` when the header carried no usable `Domain` attribute. */
  hostOnly: boolean;
  /** Expiry in milliseconds, `undefined` when the cookie never expires. */
  expires: number | undefined;
  /** When the cookie was first stored. */
  createdAt: number;
  /** Storage order; it only breaks ordering ties. */
  order: number;
}

/** What one `Set-Cookie` header says, before the rules about the request URL. */
interface ParsedHeader {
  name: string;
  value: string;
  /** `Domain`, lower cased and without one leading "."; `null` when there is none. */
  domain: string | null;
  /** `Path` when it starts with "/"; `null` when there is none. */
  path: string | null;
  /** Whether the header carried `Secure`. Its value is not looked at. */
  secure: boolean;
  /** Expiry in milliseconds; `undefined` when neither Max-Age nor Expires applies. */
  expires: number | undefined;
}

/** A run of spaces and tabs at the start of a string. */
const LEADING_BLANK = /^[ \t]+/;

/** A run of spaces and tabs at the end of a string. */
const TRAILING_BLANK = /[ \t]+$/;

/** An optional "-" followed by one or more ASCII digits. */
const MAX_AGE = /^-?[0-9]+$/;

/** Removes spaces and tabs from both ends of `text`. */
function trim(text: string): string {
  return text.replace(LEADING_BLANK, "").replace(TRAILING_BLANK, "");
}

/**
 * Splits one `Set-Cookie` header into its cookie pair and its attributes.
 * Returns `null` when the pair is missing or nameless, which means the whole
 * header has to be ignored.
 *
 * A `Max-Age` that is not skipped wins over `Expires`; `now` is only needed to
 * turn `Max-Age` into an instant.
 */
function parseHeader(header: string, now: number): ParsedHeader | null {
  const parts = header.split(";");
  const pair = parts[0] ?? "";
  const separator = pair.indexOf("=");
  if (separator === -1) return null;

  const name = trim(pair.slice(0, separator));
  if (name === "") return null;
  const value = trim(pair.slice(separator + 1));

  let domain: string | null = null;
  let path: string | null = null;
  let secure = false;
  let expires: string | null = null;
  let maxAge: string | null = null;

  for (const part of parts.slice(1)) {
    const at = part.indexOf("=");
    const attributeName = trim(at === -1 ? part : part.slice(0, at)).toLowerCase();
    const attributeValue = at === -1 ? "" : trim(part.slice(at + 1));
    // Unlisted attributes, and parts with no name at all, fall through.
    switch (attributeName) {
      case "domain":
        domain = attributeValue;
        break;
      case "path":
        path = attributeValue;
        break;
      case "expires":
        expires = attributeValue;
        break;
      case "max-age":
        maxAge = attributeValue;
        break;
      case "secure":
        secure = true;
        break;
      case "httponly":
      default:
        break;
    }
  }

  // Only the last appearance of an attribute survives, which is what the
  // assignments above already leave behind.
  const cookieDomain =
    domain === null || domain === "" ? null : domain.toLowerCase().replace(/^\./, "");
  const cookiePath = path !== null && path.startsWith("/") ? path : null;

  let expiry: number | undefined;
  if (maxAge !== null && MAX_AGE.test(maxAge)) {
    expiry = now + Number(maxAge) * 1000;
  } else if (expires !== null) {
    const parsed = Date.parse(expires);
    if (!Number.isNaN(parsed)) expiry = parsed;
  }

  return { name, value, domain: cookieDomain, path: cookiePath, secure, expires: expiry };
}

/** The path a cookie gets when the header carries no usable `Path`. */
function defaultPath(pathname: string): string {
  const lastSlash = pathname.lastIndexOf("/");
  if (lastSlash <= 0) return "/";
  return pathname.slice(0, lastSlash);
}

/** Whether a cookie whose path is `cookiePath` is sent to `pathname`. */
function pathMatches(cookiePath: string, pathname: string): boolean {
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || pathname[cookiePath.length] === "/";
}

/** Whether the domain rule of `cookie` accepts `host`. */
function domainAccepts(cookie: StoredCookie, host: string): boolean {
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

/** The storage key of a cookie: its name, domain and path together. */
function identity(name: string, domain: string, path: string): string {
  return JSON.stringify([name, domain, path]);
}

/** Longer paths first, then earlier creation time, then earlier storage. */
function compareForHeader(a: StoredCookie, b: StoredCookie): number {
  if (a.path.length !== b.path.length) return b.path.length - a.path.length;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.order < b.order ? -1 : 1;
}

class Jar implements CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();
  private order = 0;

  setCookie(header: string, requestUrl: string, now: number): void {
    const url = new URL(requestUrl);
    const parsed = parseHeader(header, now);
    if (parsed === null) return;

    const host = url.hostname;
    const isSecureUrl = url.protocol === "https:";

    // A Secure cookie may only be stored from a secure request.
    if (parsed.secure && !isSecureUrl) return;
    // Name prefixes are decided before anything is stored, and are case
    // sensitive: `__host-x` is an ordinary name.
    if (parsed.name.startsWith("__Secure-") && !parsed.secure) return;
    if (
      parsed.name.startsWith("__Host-") &&
      (!parsed.secure || parsed.domain !== null || parsed.path !== "/")
    ) return;

    let domain: string;
    let hostOnly: boolean;
    if (parsed.domain === null) {
      domain = host;
      hostOnly = true;
    } else {
      domain = parsed.domain;
      if (host !== domain && !host.endsWith(`.${domain}`)) return;
      hostOnly = false;
    }

    const path = parsed.path ?? defaultPath(url.pathname);

    // An expired cookie is absent, so it can be overwritten but not replaced.
    this.dropExpired(now);

    const key = identity(parsed.name, domain, path);
    const stored = this.cookies.get(key);
    const expires = parsed.expires;

    if (expires !== undefined && now >= expires) {
      // The header deletes the cookie, or asks for nothing to be stored.
      this.cookies.delete(key);
      return;
    }
    if (stored !== undefined) {
      // Identity parts stay; everything else comes from the new cookie, and so
      // does its place in the storage order, while the creation time stays old.
      stored.value = parsed.value;
      stored.secure = parsed.secure;
      stored.hostOnly = hostOnly;
      stored.expires = expires;
      return;
    }
    this.cookies.set(key, {
      name: parsed.name,
      value: parsed.value,
      domain,
      path,
      secure: parsed.secure,
      hostOnly,
      expires,
      createdAt: now,
      order: this.order++,
    });
  }

  cookieHeader(url: string, now: number): string {
    const target = new URL(url);
    this.dropExpired(now);

    const host = target.hostname;
    const pathname = target.pathname;
    const isSecureUrl = target.protocol === "https:";

    const sent: StoredCookie[] = [];
    for (const cookie of this.cookies.values()) {
      if (!domainAccepts(cookie, host)) continue;
      if (!pathMatches(cookie.path, pathname)) continue;
      if (cookie.secure && !isSecureUrl) continue;
      sent.push(cookie);
    }

    sent.sort(compareForHeader);
    return sent.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }

  /** Forgets every stored cookie that has reached its expiry time. */
  private dropExpired(now: number): void {
    for (const [key, cookie] of this.cookies) {
      if (cookie.expires !== undefined && now >= cookie.expires) {
        this.cookies.delete(key);
      }
    }
  }
}

/** Creates a jar of its own, holding cookies no other jar can see. */
export function createJar(): CookieJar {
  return new Jar();
}
