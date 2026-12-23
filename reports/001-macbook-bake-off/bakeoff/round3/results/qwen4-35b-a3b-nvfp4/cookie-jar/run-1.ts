/**
 * A cookie store for an HTTP client.
 *
 * `createJar()` returns an independent jar: cookies stored in one jar are
 * never visible to another.
 */

export interface CookieJar {
  /** Store the cookie carried by a `Set-Cookie` response header. */
  setCookie(header: string, requestUrl: string, now: number): void;
  /** The `Cookie` header to send to `url`, or `""` when there is nothing to send. */
  cookieHeader(url: string, now: number): string;
}

/** A cookie as held by the jar. */
interface Cookie {
  name: string;
  value: string;
  /** The domain the cookie is sent to; the exact host when `hostOnly`. */
  domain: string;
  path: string;
  /** Host-only cookies are sent to `domain` alone. */
  hostOnly: boolean;
  secure: boolean;
  /** Expired once `now >= expiresAt`; `undefined` means no expiry time. */
  expiresAt: number | undefined;
  /** When the stored cookie was created, in epoch milliseconds. */
  createdAt: number;
  /** Insertion order, used to break ties between equal creation times. */
  order: number;
}

/** The fields of a `Set-Cookie` header, before the request URL is consulted. */
interface ParsedSetCookie {
  name: string;
  value: string;
  /** `undefined` means no usable `Domain` attribute. */
  domain: string | undefined;
  /** `undefined` means no usable `Path` attribute. */
  path: string | undefined;
  secure: boolean;
  /** Raw `Expires` value; `undefined` when the attribute is absent. */
  expires: string | undefined;
  /** Raw `Max-Age` value, known to be well formed; `undefined` otherwise. */
  maxAge: string | undefined;
}

/** An optional `-` followed by one or more ASCII digits. */
const MAX_AGE_PATTERN = /^-?[0-9]+$/;

const SPACE = 32;
const TAB = 9;

/** Remove spaces and tabs from both ends of `text`. */
function trim(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text.charCodeAt(start) === SPACE || text.charCodeAt(start) === TAB)) {
    start += 1;
  }
  while (end > start && (text.charCodeAt(end - 1) === SPACE || text.charCodeAt(end - 1) === TAB)) {
    end -= 1;
  }
  return text.slice(start, end);
}

/**
 * Split a header into its pair and its attributes.
 *
 * Returns `null` when the header must be ignored: no `=` in the pair, or an
 * empty name. Later appearances of an attribute overwrite earlier ones.
 */
function parseSetCookie(header: string): ParsedSetCookie | null {
  const semicolon = header.indexOf(";");
  const pair = semicolon < 0 ? header : header.slice(0, semicolon);
  const equals = pair.indexOf("=");
  if (equals < 0) return null;
  const name = trim(pair.slice(0, equals));
  if (name === "") return null;

  const parsed: ParsedSetCookie = {
    name,
    value: trim(pair.slice(equals + 1)),
    domain: undefined,
    path: undefined,
    secure: false,
    expires: undefined,
    maxAge: undefined,
  };

  const attributes = semicolon < 0 ? [] : header.slice(semicolon + 1).split(";");
  for (const attribute of attributes) {
    const sep = attribute.indexOf("=");
    const label = trim(sep < 0 ? attribute : attribute.slice(0, sep)).toLowerCase();
    const value = trim(sep < 0 ? "" : attribute.slice(sep + 1));
    switch (label) {
      case "domain": {
        const stripped = value.startsWith(".") ? value.slice(1) : value;
        parsed.domain = stripped === "" ? undefined : stripped;
        break;
      }
      case "path":
        parsed.path = value.startsWith("/") ? value : undefined;
        break;
      case "expires":
        parsed.expires = value;
        break;
      case "max-age":
        parsed.maxAge = MAX_AGE_PATTERN.test(value) ? value : undefined;
        break;
      case "secure":
        parsed.secure = true;
        break;
      case "httponly":
        break;
      default:
        break;
    }
  }
  return parsed;
}

