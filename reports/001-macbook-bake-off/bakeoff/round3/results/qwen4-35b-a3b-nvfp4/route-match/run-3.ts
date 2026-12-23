/**
 * A tiny, dependency-free path router.
 *
 * Routes are registered with `add(method, pattern, name)` and resolved with
 * `match(method, path)`. The router keeps only the routes it is given; every
 * failure to describe a route is reported by `add` throwing `RouteError`, and
 * `match` never throws.
 */

/** Raised for every invalid or duplicated `add` call. */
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

/** A pattern segment, after an optional parameter has been expanded away. */
interface Segment {
  kind: "static" | "param" | "wildcard";
  /** Literal text of a static segment; "" for the other kinds. */
  text: string;
  /** Name of a param or wildcard segment; "" for a static segment. */
  name: string;
}

interface Route {
  segments: Segment[];
  name: string;
  /**
   * Registration order. Duplicate checking makes a tie between two routes of
   * the same method unreachable; this only keeps that tie deterministic.
   */
  order: number;
}

/** One or more ASCII letters, compared case insensitively. */
const METHOD_RE = /^[A-Za-z]+$/;
/** An ASCII letter or `_`, then any number of letters, digits or `_`. */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const RANK_STATIC = 0;
const RANK_PARAM = 1;
const RANK_WILDCARD = 2;

function rankOf(segment: Segment): number {
  if (segment.kind === "static") return RANK_STATIC;
  if (segment.kind === "param") return RANK_PARAM;
  return RANK_WILDCARD;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function quote(value: string): string {
  return JSON.stringify(value);
}

/**
 * Parse a pattern into the shapes it stands for: one shape, or two when the
 * last segment is an optional parameter (`/docs/:page?` is `/docs` plus
 * `/docs/:page`).
 */
function parsePattern(pattern: string): Segment[][] {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) {
    throw new RouteError("pattern must start with '/': " + quote(String(pattern)));
  }
  // The root: no segments at all.
  if (pattern === "/") {
    return [[]];
  }

  const parts = pattern.split("/").slice(1);
  const segments: Segment[] = [];
  const names = new Set<string>();
  let optionalIndex = -1;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "") {
      throw new RouteError("pattern has an empty segment: " + quote(pattern));
    }

    const isLast = i === parts.length - 1;
    const marker = part.charAt(0);

    if (marker === ":" || marker === "*") {
      const body = part.slice(1);
      let optional = false;
      let name = body;
      if (marker === ":" && name.endsWith("?")) {
        optional = true;
        name = name.slice(0, -1);
      }
      if (!NAME_RE.test(name)) {
        throw new RouteError(
          "invalid " + (marker === ":" ? "parameter" : "wildcard") +
            " in pattern " + quote(pattern),
        );
      }
      if (marker === ":" && optional && !isLast) {
        throw new RouteError(
          "optional parameter must be the last segment of " + quote(pattern),
        );
      }
      if (marker === "*" && !isLast) {
        throw new RouteError(
          "wildcard must be the last segment of " + quote(pattern),
        );
      }
      if (names.has(name)) {
        throw new RouteError(
          "duplicate name '" + name + "' in pattern " + quote(pattern),
        );
      }
      names.add(name);

      if (marker === ":") {
        if (optional) optionalIndex = segments.length;
        segments.push({ kind: "param", text: "", name });
      } else {
        segments.push({ kind: "wildcard", text: "", name });
      }
      continue;
    }

    segments.push({ kind: "static", text: part, name: "" });
  }

  if (optionalIndex === -1) {
    return [segments];
  }
  return [segments.slice(0, optionalIndex), segments];
}

/**
 * Identity of a route for duplicate checking: method, segment count, segment
 * kinds, and static text. Parameter and wildcard names are ignored.
 */
function shapeKey(method: string, segments: Segment[]): string {
  return method + "\u0000" +
    JSON.stringify(segments.map((s) => [s.kind, s.text]));
}

/**
 * Split a request path into decoded segments, or `null` when the path is
 * unreadable: not rooted, carrying an empty segment, or carrying a segment
 * that cannot be percent-decoded.
 */
