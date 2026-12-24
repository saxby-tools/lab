/**
 * A cookie jar for an HTTP client.
 *
 * `setCookie` ingests one `Set-Cookie` header together with the URL of the
 * response that carried it; `cookieHeader` builds the `Cookie` header for a
 * request about to be made. Every jar returned by `createJar()` is private to
 * itself.
 */

export interface CookieJar {
  setCookie(header: string, requestUrl: string, now: number): void;
  cookieHeader(url: string, now: number): string;
}

/** Only spaces and tabs count as whitespace here, not the full JS set. */
const LEADING_SPACES_AND_TABS = /^[ \t]+/;
const TRAILING_SPACES_AND_TABS = /[ \t]+$/;

/** Optional `-` followed by one or more ASCII digits. */
const MAX_AGE_VALUE = /^-?[0-9]+$/;

const SECURE_PREFIX = "__Secure-";
const HOST_PREFIX = "__Host-";

const ATTRIBUTE_DOMAIN = "domain";
const ATTRIBUTE_PATH = "path";
const ATTRIBUTE_EXPIRES = "expires";
const ATTRIBUTE_MAX_AGE = "max-age";
const ATTRIBUTE_SECURE = "secure";

interface ParsedUrl {
  host: string;
  path: string;
  secure: boolean;
}

interface ParsedCookieHeader {
  name: string;
  value: string;
  /** `null` when there is no effective `Domain` attribute. */
  domain: string | null;
  /** The `Path` value when it is usable as a path, i.e. it starts with `/`. */
  path: string | null;
  /** The `Path` value whenever the attribute appeared, usable or not. */
  pathAttribute: string | null;
  secure: boolean;
  /** Parsed `Expires`, if the attribute appeared and parsed. */
  expires: number | null;
  /** Parsed `Max-Age` in seconds, if the attribute appeared and was valid. */
  maxAge: number | null;
}

interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  /** True when the cookie came without a `Domain` attribute. */
  hostOnly: boolean;
  path: string;
  secure: boolean;
  /** Absolute expiry time in ms, or `null` when the cookie never expires. */
  expires: number | null;
  createdAt: number;
  /** Monotonic counter: the moment this identity was first stored. */
  order: number;
}

function trimSpacesAndTabs(value: string): string {
  return value
    .replace(TRAILING_SPACES_AND_TABS, "")
    .replace(LEADING_SPACES_AND_TABS, "");
}

function parseUrl(input: string): ParsedUrl | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return {
    host: url.hostname.toLowerCase(),
    path: url.pathname,
    secure: url.protocol === "https:",
  };
}

function parseCookieHeader(header: string): ParsedCookieHeader | null {
  const parts = header.split(";");

  // 1. The cookie pair.
  const pair = parts.length > 0 ? parts[0]! : "";
  const separator = pair.indexOf("=");
  if (separator < 0) return null;
  const name = trimSpacesAndTabs(pair.slice(0, separator));
  if (name === "") return null;
  // The value is kept as is; it may be empty and may hold more `=` signs.
  const value = trimSpacesAndTabs(pair.slice(separator + 1));

  // 2. Attributes: last appearance of a name wins, empty parts are skipped,
  //    unknown names are ignored (they are never looked up below).
  const attributes = new Map<string, string>();
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]!;
    if (trimSpacesAndTabs(part) === "") continue;
    const equals = part.indexOf("=");
    const rawName = equals < 0 ? part : part.slice(0, equals);
    const rawValue = equals < 0 ? "" : part.slice(equals + 1);
    const attributeName = trimSpacesAndTabs(rawName).toLowerCase();
    if (attributeName === "") continue;
    attributes.set(attributeName, trimSpacesAndTabs(rawValue));
  }

  let domain: string | null = null;
  const domainAttribute = attributes.get(ATTRIBUTE_DOMAIN);
  if (domainAttribute !== undefined && domainAttribute !== "") {
    domain = domainAttribute.toLowerCase().replace(/^\./, "");
  }

  const pathAttribute = attributes.get(ATTRIBUTE_PATH) ?? null;
  let path: string | null = null;
  if (pathAttribute !== null && pathAttribute.startsWith("/")) {
    path = pathAttribute;
  }

  let expires: number | null = null;
  const expiresAttribute = attributes.get(ATTRIBUTE_EXPIRES);
  if (expiresAttribute !== undefined) {
    const parsed = Date.parse(expiresAttribute);
    if (!Number.isNaN(parsed)) expires = parsed;
  }

  let maxAge: number | null = null;
  const maxAgeAttribute = attributes.get(ATTRIBUTE_MAX_AGE);
  if (maxAgeAttribute !== undefined && MAX_AGE_VALUE.test(maxAgeAttribute)) {
    maxAge = Number(maxAgeAttribute);
  }

  // `HttpOnly` is accepted and changes nothing here.
  return {
    name,
    value,
    domain,
    path,
    pathAttribute,
    secure: attributes.has(ATTRIBUTE_SECURE),
    expires,
    maxAge,
  };
}

