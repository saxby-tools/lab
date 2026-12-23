/**
 * The cookie store of an HTTP client.
 *
 * `createJar()` builds a jar that records `Set-Cookie` headers as responses
 * arrive and renders the `Cookie` header of later requests. Every jar keeps
 * its own state and is independent of every other jar.
 */

export interface CookieJar {
  /**
   * Records one `Set-Cookie` header carried by the response of `requestUrl`,
   * at time `now`. Headers the rules reject leave the jar untouched.
   */
  setCookie(header: string, requestUrl: string, now: number): void;
  /**
   * The `Cookie` header for a request to `url` at time `now`, or `""` when no
   * stored cookie applies.
   */
  cookieHeader(url: string, now: number): string;
}

/** A cookie as remembered by the jar. */
interface StoredCookie {
  readonly name: string;
  value: string;
  readonly domain: string;
  /** True when the cookie came without a `Domain` attribute. */
  hostOnly: boolean;
  readonly path: string;
  secure: boolean;
  /** Epoch milliseconds, or `undefined` for a cookie without an expiry time. */
  expiry: number | undefined;
  /** Epoch milliseconds at which this identity was first stored. */
  readonly createdAt: number;
}

/** The only characters "trim" removes. */
const LEADING_BLANK = /^[ \t]+/;
const TRAILING_BLANK = /[ \t]+$/;
const LEADING_DOT = /^\./;
/** An optional `-` followed by one or more ASCII digits. */
const MAX_AGE = /^-?[0-9]+$/;

/** Removes spaces and tabs from both ends of `text`. */
function trim(text: string): string {
  return text.replace(LEADING_BLANK, "").replace(TRAILING_BLANK, "");
}

/** The parts of a URL the jar looks at. */
interface Url {
  readonly host: string;
  readonly path: string;
  readonly secure: boolean;
}

function readUrl(url: string): Url {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    path: parsed.pathname,
    secure: parsed.protocol === "https:",
  };
}

/** Splits `text` at its first `=`, or null when it holds none. */
function splitPair(text: string): [string, string] | null {
  const at = text.indexOf("=");
  if (at < 0) return null;
  return [text.slice(0, at), text.slice(at + 1)];
}

/**
 * The attributes of a header, keyed by lower-cased attribute name. A name seen
 * more than once keeps only its last appearance. Empty parts are skipped.
 */
function readAttributes(parts: string[]): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const part of parts) {
    const text = trim(part);
    if (text === "") continue;
    const pair = splitPair(text);
    attributes.set(
      trim(pair === null ? text : pair[0]).toLowerCase(),
      pair === null ? "" : trim(pair[1]),
    );
  }
  return attributes;
}

/** The path a cookie without a `Path` attribute takes from `requestPath`. */
function defaultPath(requestPath: string): string {
  const lastSlash = requestPath.lastIndexOf("/");
  // A path holding a single `/` keeps that `/` as its default path.
  if (lastSlash === requestPath.indexOf("/")) return "/";
  return requestPath.slice(0, lastSlash);
}

function domainMatches(cookie: StoredCookie, host: string): boolean {
  if (cookie.hostOnly) return host === cookie.domain;
  return host === cookie.domain || host.endsWith(`.${cookie.domain}`);
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") ||
    requestPath.charAt(cookiePath.length) === "/";
}

function identityKey(name: string, domain: string, path: string): string {
  return JSON.stringify([name, domain, path]);
}

export function createJar(): CookieJar {
  const cookies = new Map<string, StoredCookie>();

  function setCookie(header: string, requestUrl: string, now: number): void {
    const parts = header.split(";");

    // The cookie pair: name and value around its first `=`.
    const pair = splitPair(parts[0] ?? "");
    if (pair === null) return;
    const name = trim(pair[0]);
    if (name === "") return;
    const value = trim(pair[1]);

    const from = readUrl(requestUrl);
    const attributes = readAttributes(parts.slice(1));

    const domainValue = attributes.get("domain");
    const domain = domainValue === undefined || domainValue === ""
      ? undefined
      : domainValue.toLowerCase().replace(LEADING_DOT, "");

    const pathValue = attributes.get("path");
    const path = pathValue !== undefined && pathValue.startsWith("/")
      ? pathValue
      : undefined;

    const maxAgeValue = attributes.get("max-age");
    const maxAge = maxAgeValue !== undefined && MAX_AGE.test(maxAgeValue)
      ? Number(maxAgeValue)
      : undefined;

    const expires = Date.parse(attributes.get("expires") ?? "");
    const expiryFromExpires = Number.isNaN(expires) ? undefined : expires;

    const secure = attributes.has("secure");

    // Everything from here on can only reject the whole header.
    if (secure && !from.secure) return;
    if (name.startsWith("__Secure-") && !secure) return;
    if (
      name.startsWith("__Host-") &&
      (!secure || domain !== undefined || path !== "/")
    ) return;

    let cookieDomain: string;
    let hostOnly: boolean;
    if (domain === undefined) {
      cookieDomain = from.host;
      hostOnly = true;
    } else {
      if (from.host !== domain && !from.host.endsWith(`.${domain}`)) return;
      cookieDomain = domain;
      hostOnly = false;
    }

    const cookiePath = path ?? defaultPath(from.path);
    // A `Max-Age` that was not skipped beats `Expires`.
    const expiry =
      maxAge !== undefined ? now + maxAge * 1000 : expiryFromExpires;
    const key = identityKey(name, cookieDomain, cookiePath);

    // Already expired: the header only ever removes a stored cookie.
    if (expiry !== undefined && now >= expiry) {
      cookies.delete(key);
      return;
    }

    const existing = cookies.get(key);
    if (
      existing !== undefined &&
      (existing.expiry === undefined || now < existing.expiry)
    ) {
      // Same identity: replace everything but the creation time, and keep the
      // slot the cookie was first stored in.
      existing.value = value;
      existing.secure = secure;
      existing.expiry = expiry;
      existing.hostOnly = hostOnly;
      return;
    }

    // An expired cookie of this identity acts as if it were absent, so this is
    // a new cookie: it is stored now and gets the newest position.
    cookies.delete(key);
    cookies.set(key, {
      name,
      value,
      domain: cookieDomain,
      hostOnly,
      path: cookiePath,
      secure,
      expiry,
      createdAt: now,
    });
  }

  function cookieHeader(url: string, now: number): string {
    const to = readUrl(url);
    const sendable: StoredCookie[] = [];
    for (const cookie of cookies.values()) {
      if (cookie.expiry !== undefined && now >= cookie.expiry) continue;
      if (!domainMatches(cookie, to.host)) continue;
      if (!pathMatches(cookie.path, to.path)) continue;
      if (cookie.secure && !to.secure) continue;
      sendable.push(cookie);
    }
    // `sort` is stable, so cookies that tie keep the order they were first
    // stored in.
    sendable.sort((a, b) =>
      b.path.length - a.path.length || a.createdAt - b.createdAt
    );
    return sendable.map((cookie) => `${cookie.name}=${cookie.value}`).join(
      "; ",
    );
  }

  return { setCookie, cookieHeader };
}
