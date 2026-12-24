/**
 * A small, self-contained path router.
 *
 * Routes are registered with `add(method, pattern, name)` and resolved per
 * request with `match(method, path)`. This module imports nothing.
 */

/** Thrown by `Router.add` for an invalid or conflicting route. */
export class RouteError extends Error {
  constructor(message?: string) {
    super(message ?? "Invalid route");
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

/** One or more ASCII letters. */
const METHOD_RE = /^[A-Za-z]+$/;
/** ASCII letter or `_`, then ASCII letters, digits or `_`. */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A pattern segment as written, keeping the optional marker. */
type WrittenSegment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "optional"; name: string }
  | { kind: "wildcard"; name: string };

/** A pattern segment with optional params already resolved into plain params. */
type Segment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

/** Lower is more specific. */
const SPECIFICITY: Record<Segment["kind"], number> = {
  static: 0,
  param: 1,
  wildcard: 2,
};

interface Route {
  name: string;
  segments: Segment[];
}

interface Candidate {
  route: Route;
  params: Record<string, string>;
}

/* -------------------------------------------------------------------------- */
/* pattern handling                                                            */
/* -------------------------------------------------------------------------- */

function normalizeMethod(method: string): string {
  if (!METHOD_RE.test(method)) {
    throw new RouteError(`invalid method: ${JSON.stringify(method)}`);
  }
  return method.toUpperCase();
}

/**
 * Split a pattern into its written segments, validating it on the way.
 * Throws a `RouteError` for anything the router does not accept.
 */
function parsePattern(pattern: string): WrittenSegment[] {
  if (!pattern.startsWith("/")) {
    throw new RouteError(`pattern must start with "/": ${JSON.stringify(pattern)}`);
  }
  if (pattern === "/") return [];

  const parts = pattern.slice(1).split("/");
  const written: WrittenSegment[] = [];
  const used = new Set<string>();

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];

    if (part === "") {
      throw new RouteError(`pattern has an empty segment: ${JSON.stringify(pattern)}`);
    }

    const marker = part[0];
    if (marker !== ":" && marker !== "*") {
      written.push({ kind: "static", text: part });
      continue;
    }

    const isLast = i === parts.length - 1;
    const isWildcard = marker === "*";
    let body = part.slice(1);
    let kind: "param" | "optional" | "wildcard";

    if (isWildcard) {
      kind = "wildcard";
    } else if (body.endsWith("?")) {
      kind = "optional";
      body = body.slice(0, -1);
    } else {
      kind = "param";
    }

    if (!NAME_RE.test(body)) {
      throw new RouteError(`invalid parameter name in pattern: ${JSON.stringify(part)}`);
    }
    if (!isLast && kind !== "param") {
      throw new RouteError(
        `optional parameter and wildcard must be the last segment: ${JSON.stringify(pattern)}`,
      );
    }
    if (used.has(body)) {
      throw new RouteError(`duplicate parameter name "${body}" in pattern`);
    }
    used.add(body);

    if (kind === "wildcard") written.push({ kind: "wildcard", name: body });
    else if (kind === "optional") written.push({ kind: "optional", name: body });
    else written.push({ kind: "param", name: body });
  }

  return written;
}

/**
 * Turn the written segments into the compiled patterns the router stores.
 * A trailing optional param yields two patterns: one without it, one with it
 * as a plain param.
 */
function compilePatterns(written: WrittenSegment[]): Segment[][] {
  const compiled: Segment[] = [];

  for (const segment of written) {
    switch (segment.kind) {
      case "static":
        compiled.push({ kind: "static", text: segment.text });
        break;
      case "param":
        compiled.push({ kind: "param", name: segment.name });
        break;
      case "optional":
        compiled.push({ kind: "param", name: segment.name });
        break;
      case "wildcard":
        compiled.push({ kind: "wildcard", name: segment.name });
        break;
    }
  }

  const last = written[written.length - 1];
  if (last !== undefined && last.kind === "optional") {
    return [compiled.slice(0, -1), compiled];
  }
  return [compiled];
}

/**
 * Two patterns are the same route when they have the same number of segments
 * and the same kind at every position, static text included. Parameter and
 * wildcard names are ignored.
 */
