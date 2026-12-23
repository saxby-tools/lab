/**
 * A small path router for an HTTP server.
 *
 * Routes are registered with `add(method, pattern, name)` and resolved for a
 * request with `match(method, path)`.
 */

/** Raised for invalid methods, invalid patterns and duplicate routes. */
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

/** A segment of a compiled route: the unit patterns are matched with. */
type Segment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

/** A segment as written in a pattern, before optional params are expanded. */
type PatternSegment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "optional"; name: string }
  | { kind: "wildcard"; name: string };

interface Route {
  /** Upper-cased method. */
  method: string;
  name: string;
  segments: Segment[];
}

/** A route that matched the whole path, plus the values it captured. */
interface Candidate {
  route: Route;
  params: Record<string, string>;
}

const METHOD_RE = /^[A-Za-z]+$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Specificity of a segment kind: a lower rank wins. */
const RANK: Record<Segment["kind"], number> = {
  static: 0,
  param: 1,
  wildcard: 2,
};

/** Parse one pattern segment, throwing `RouteError` when it is malformed. */
function parseChunk(chunk: string, pattern: string): PatternSegment {
  if (chunk === "") {
    throw new RouteError(`pattern "${pattern}" contains an empty segment`);
  }

  const marker = chunk.charAt(0);
  if (marker !== ":" && marker !== "*") {
    return { kind: "static", text: chunk };
  }

  let rest = chunk.slice(1);
  let optional = false;
  if (marker === ":" && rest.endsWith("?")) {
    optional = true;
    rest = rest.slice(0, -1);
  }
  if (!NAME_RE.test(rest)) {
    throw new RouteError(
      `segment "${chunk}" of pattern "${pattern}" is not a valid parameter name`,
    );
  }

  if (marker === "*") return { kind: "wildcard", name: rest };
  return optional ? { kind: "optional", name: rest } : { kind: "param", name: rest };
}

/** Split a pattern into its pattern segments, validating the whole shape. */
function parsePattern(pattern: string): PatternSegment[] {
  // "/" alone is the root pattern: it has no segments at all.
  const chunks = pattern === "/" ? [] : pattern.slice(1).split("/");
  const segments: PatternSegment[] = chunks.map((chunk) => parseChunk(chunk, pattern));

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if ((seg.kind === "optional" || seg.kind === "wildcard") && i !== segments.length - 1) {
      throw new RouteError(
        `optional param and wildcard must be the last segment of "${pattern}"`,
      );
    }
  }

  const seen = new Set<string>();
  for (const seg of segments) {
    if (seg.kind === "static") continue;
    if (seen.has(seg.name)) {
      throw new RouteError(`duplicate name "${seg.name}" in pattern "${pattern}"`);
    }
    seen.add(seg.name);
  }

  return segments;
}

function compile(seg: PatternSegment): Segment {
  if (seg.kind === "static") return { kind: "static", text: seg.text };
  if (seg.kind === "param") return { kind: "param", name: seg.name };
  if (seg.kind === "wildcard") return { kind: "wildcard", name: seg.name };
  // An optional param is only ever reached before expansion.
  return { kind: "param", name: seg.name };
}

/**
 * Turn a pattern into the set of routes it stands for. A trailing optional
 * param acts exactly like two patterns: one without the segment and one with
 * it as a plain param.
 */
function expand(segments: PatternSegment[]): Segment[][] {
  const last = segments[segments.length - 1];
  if (last !== undefined && last.kind === "optional") {
    const head = segments.slice(0, -1).map(compile);
    return [head, [...head, { kind: "param", name: last.name } as Segment]];
  }
  return [segments.map(compile)];
}

/** True when a route with this method and shape is already registered. */
function isDuplicate(
  routes: readonly Route[],
  method: string,
  segments: readonly Segment[],
): boolean {
  for (const route of routes) {
    if (route.method !== method) continue;
    if (route.segments.length !== segments.length) continue;

    let identical = true;
    for (let i = 0; i < segments.length; i++) {
      const a = route.segments[i];
      const b = segments[i];
      if (a.kind !== b.kind) {
        identical = false;
        break;
      }
      if (a.kind === "static" && b.kind === "static" && a.text !== b.text) {
        identical = false;
        break;
      }
    }
    if (identical) return true;
  }
  return false;
}