/** The path a cookie gets when the request carried no usable `Path`. */
function defaultPath(requestPath: string): string {
  const lastSlash = requestPath.lastIndexOf("/");
  // Only one `/` (or none) in the request path.
  if (requestPath.indexOf("/") === lastSlash) return "/";
  return requestPath.slice(0, lastSlash);
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

function domainAccepts(cookie: StoredCookie, host: string): boolean {
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

function isExpired(cookie: StoredCookie, now: number): boolean {
  return cookie.expires !== null && now >= cookie.expires;
}

function compareForHeader(a: StoredCookie, b: StoredCookie): number {
  if (b.path.length !== a.path.length) return b.path.length - a.path.length;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.order - b.order;
}

export function createJar(): CookieJar {
  // Identity is name + domain + path, so a plain key is enough. `Map` keeps
  // insertion order, but the explicit `order` field is what the rules use.
  const cookies = new Map<string, StoredCookie>();
  let insertions = 0;

  function identity(name: string, domain: string, path: string): string {
    return JSON.stringify([name, domain, path]);
  }

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const parsed = parseCookieHeader(header);
      if (parsed === null) return; // the jar does not change at all

      const request = parseUrl(requestUrl);
      if (request === null) return;

      let domain: string;
      let hostOnly: boolean;
      if (parsed.domain === null) {
        domain = request.host;
        hostOnly = true;
      } else {
        domain = parsed.domain;
        hostOnly = false;
        const host = request.host;
        if (host !== domain && !host.endsWith(`.${domain}`)) return;
      }

      // A `Secure` cookie from an insecure response is ignored, and so are the
      // `__Secure-` and `__Host-` prefixes when their conditions are unmet.
      if (parsed.secure && !request.secure) return;
      if (parsed.name.startsWith(SECURE_PREFIX) && !parsed.secure) return;
      if (parsed.name.startsWith(HOST_PREFIX)) {
        const wellFormed = parsed.secure &&
          parsed.domain === null &&
          parsed.pathAttribute === "/" &&
          parsed.path === "/";
        if (!wellFormed) return;
      }

      const path = parsed.path !== null ? parsed.path : defaultPath(request.path);

      // A valid `Max-Age` beats `Expires`.
      let expires: number | null = null;
      if (parsed.maxAge !== null) expires = now + parsed.maxAge * 1000;
      else if (parsed.expires !== null) expires = parsed.expires;

      const id = identity(parsed.name, domain, path);
      const previous = cookies.get(id);

      // Already expired at `now`: remove the stored twin and store nothing.
      if (expires !== null && now >= expires) {
        cookies.delete(id);
        return;
      }

      if (previous !== undefined && !isExpired(previous, now)) {
        // Replace, keeping the creation time (and its first-stored position).
        cookies.set(id, {
          name: parsed.name,
          value: parsed.value,
          domain,
          hostOnly,
          path,
          secure: parsed.secure,
          expires,
          createdAt: previous.createdAt,
          order: previous.order,
        });
        return;
      }

      if (previous !== undefined) cookies.delete(id);
      cookies.set(id, {
        name: parsed.name,
        value: parsed.value,
        domain,
        hostOnly,
        path,
        secure: parsed.secure,
        expires,
        createdAt: now,
        order: insertions++,
      });
    },

    cookieHeader(url: string, now: number): string {
      const request = parseUrl(url);
      if (request === null) return "";

      const sendable: StoredCookie[] = [];
      for (const cookie of cookies.values()) {
        if (isExpired(cookie, now)) continue;
        if (!domainAccepts(cookie, request.host)) continue;
        if (!pathMatches(cookie.path, request.path)) continue;
        if (cookie.secure && !request.secure) continue;
        sendable.push(cookie);
      }
      if (sendable.length === 0) return "";

      sendable.sort(compareForHeader);
      return sendable.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    },
  };
}