function isSameShape(a: readonly Segment[], b: readonly Segment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (x.kind !== y.kind) return false;
    if (x.kind === "static" && y.kind === "static" && x.text !== y.text) return false;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* path handling                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Read a request path into decoded segments, or `null` when the path is not
 * readable: a missing leading slash, an empty segment, or an undecodable one.
 */
function readSegments(path: string): string[] | null {
  if (path === "/") return [];
  if (path.length === 0 || path[0] !== "/") return null;

  // One trailing slash is dropped, so "/users/" reads as "/users".
  const body = path.endsWith("/") ? path.slice(0, -1) : path;

  // Splitting happens before decoding, so "%2F" never separates segments.
  const parts = body.slice(1).split("/");
  const segments: string[] = [];

  for (const part of parts) {
    if (part === "") return null;
    try {
      segments.push(decodeURIComponent(part));
    } catch {
      return null;
    }
  }

  return segments;
}

/**
 * Collect the params of one compiled pattern against decoded segments, or
 * `null` when the pattern does not cover the whole path.
 */
function collectParams(
  pattern: readonly Segment[],
  segments: readonly string[],
): Record<string, string> | null {
  const params: Record<string, string> = {};

  for (let i = 0; i < pattern.length; i += 1) {
    const segment = pattern[i];

    if (segment.kind === "wildcard") {
      if (i >= segments.length) return null;
      params[segment.name] = segments.slice(i).join("/");
      return params;
    }

    if (i >= segments.length) return null;

    if (segment.kind === "param") {
      params[segment.name] = segments[i];
    } else if (segment.text !== segments[i]) {
      return null;
    }
  }

  return pattern.length === segments.length ? params : null;
}

/* -------------------------------------------------------------------------- */
/* route choice                                                                */
/* -------------------------------------------------------------------------- */

/** Negative when `a` is more specific than `b`. */
function compareSpecificity(a: readonly Segment[], b: readonly Segment[]): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const difference = SPECIFICITY[a[i].kind] - SPECIFICITY[b[i].kind];
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function mostSpecific(candidates: readonly Candidate[]): Candidate {
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (compareSpecificity(candidates[i].route.segments, best.route.segments) < 0) {
      best = candidates[i];
    }
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* router                                                                      */
/* -------------------------------------------------------------------------- */

class PathRouter implements Router {
  #routes = new Map<string, Route[]>();

  add(method: string, pattern: string, name: string): void {
    const key = normalizeMethod(method);
    const variants = compilePatterns(parsePattern(pattern));
    const existing = this.#routes.get(key) ?? [];

    // Validate every variant before touching the router: a rejected route
    // leaves nothing behind.
    for (const variant of variants) {
      for (const route of existing) {
        if (isSameShape(route.segments, variant)) {
          throw new RouteError(
            `duplicate ${key} route for pattern ${JSON.stringify(pattern)}`,
          );
        }
      }
    }

    let routes = this.#routes.get(key);
    if (routes === undefined) {
      routes = [];
      this.#routes.set(key, routes);
    }
    for (const segments of variants) {
      routes.push({ name, segments });
    }
  }

  match(method: string, path: string): MatchResult {
    const segments = readSegments(path);
    if (segments === null) return { status: "not-found" };

    const wanted = method.toUpperCase();
    const candidates = new Map<string, Candidate[]>();

    for (const [key, routes] of this.#routes) {
      for (const route of routes) {
        const params = collectParams(route.segments, segments);
        if (params === null) continue;
        let list = candidates.get(key);
        if (list === undefined) {
          list = [];
          candidates.set(key, list);
        }
        list.push({ route, params });
      }
    }

    const exact = candidates.get(wanted);
    if (exact !== undefined && exact.length > 0) {
      const best = mostSpecific(exact);
      return { status: "found", name: best.route.name, params: best.params };
    }

    if (wanted === "HEAD") {
      const get = candidates.get("GET");
      if (get !== undefined && get.length > 0) {
        const best = mostSpecific(get);
        return { status: "found", name: best.route.name, params: best.params };
      }
    }

    if (candidates.size === 0) return { status: "not-found" };

    const allowed = [...candidates.keys()];
    if (allowed.includes("GET") && !allowed.includes("HEAD")) allowed.push("HEAD");
    allowed.sort();

    return { status: "method-not-allowed", allowed };
  }
}

export function createRouter(): Router {
  return new PathRouter();
}