/**
 * Read a request path into decoded segments, or null when the path cannot be
 * read (missing leading slash, empty segment, undecodable segment).
 */
function readPath(path: string): string[] | null {
  if (typeof path !== "string") return null;
  if (path === "/") return [];
  if (!path.startsWith("/")) return null;

  // One trailing slash is not significant.
  const body = path.endsWith("/") ? path.slice(0, -1) : path;
  const raw = body.slice(1);
  // Splitting happens before decoding, so "%2F" never separates segments.
  const parts = raw.split("/");

  const decoded: string[] = [];
  for (const part of parts) {
    if (part === "") return null;
    try {
      decoded.push(decodeURIComponent(part));
    } catch {
      return null;
    }
  }
  return decoded;
}

/** Match a route against a path, returning its params or null. */
function run(segments: readonly Segment[], path: readonly string[]): Record<string, string> | null {
  const last = segments[segments.length - 1];

  if (last !== undefined && last.kind === "wildcard") {
    const head = segments.length - 1;
    // A wildcard covers one or more remaining segments.
    if (path.length <= head) return null;

    const params: Record<string, string> = {};
    for (let i = 0; i < head; i++) {
      const seg = segments[i];
      if (seg.kind === "static") {
        if (path[i] !== seg.text) return null;
      } else {
        params[seg.name] = path[i];
      }
    }
    params[last.name] = path.slice(head).join("/");
    return params;
  }

  if (path.length !== segments.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === "static") {
      if (path[i] !== seg.text) return null;
    } else {
      params[seg.name] = path[i];
    }
  }
  return params;
}

/** Order two routes by specificity: static beats param beats wildcard. */
function compare(a: readonly Segment[], b: readonly Segment[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const ra = RANK[a[i].kind];
    const rb = RANK[b[i].kind];
    if (ra !== rb) return ra - rb;
  }
  return 0;
}

/** The most specific candidate among equally matching ones. */
function best(candidates: readonly Candidate[]): Candidate {
  let winner = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (compare(candidates[i].route.segments, winner.route.segments) < 0) {
      winner = candidates[i];
    }
  }
  return winner;
}

export function createRouter(): Router {
  const routes: Route[] = [];

  return {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_RE.test(method)) {
        throw new RouteError(`invalid method: ${String(method)}`);
      }
      if (typeof pattern !== "string" || !pattern.startsWith("/")) {
        throw new RouteError(`pattern must start with "/": ${String(pattern)}`);
      }

      const upperMethod = method.toUpperCase();
      const added: Route[] = expand(parsePattern(pattern)).map((segments) => ({
        method: upperMethod,
        name,
        segments,
      }));

      // Every form of the pattern is checked before anything is stored, so a
      // failure leaves the router untouched.
      for (const route of added) {
        if (isDuplicate(routes, route.method, route.segments)) {
          throw new RouteError(`route already added: ${upperMethod} ${pattern}`);
        }
      }
      for (const route of added) routes.push(route);
    },

    match(method: string, path: string): MatchResult {
      const upperMethod = typeof method === "string" ? method.toUpperCase() : "";
      const pathSegments = readPath(path);
      if (pathSegments === null) return { status: "not-found" };

      const candidates: Candidate[] = [];
      for (const route of routes) {
        const params = run(route.segments, pathSegments);
        if (params !== null) candidates.push({ route, params });
      }
      if (candidates.length === 0) return { status: "not-found" };

      const exact = candidates.filter((c) => c.route.method === upperMethod);
      if (exact.length > 0) {
        const winner = best(exact);
        return { status: "found", name: winner.route.name, params: winner.params };
      }

      if (upperMethod === "HEAD") {
        const gets = candidates.filter((c) => c.route.method === "GET");
        if (gets.length > 0) {
          const winner = best(gets);
          return { status: "found", name: winner.route.name, params: winner.params };
        }
      }

      const allowed = new Set<string>();
      for (const candidate of candidates) allowed.add(candidate.route.method);
      if (allowed.has("GET")) allowed.add("HEAD");
      return { status: "method-not-allowed", allowed: Array.from(allowed).sort() };
    },
  };
}