function readPath(path: string): string[] | null {
  if (typeof path !== "string" || !path.startsWith("/")) {
    return null;
  }
  const parts = path.split("/").slice(1);
  // A single final slash is dropped: `/users/` reads as `/users`.
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  const decoded: string[] = [];
  for (const part of parts) {
    if (part === "") {
      return null;
    }
    let value: string;
    try {
      value = decodeURIComponent(part);
    } catch {
      return null;
    }
    decoded.push(value);
  }
  return decoded;
}

/** Collect the params of a full match, or `null` when it does not match. */
function matches(
  segments: Segment[],
  pathSegments: string[],
): Record<string, string> | null {
  const params: Record<string, string> = {};
  let index = 0;
  for (const segment of segments) {
    // A param, static segment or wildcard all need a segment here.
    if (index >= pathSegments.length) {
      return null;
    }
    const value = pathSegments[index]!;
    if (segment.kind === "wildcard") {
      params[segment.name] = pathSegments.slice(index).join("/");
      return params;
    }
    if (segment.kind === "static") {
      if (segment.text !== value) {
        return null;
      }
    } else {
      params[segment.name] = value;
    }
    index++;
  }
  return segments.length === pathSegments.length ? params : null;
}

/** True when route `a` is more specific than route `b`. */
function wins(a: Route, b: Route): boolean {
  const shared = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < shared; i++) {
    const rankA = rankOf(a.segments[i]!);
    const rankB = rankOf(b.segments[i]!);
    if (rankA !== rankB) {
      return rankA < rankB;
    }
  }
  if (a.name !== b.name) {
    return compareStrings(a.name, b.name) < 0;
  }
  return a.order < b.order;
}

export function createRouter(): Router {
  const routesByMethod = new Map<string, Route[]>();
  const registered = new Set<string>();
  let nextOrder = 0;

  /** The most specific route of `entries` that matches, with its params. */
  function bestFor(
    entries: Route[] | undefined,
    pathSegments: string[],
  ): { route: Route; params: Record<string, string> } | null {
    if (entries === undefined) {
      return null;
    }
    let best: { route: Route; params: Record<string, string> } | null = null;
    for (const route of entries) {
      const params = matches(route.segments, pathSegments);
      if (params === null) {
        continue;
      }
      if (best === null || wins(route, best.route)) {
        best = { route, params };
      }
    }
    return best;
  }

  function add(method: string, pattern: string, name: string): void {
    if (typeof method !== "string" || !METHOD_RE.test(method)) {
      throw new RouteError("invalid method: " + JSON.stringify(method));
    }
    const upper = method.toUpperCase();
    // Parse and check everything first, so a throw leaves the router intact.
    const shapes = parsePattern(pattern);
    const keys: string[] = [];
    for (const shape of shapes) {
      const key = shapeKey(upper, shape);
      if (registered.has(key)) {
        throw new RouteError(
          "route already added: " + upper + " " + JSON.stringify(pattern),
        );
      }
      keys.push(key);
    }

    for (let i = 0; i < shapes.length; i++) {
      let list = routesByMethod.get(upper);
      if (list === undefined) {
        list = [];
        routesByMethod.set(upper, list);
      }
      list.push({ segments: shapes[i]!, name, order: nextOrder++ });
      registered.add(keys[i]!);
    }
  }

  function match(method: string, path: string): MatchResult {
    const pathSegments = readPath(path);
    if (pathSegments === null) {
      return { status: "not-found" };
    }
    const upper = typeof method === "string" ? method.toUpperCase() : "";

    const exact = bestFor(routesByMethod.get(upper), pathSegments);
    if (exact !== null) {
      return { status: "found", name: exact.route.name, params: exact.params };
    }

    if (upper === "HEAD") {
      const asGet = bestFor(routesByMethod.get("GET"), pathSegments);
      if (asGet !== null) {
        return { status: "found", name: asGet.route.name, params: asGet.params };
      }
    }

    const allowed: string[] = [];
    for (const [other, entries] of routesByMethod) {
      if (other === upper) {
        continue;
      }
      if (bestFor(entries, pathSegments) !== null) {
        allowed.push(other);
      }
    }
    if (allowed.length === 0) {
      return { status: "not-found" };
    }
    if (allowed.includes("GET") && !allowed.includes("HEAD")) {
      allowed.push("HEAD");
    }
    allowed.sort(compareStrings);
    return { status: "method-not-allowed", allowed };
  }

  return { add, match };
}
