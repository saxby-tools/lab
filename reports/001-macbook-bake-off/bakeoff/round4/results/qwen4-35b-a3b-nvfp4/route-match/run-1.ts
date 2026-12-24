/**
 * A small path router for a plain HTTP server.
 *
 * `createRouter()` returns two operations:
 *
 * - `add(method, pattern, name)` registers a route. Anything the router cannot
 *   accept raises `RouteError`, and a raising `add` leaves the router unchanged.
 * - `match(method, path)` is total: it never throws. It answers with the
 *   winning route, a "method not allowed" listing, or "not found".
 */

/** Raised for an invalid method, an invalid pattern or a duplicate route. */
export class RouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteError";
  }
}

export type MatchResult =
  | { status: "found"; name: string; params: Record<string, string> }
  | { status: "method-not-allowed"; allowed: string[] }
  | { status: "not-found" };

export interface Router {
  add(method: string, pattern: string, name: string): void;
  match(method: string, path: string): MatchResult;
}

/** One compiled segment of a pattern. */
type Segment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "optional"; name: string }
  | { kind: "wildcard"; name: string };

/** A registered route. */
interface Route {
  name: string;
  segments: readonly Segment[];
  /**
   * Identity used for duplicate detection: one signature per pattern the route
   * stands for (an optional tail stands for two). A signature is a positional
   * list of tokens; parameter and wildcard names never appear in one, so
   * `/users/:id` and `/users/:name` share a signature.
   */
  signatures: readonly (readonly string[])[];
  /** Registration index; only a last-resort tie-breaker. */
  order: number;
}

/** A route that matched a path, together with what it bound. */
interface Hit {
  route: Route;
  params: Record<string, string>;
  /** Specificity key: exactly one character per position, lower is stronger. */
  specificity: string;
}

/** One or more ASCII letters. */
const METHOD_RE = /^[A-Za-z]+$/;

/** An ASCII letter or `_`, then any number of letters, digits or `_`. */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Specificity of a segment kind: static beats param beats wildcard. */
const STATIC = "0";
const PARAM = "1";
const WILDCARD = "2";

/** Joins the per-position specificity characters. */
const SEPARATOR = ".";

/** Signature tokens; the NUL keeps static text unambiguous. */
const STATIC_TOKEN = "s\u0000";
const PARAM_TOKEN = "p";
const WILDCARD_TOKEN = "w";

/**
 * Compile a pattern into segments.
 *
 * @throws {RouteError} when the pattern is malformed or repeats a name.
 */
function parsePattern(pattern: string): readonly Segment[] {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) {
    throw new RouteError(`pattern must start with "/": ${JSON.stringify(pattern)}`);
  }
  if (pattern === "/") {
    return []; // the root has no segments
  }
  const segments: Segment[] = [];
  const names = new Set<string>();
  for (const part of pattern.slice(1).split("/")) {
    if (part === "") {
      throw new RouteError(
        `pattern has an empty segment: ${JSON.stringify(pattern)}`,
      );
    }
    const marker = part.charAt(0);
    if (marker !== ":" && marker !== "*") {
      segments.push({ kind: "static", text: part });
      continue;
    }
    const optional = marker === ":" && part.endsWith("?");
    const name = optional ? part.slice(1, -1) : part.slice(1);
    if (!NAME_RE.test(name)) {
      throw new RouteError(
        `invalid segment ${JSON.stringify(part)} in pattern ${JSON.stringify(pattern)}`,
      );
    }
    if (names.has(name)) {
      throw new RouteError(
        `name ${JSON.stringify(name)} is used twice in pattern ${JSON.stringify(pattern)}`,
      );
    }
    names.add(name);
    if (marker === "*") {
      segments.push({ kind: "wildcard", name });
    } else {
      segments.push(
        optional ? { kind: "optional", name } : { kind: "param", name },
      );
    }
  }
  // Only the final segment may be optional or a wildcard.
  for (const segment of segments.slice(0, -1)) {
    if (segment.kind === "optional" || segment.kind === "wildcard") {
      throw new RouteError(
        `${segment.kind} must be the last segment of ${JSON.stringify(pattern)}`,
      );
    }
  }
  return segments;
}

function tokenFor(segment: Segment): string {
  switch (segment.kind) {
    case "static":
      return STATIC_TOKEN + segment.text;
    case "param":
    case "optional":
      return PARAM_TOKEN;
    case "wildcard":
      return WILDCARD_TOKEN;
  }
}

/** Every signature the pattern stands for; an optional tail stands for two. */
function signatureList(segments: readonly Segment[]): string[][] {
  const full = segments.map(tokenFor);
  const last = segments.length > 0
    ? segments[segments.length - 1]
    : undefined;
  if (last !== undefined && last.kind === "optional") {
    return [full, full.slice(0, -1)];
  }
  return [full];
}

