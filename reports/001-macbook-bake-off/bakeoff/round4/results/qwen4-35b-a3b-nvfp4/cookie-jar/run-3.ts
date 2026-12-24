/**
 * The cookie store of an HTTP client.
 *
 * A jar is fed `Set-Cookie` headers as responses arrive and pays them back as a
 * `Cookie` header once a request goes out. The rules below are the client's own;
 * wherever they differ from the cookie RFCs, these win.
 */

/** A jar of cookies, entirely separate from every other jar. */
export interface CookieJar {
  /**
   * Store what one `Set-Cookie` header, carried by the response to
   * `requestUrl`, asks for. A header that breaks any rule changes nothing.
   */
  setCookie(header: string, requestUrl: string, now: number): void;

  /** Build the `Cookie` header for a request to `url`; `""` when there are none. */
  cookieHeader(url: string, now: number): string;
}

/** What a cookie is made of, before the jar dates it. */
interface Cookie {
  name: string;
  value: string;
  /** The host it is sent to, plus — unless host-only — that host's children. */
  domain: string;
  path: string;
  /** True when only `domain` itself, and not its children, get the cookie. */
  hostOnly: boolean;
  secure: boolean;
  /** Expiry in milliseconds since the epoch, or `null` when there is none. */
  expiry: number | null;
}

/** A stored cookie: a cookie plus when the jar first saw it. */
interface Stored extends Cookie {
  /** When this identity was first stored, in milliseconds since the epoch. */
  createdAt: number;
  /** Storage counter, so cookies stored at one moment keep the order given. */
  storedAt: number;
}

/** A header's attributes, keyed by lower-cased name, last appearance only. */
type Attributes = Map<string, string>;

/** A readable `Set-Cookie` header: its cookie pair and its attributes. */
interface Header {
  name: string;
  value: string;
  attributes: Attributes;
}

const SECURE_PREFIX = "__Secure-";
const HOST_PREFIX = "__Host-";
/** An optional `-` followed by one or more ASCII digits. */
const MAX_AGE_VALUE = /^-?[0-9]+$/;

/** Remove spaces and tabs from both ends of `text`. */
function trim(text: string): string {
  return text.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
}

/** Is a cookie with this expiry gone by `now`? */
function isExpired(expiry: number | null, now: number): boolean {
  return expiry !== null && now >= expiry;
}