/** The default path of a request path: `/`, or the path up to its last `/`. */
function defaultPath(requestPath: string): string {
  const last = requestPath.lastIndexOf("/");
  if (requestPath.indexOf("/") === last) return "/";
  return last <= 0 ? "/" : requestPath.slice(0, last);
}

/** Does a cookie of path `cookiePath` apply to request path `requestPath`? */
function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.charAt(cookiePath.length) === "/";
}

/** Does a cookie of domain `domain` apply to `host`? */
function domainMatches(cookie: Cookie, host: string): boolean {
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith("." + cookie.domain);
}

/** Two cookies share an identity when their names, domains and paths match. */
function identityKey(name: string, domain: string, path: string): string {
  return JSON.stringify([name, domain, path]);
}

/** Longest paths first, then oldest, then earliest stored. */
function compareCookies(a: Cookie, b: Cookie): number {
  if (a.path.length !== b.path.length) return b.path.length - a.path.length;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.order - b.order;
}

export function createJar(): CookieJar {
  const cookies = new Map<string, Cookie>();
  let nextOrder = 0;

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const parsed = parseSetCookie(header);
      if (parsed === null) return;

      const url = new URL(requestUrl);
      const host = url.hostname.toLowerCase();
      const urlSecure = url.protocol === "https:";

      if (parsed.secure && !urlSecure) return;
      if (parsed.name.startsWith("__Secure-") && !parsed.secure) return;
      if (parsed.name.startsWith("__Host-")) {
        if (!parsed.secure || parsed.domain !== undefined || parsed.path !== "/") return;
      }

      let domain: string;
      let hostOnly: boolean;
      if (parsed.domain === undefined) {
        domain = host;
        hostOnly = true;
      } else {
        domain = parsed.domain;
        hostOnly = false;
        if (host !== domain && !host.endsWith("." + domain)) return;
      }
      const path = parsed.path ?? defaultPath(url.pathname);

      let expiresAt: number | undefined;
      if (parsed.maxAge !== undefined) {
        // A usable Max-Age always beats Expires.
        expiresAt = now + Number(parsed.maxAge) * 1000;
      } else if (parsed.expires !== undefined) {
        const at = Date.parse(parsed.expires);
        if (!Number.isNaN(at)) expiresAt = at;
      }

      const key = identityKey(parsed.name, domain, path);
      const existing = cookies.get(key);
      const existingIsLive =
        existing !== undefined && !(existing.expiresAt !== undefined && now >= existing.expiresAt);

      if (expiresAt !== undefined && now >= expiresAt) {
        // Already expired at `now`: drop the stored cookie, store nothing.
        cookies.delete(key);
        return;
      }

      if (existingIsLive && existing !== undefined) {
        // Replace it, keeping its creation time and its position in the order.
        existing.value = parsed.value;
        existing.domain = domain;
        existing.path = path;
        existing.hostOnly = hostOnly;
        existing.secure = parsed.secure;
        existing.expiresAt = expiresAt;
        return;
      }

      cookies.set(key, {
        name: parsed.name,
        value: parsed.value,
        domain,
        path,
        hostOnly,
        secure: parsed.secure,
        expiresAt,
        createdAt: now,
        order: nextOrder,
      });
      nextOrder += 1;
    },

    cookieHeader(url: string, now: number): string {
      const target = new URL(url);
      const host = target.hostname.toLowerCase();
      const targetSecure = target.protocol === "https:";
      const requestPath = target.pathname;

      const matching: Cookie[] = [];
      for (const [key, cookie] of cookies) {
        if (cookie.expiresAt !== undefined && now >= cookie.expiresAt) {
          cookies.delete(key);
          continue;
        }
        if (!domainMatches(cookie, host)) continue;
        if (!pathMatches(cookie.path, requestPath)) continue;
        if (cookie.secure && !targetSecure) continue;
        matching.push(cookie);
      }

      matching.sort(compareCookies);
      let out = "";
      for (const cookie of matching) {
        out += (out === "" ? "" : "; ") + cookie.name + "=" + cookie.value;
      }
      return out;
    },
  };
}