function sameSignature(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((token, i) => token === b[i]);
}

/**
 * Read a request path as decoded segments, or `null` when it cannot be read.
 *
 * `/` is the root, one trailing slash is dropped, and each segment is decoded
 * on its own so that `%2F` never splits a segment.
 */
function parsePath(path: string): string[] | null {
  if (typeof path !== "string") return null;
  if (path === "/") return [];
  if (!path.startsWith("/")) return null;
  const body = path.endsWith("/") ? path.slice(1, -1) : path.slice(1);
  const decoded: string[] = [];
  for (const part of body.split("/")) {
    if (part === "") return null; // `//`, `/a//b` and `/a//` never match
    try {
      decoded.push(decodeURIComponent(part));
    } catch {
      return null; // `%zz` cannot be decoded
    }
  }
  return decoded;
}

/** Match one route against already-decoded path segments. */
function matchRoute(
  route: Route,
  path: readonly string[],
): Hit | null {
  const params: Record<string, string> = {};
  const specificity: string[] = [];
  let at = 0;
  for (const segment of route.segments) {
    if (segment.kind === "wildcard") {
      // A wildcard is always last and takes one or more segments.
      if (at >= path.length) return null;
      params[segment.name] = path.slice(at).join("/");
      specificity.push(WILDCARD);
      return { route, params, specificity: specificity.join(SEPARATOR) };
    }
    const value = path[at]; // undefined once the path is exhausted
    if (value === undefined) {
      // Only an optional tail may be missing; it binds nothing.
      if (segment.kind !== "optional") return null;
      return { route, params, specificity: specificity.join(SEPARATOR) };
    }
    if (segment.kind === "static") {
      if (segment.text !== value) return null;
      specificity.push(STATIC);
    } else {
      specificity.push(PARAM);
      params[segment.name] = value;
    }
    at += 1;
  }
  // The whole path must be consumed.
  if (at !== path.length) return null;
  return { route, params, specificity: specificity.join(SEPARATOR) };
}

/** `true` when `a` is the more specific of two candidates. */
function beats(a: Hit, b: Hit): boolean {
  if (a.specificity !== b.specificity) return a.specificity < b.specificity;
  return a.route.order < b.route.order;
}

/** The strongest candidate of `method` for the path, if any. */
function bestFor(
  routes: ReadonlyMap<string, Route[]>,
  method: string,
  path: readonly string[],
): Hit | null {
  const list = routes.get(method);
  if (list === undefined) return null;
  let winner: Hit | null = null;
  for (const route of list) {
    const hit = matchRoute(route, path);
    if (hit === null) continue;
    if (winner === null || beats(hit, winner)) winner = hit;
  }
  return winner;
}

export function createRouter(): Router {
  /** Upper-cased method -> its routes, in registration order. */
  const routes = new Map<string, Route[]>();
  let order = 0;

  function add(method: string, pattern: string, name: string): void {
    if (typeof method !== "string" || !METHOD_RE.test(method)) {
      throw new RouteError(`invalid method: ${JSON.stringify(method)}`);
    }
    // Everything is validated before anything is stored, so a failure here
    // leaves the router untouched.
    const key = method.toUpperCase();
    const segments = parsePattern(pattern);
    const signatures = signatureList(segments);
    const existing = routes.get(key) ?? [];
    for (const other of existing) {
      for (const signature of signatures) {
        for (const theirs of other.signatures) {
          if (sameSignature(signature, theirs)) {
            throw new RouteError(
              `duplicate route: ${key} ${JSON.stringify(pattern)}`,
            );
          }
        }
      }
    }
    existing.push({ name, segments, signatures, order: order++ });
    routes.set(key, existing);
  }

  function match(method: string, path: string): MatchResult {
    const segments = parsePath(path);
    if (segments === null) return { status: "not-found" };

    const wanted = typeof method === "string" ? method.toUpperCase() : "";

    // 1. A route registered for the requested method.
    const exact = bestFor(routes, wanted, segments);
    if (exact !== null) {
      return { status: "found", name: exact.route.name, params: exact.params };
    }

    // 2. HEAD may fall back to the GET routes when there is no HEAD route.
    if (wanted === "HEAD") {
      const asGet = bestFor(routes, "GET", segments);
      if (asGet !== null) {
        return { status: "found", name: asGet.route.name, params: asGet.params };
      }
    }

    // 3. Other methods cover the path: report them.
    const allowed = new Set<string>();
    for (const [key, list] of routes) {
      for (const route of list) {
        if (matchRoute(route, segments) !== null) allowed.add(key);
      }
    }
    if (allowed.size === 0) return { status: "not-found" };
    if (allowed.has("GET")) allowed.add("HEAD");
    return { status: "method-not-allowed", allowed: [...allowed].sort() };
  }

  return { add, match };
}