/** Does a cookie of this domain travel to `host`? */
function domainMatches(cookie: Cookie, host: string): boolean {
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

/** Does a cookie of path `path` travel to a request for `requestPath`? */
function pathMatches(path: string, requestPath: string): boolean {
  if (requestPath === path) return true;
  if (!requestPath.startsWith(path)) return false;
  return path.endsWith("/") || requestPath.charAt(path.length) === "/";
}

/** The default path of `requestPath`: its directory, or `/`. */
function defaultPath(requestPath: string): string {
  const last = requestPath.lastIndexOf("/");
  // A path holding a single "/", or none at all, has no directory of its own.
  if (last === requestPath.indexOf("/")) return "/";
  return requestPath.slice(0, last);
}

/**
 * Split a `Set-Cookie` header into its cookie pair and its attributes.
 * Returns `null` when the pair itself is unusable.
 */
function readHeader(header: string): Header | null {
  const [pair = "", ...attributes] = header.split(";");
  const equals = pair.indexOf("=");
  if (equals === -1) return null;
  const name = trim(pair.slice(0, equals));
  if (name === "") return null;

  const seen: Attributes = new Map();
  for (const part of attributes) {
    const attribute = trim(part);
    if (attribute === "") continue;
    const separator = attribute.indexOf("=");
    const key = (
      separator === -1 ? attribute : attribute.slice(0, separator)
    ).toLowerCase();
    seen.set(key, separator === -1 ? "" : trim(attribute.slice(separator + 1)));
  }
  return { name, value: trim(pair.slice(equals + 1)), attributes: seen };
}

/** The `Domain` value, or `null` when there is no usable `Domain` attribute. */
function domainAttribute(attributes: Attributes): string | null {
  const value = attributes.get("domain");
  if (value === undefined || value === "") return null;
  return value.toLowerCase().replace(/^\./, "");
}

/** The `Path` value, or `null` when there is no usable `Path` attribute. */
function pathAttribute(attributes: Attributes): string | null {
  const value = attributes.get("path");
  return value !== undefined && value.startsWith("/") ? value : null;
}

/** The header's expiry, or `null` when it carries none that works. */
function expiryAttribute(attributes: Attributes, now: number): number | null {
  const maxAge = attributes.get("max-age");
  if (maxAge !== undefined && MAX_AGE_VALUE.test(maxAge)) {
    return now + Number(maxAge) * 1000;
  }
  const expires = attributes.get("expires");
  if (expires === undefined) return null;
  const time = Date.parse(expires);
  return Number.isNaN(time) ? null : time;
}

export function createJar(): CookieJar {
  /** The stored cookies, keyed by the identity that replaces them. */
  const entries = new Map<string, Stored>();
  /** A counter that only ever grows; it dates every first storage. */
  let counter = 0;

  /** The jar key of a cookie: its name, domain and path, and nothing else. */
  function keyOf(cookie: Cookie): string {
    // The cookie format does not say what the three parts may hold, so the key
    // is built with JSON, which leaves no room for two cookies to collide.
    return JSON.stringify([cookie.name, cookie.domain, cookie.path]);
  }

  return {
    setCookie(header: string, requestUrl: string, now: number): void {
      const parsed = readHeader(header);
      if (parsed === null) return;

      const request = new URL(requestUrl);
      const host = request.hostname;
      const requestSecure = request.protocol === "https:";
      const secure = parsed.attributes.has("secure");

      // Rules that drop the whole header.
      if (secure && !requestSecure) return;
      const domain = domainAttribute(parsed.attributes);
      if (parsed.name.startsWith(SECURE_PREFIX) && !secure) return;
      if (parsed.name.startsWith(HOST_PREFIX)) {
        if (!secure || domain !== null || parsed.attributes.get("path") !== "/") {
          return;
        }
      }

      // A `Domain` names the request host or one of its parents; anything else
      // is out of reach. With no `Domain` the cookie stays with that host.
      let cookieDomain = host;
      let hostOnly = true;
      if (domain !== null) {
        if (host !== domain && !host.endsWith(`.${domain}`)) return;
        cookieDomain = domain;
        hostOnly = false;
      }

      const cookie: Cookie = {
        name: parsed.name,
        value: parsed.value,
        domain: cookieDomain,
        path: pathAttribute(parsed.attributes) ?? defaultPath(request.pathname),
        hostOnly,
        secure,
        expiry: expiryAttribute(parsed.attributes, now),
      };
      const key = keyOf(cookie);

      if (isExpired(cookie.expiry, now)) {
        // Already expired: all it can do is clear a cookie of that identity.
        entries.delete(key);
        return;
      }

      const previous = entries.get(key);
      entries.set(
        key,
        previous === undefined
          ? { ...cookie, createdAt: now, storedAt: counter++ }
          : {
            ...cookie,
            createdAt: previous.createdAt,
            storedAt: previous.storedAt,
          },
      );
    },

    cookieHeader(url: string, now: number): string {
      const request = new URL(url);
      const host = request.hostname;
      const path = request.pathname;
      const secure = request.protocol === "https:";

      const sendable: Stored[] = [];
      for (const stored of entries.values()) {
        if (isExpired(stored.expiry, now)) continue;
        if (!domainMatches(stored, host)) continue;
        if (!pathMatches(stored.path, path)) continue;
        if (stored.secure && !secure) continue;
        sendable.push(stored);
      }

      sendable.sort(
        (a, b) =>
          b.path.length - a.path.length ||
          a.createdAt - b.createdAt ||
          a.storedAt - b.storedAt,
      );

      return sendable.map((stored) => `${stored.name}=${stored.value}`).join("; ");
    },
  };
}
