/**
 * A small path router for an HTTP server.
 *
 * Routes are registered with a method, a pattern and a name.  `match` answers
 * a request with either the winning route, a "method not allowed" result or a
 * "not found" result.
 */

/** Raised by `add` for an invalid or duplicate route. */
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

/** One or more ASCII letters. */
const METHOD_RE = /^[A-Za-z]+$/;
/** ASCII letter or `_`, then any number of ASCII letters, digits or `_`. */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The kinds of pattern segment. */
type Kind = "static" | "param" | "optional" | "wildcard";

interface Segment {
  kind: Kind;
  /** Literal text for a static segment, otherwise the parameter name. */
  text: string;
}

/** A stored route; its segments never hold an `optional` parameter. */
interface Route {
  /** Upper-case method. */
  method: string;
  segments: Segment[];
  name: string;
}

interface Candidate {
  route: Route;
  params: Record<string, string>;
}

/** Specificity of a segment kind: static beats param beats wildcard. */
function rankOf(kind: Kind): number {
  if (kind === "static") return 0;
  if (kind === "wildcard") return 2;
  return 1; // param, optional
}

/**
 * Validate a pattern and split it into segments.
 *
 * `/` is the root and has no segments; anything else must start with `/` and
 * carry one or more non-empty segments.  Throws `RouteError` on anything the
 * grammar rejects.
 */
function parse(pattern: string): Segment[] {
  if (typeof pattern !== "string" || pattern.charAt(0) !== "/") {
    throw new RouteError(`pattern must start with "/": ${String(pattern)}`);
  }
  if (pattern === "/") return [];

  const parts = pattern.slice(1).split("/");
  const segments: Segment[] = [];
  const used = new Set<string>();

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part === "") {
      throw new RouteError(`empty segment in pattern: ${pattern}`);
    }

    const marker = part.charAt(0);
    if (marker !== ":" && marker !== "*") {
      segments.push({ kind: "static", text: part });
      continue;
    }

    const wildcard = marker === "*";
    let name = part.slice(1);
    let kind: Kind = wildcard ? "wildcard" : "param";
    if (!wildcard && name.endsWith("?")) {
      kind = "optional";
      name = name.slice(0, -1);
    }
    if (!NAME_RE.test(name)) {
      throw new RouteError(`invalid parameter name in pattern: ${pattern}`);
    }
    if (kind !== "param" && i !== parts.length - 1) {
      throw new RouteError(
        `optional parameters and wildcards must come last: ${pattern}`,
      );
    }
    if (used.has(name)) {
      throw new RouteError(`duplicate parameter name in pattern: ${pattern}`);
    }
    used.add(name);
    segments.push({ kind, text: name });
  }

  return segments;
}

/**
 * Every shape a parsed pattern can take: an optional parameter stands for two
 * routes, one without that segment and one with it as a plain parameter.
 */
function expand(segments: Segment[]): Segment[][] {
  const last = segments[segments.length - 1];
  if (last === undefined || last.kind !== "optional") return [segments];
  const head = segments.slice(0, -1);
  return [head, head.concat([{ kind: "param", text: last.text }])];
}

/**
 * Identity used for duplicate detection: the method, the number of segments,
 * the kind of each segment and the text of each static segment.  Parameter
 * names do not count.
 */
function routeKey(method: string, segments: Segment[]): string {
  const shape = segments.map((s) =>
    s.kind === "static" ? ["static", s.text] : [s.kind]
  );
  return JSON.stringify([method, shape]);
}

/**
 * Read a request path into decoded segments, or `null` when it is not a
 * readable path at all.
 *
 * `/` is the root; any other path must start with `/`, may drop a single
 * trailing slash, and must not hold empty segments.  Segments are decoded one
 * by one, after splitting, so `%2F` never splits.
 */
function readPath(path: string): string[] | null {
  if (typeof path !== "string") return null;
  if (path === "/") return [];
  if (!path.startsWith("/")) return null;

  const body = path.endsWith("/") ? path.slice(0, -1).slice(1) : path.slice(1);
  if (body === "") return null; // only "/" once the trailing slash is dropped

  const segments: string[] = [];
  for (const part of body.split("/")) {
    if (part === "") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return null;
    }
    segments.push(decoded);
  }
  return segments;
}

/**
 * Store a parameter as an own property; `Object.defineProperty` keeps a
 * parameter literally named `__proto__` from touching the prototype.
 */
function assign(
  params: Record<string, string>,
  name: string,
  value: string,
): void {
  Object.defineProperty(params, name, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** The parameters of `segments` against `path`, or `null` if it does not match. */
function capture(
  segments: Segment[],
  path: string[],
): Record<string, string> | null {
  const params: Record<string, string> = {};

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (segment.kind === "wildcard") {
      // One or more segments left, and the wildcard is always last.
      if (i >= path.length) return null;
      assign(params, segment.text, path.slice(i).join("/"));
      return params;
    }
    if (i >= path.length) return null;
    if (segment.kind === "static") {
      if (path[i] !== segment.text) return null;
    } else {
      assign(params, segment.text, path[i]!);
    }
  }

  return path.length === segments.length ? params : null;
}

/** True when `a` is more specific than `b`. */
function moreSpecific(a: Segment[], b: Segment[]): boolean {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i += 1) {
    const ra = rankOf(a[i]!.kind);
    const rb = rankOf(b[i]!.kind);
    if (ra !== rb) return ra < rb;
  }
  return a.length < b.length;
}

export function createRouter(): Router {
  const routes: Route[] = [];
  const keys = new Set<string>();

  return {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_RE.test(method)) {
        throw new RouteError(`method must be ASCII letters: ${String(method)}`);
      }

      const segments = parse(pattern);
      const upper = method.toUpperCase();
      const shapes = expand(segments);
      const newKeys = shapes.map((s) => routeKey(upper, s));

      // Reject the whole route before touching the router state.
      for (const key of newKeys) {
        if (keys.has(key)) {
          throw new RouteError(`${upper} ${pattern} is already registered`);
        }
      }

      for (const shape of shapes) {
        routes.push({ method: upper, segments: shape, name });
      }
      for (const key of newKeys) keys.add(key);
    },

    match(method: string, path: string): MatchResult {
      // Methods ignore case; an unusable method simply matches nothing.
      const wanted = typeof method === "string" && METHOD_RE.test(method)
        ? method.toUpperCase()
        : method;

      const segments = readPath(path);
      if (segments === null) return { status: "not-found" };

      const same: Candidate[] = [];
      const gets: Candidate[] = [];
      const present = new Set<string>();

      for (const route of routes) {
        const params = capture(route.segments, segments);
        if (params === null) continue;
        present.add(route.method);
        const candidate = { route, params };
        if (route.method === wanted) same.push(candidate);
        if (route.method === "GET") gets.push(candidate);
      }

      // 1. a route of the requested method, 2. HEAD falls back to GET.
      const chosen = same.length > 0 ? same : wanted === "HEAD" ? gets : [];
      if (chosen.length > 0) {
        let best = chosen[0]!;
        for (const candidate of chosen) {
          if (moreSpecific(candidate.route.segments, best.route.segments)) {
            best = candidate;
          }
        }
        return {
          status: "found",
          name: best.route.name,
          params: best.params,
        };
      }

      if (present.size === 0) return { status: "not-found" };

      const allowed = new Set(present);
      if (allowed.has("GET")) allowed.add("HEAD");
      return {
        status: "method-not-allowed",
        allowed: Array.from(allowed).sort(),
      };
    },
  };
}
