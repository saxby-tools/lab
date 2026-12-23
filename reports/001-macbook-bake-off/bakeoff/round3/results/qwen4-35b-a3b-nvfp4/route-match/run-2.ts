/**
 * A tiny path router for a small HTTP server.
 *
 * Routes are registered with a method and a pattern; `match` resolves a
 * request into one of three outcomes: the matched route, "method not
 * allowed" (the path matched routes, but not for that method), or "not
 * found".
 *
 * The module has no dependencies and never throws from `match`.
 */

/** Thrown by `Router.add` for an invalid or duplicated route. */
export class RouteError extends Error {
  constructor(message?: string) {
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

const METHOD_RE = /^[A-Za-z]+$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type SegmentKind = "static" | "param" | "optional" | "wildcard";

interface Segment {
  kind: SegmentKind;
  /** The static text, or the param / wildcard name. */
  value: string;
}

/**
 * One concrete way a pattern can consume a path. In a variant an
 * optional segment has already been resolved, so only the kinds
 * "static" | "param" | "wildcard" occur, and the wildcard, if any,
 * is the last segment.
 */
type Variant = Segment[];

interface Route {
  /** Upper case method. */
  method: string;
  name: string;
  /** Every form of the pattern, e.g. `/docs/:page?` yields two. */
  variants: Variant[];
}

interface Candidate {
  method: string;
  name: string;
  params: Record<string, string>;
  rank: number[];
}

/** Lower is more specific: static beats param, param beats wildcard. */
const KIND_RANK: Record<SegmentKind, number> = {
  static: 0,
  param: 1,
  optional: 1,
  wildcard: 2,
};

function rankOf(variant: Variant): number[] {
  const rank = new Array<number>(variant.length);
  for (let i = 0; i < variant.length; i++) {
    rank[i] = KIND_RANK[variant[i].kind];
  }
  return rank;
}

/** Lexicographic comparison of rank arrays; the smaller one wins. */
function compareRank(a: readonly number[], b: readonly number[]): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/**
 * Structural identity of two variants: same length, same kind at every
 * position, same text for static segments. Names are irrelevant, which is
 * what makes `/users/:id` a duplicate of `/users/:name`.
 */
function sameSignature(a: Variant, b: Variant): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].kind !== b[i].kind) return false;
    if (a[i].kind === "static" && a[i].value !== b[i].value) return false;
  }
  return true;
}

/**
 * Split a pattern into all of its variants, or throw a `RouteError`.
 * Nothing is mutated here, so a rejected pattern leaves the router intact.
 */
function parsePattern(pattern: string): Variant[] {
  if (typeof pattern !== "string" || pattern.charAt(0) !== "/") {
    throw new RouteError(`invalid pattern ${String(pattern)}: must start with "/"`);
  }
  if (pattern === "/") {
    // The root: no segments at all.
    return [[]];
  }
  if (pattern.charAt(pattern.length - 1) === "/") {
    throw new RouteError(`invalid pattern ${pattern}: segments must not be empty`);
  }

  const parts = pattern.slice(1).split("/");
  const segments: Segment[] = [];
  const usedNames = new Set<string>();

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === "") {
      throw new RouteError(`invalid pattern ${pattern}: segments must not be empty`);
    }

    const marker = part.charAt(0);
    if (marker !== ":" && marker !== "*") {
      segments.push({ kind: "static", value: part });
      continue;
    }

    const optional = part.length > 1 && part.charAt(part.length - 1) === "?";
    const name = optional ? part.slice(1, -1) : part.slice(1);
    if (!NAME_RE.test(name)) {
      throw new RouteError(
        `invalid pattern ${pattern}: "${part}" is not a valid parameter`,
      );
    }

    let kind: SegmentKind;
    if (marker === "*") {
      kind = "wildcard";
    } else {
      kind = optional ? "optional" : "param";
    }

    if ((kind === "optional" || kind === "wildcard") && i !== parts.length - 1) {
      throw new RouteError(
        `invalid pattern ${pattern}: "${part}" must be the last segment`,
      );
    }
    if (usedNames.has(name)) {
      throw new RouteError(
        `invalid pattern ${pattern}: duplicate name "${name}"`,
      );
    }
    usedNames.add(name);

    segments.push({ kind, value: name });
  }

  const last = segments[segments.length - 1];
  if (last.kind === "optional") {
    // `/docs/:page?` behaves exactly like `/docs` plus `/docs/:page`.
    const head = segments.slice(0, -1);
    const withParam = head.concat([{ kind: "param", value: last.value }]);
    return [head, withParam];
  }
  return [segments];
}

/**
 * Read a request path into decoded segments, or `null` when the path is
 * unusable. Splitting happens before decoding, so `%2F` never splits.
 */
function readPath(path: string): string[] | null {
  if (typeof path !== "string" || path === "" || path.charAt(0) !== "/") {
    return null;
  }
  if (path === "/") {
    return [];
  }

  let body = path.slice(1);
  if (body.charAt(body.length - 1) === "/") {
    body = body.slice(0, -1); // exactly one trailing slash is dropped
  }
  if (body === "") {
    return null; // "//"
  }

  const segments: string[] = [];
  for (const part of body.split("/")) {
    if (part === "") {
      return null; // empty segment: "//", "/a//b", "/a//"
    }
    try {
      segments.push(decodeURIComponent(part));
    } catch {
      return null; // undecodable segment: "/a/%zz"
    }
  }
  return segments;
}

function segmentMatches(segment: Segment, value: string): boolean {
  if (segment.kind === "static") return value === segment.value;
  return true; // param
}

/** The params of `variant` against `segments`, or `null` if it does not match. */
function variantParams(variant: Variant, segments: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  const last = variant.length > 0 ? variant[variant.length - 1] : undefined;

  if (last !== undefined && last.kind === "wildcard") {
    const head = variant.length - 1;
    if (segments.length < head + 1) return null; // one or more segments
    for (let i = 0; i < head; i++) {
      if (!segmentMatches(variant[i], segments[i])) return null;
      if (variant[i].kind === "param") params[variant[i].value] = segments[i];
    }
    params[last.value] = segments.slice(head).join("/");
    return params;
  }

  if (segments.length !== variant.length) return null;
  for (let i = 0; i < variant.length; i++) {
    if (!segmentMatches(variant[i], segments[i])) return null;
    if (variant[i].kind === "param") params[variant[i].value] = segments[i];
  }
  return params;
}

export function createRouter(): Router {
  const routes: Route[] = [];

  function add(method: string, pattern: string, name: string): void {
    if (typeof method !== "string" || !METHOD_RE.test(method)) {
      throw new RouteError(`invalid method ${String(method)}`);
    }

    // Parsed first: on failure nothing at all is recorded.
    const variants = parsePattern(pattern);
    const upper = method.toUpperCase();

    for (const route of routes) {
      if (route.method !== upper) continue;
      for (const existing of route.variants) {
        for (const fresh of variants) {
          if (sameSignature(existing, fresh)) {
            throw new RouteError(`duplicate route: ${upper} ${pattern}`);
          }
        }
      }
    }

    routes.push({ method: upper, name, variants });
  }

  function match(method: string, path: string): MatchResult {
    const segments = readPath(path);
    if (segments === null) return { status: "not-found" };

    const wanted = typeof method === "string" ? method.toUpperCase() : "";

    const candidates: Candidate[] = [];
    for (const route of routes) {
      for (const variant of route.variants) {
        const params = variantParams(variant, segments);
        if (params === null) continue;
        candidates.push({
          method: route.method,
          name: route.name,
          params,
          rank: rankOf(variant),
        });
        break; // at most one variant of a route can fit a given path
      }
    }

    let best: Candidate | null = null;
    const pick = (want: string) => {
      for (const candidate of candidates) {
        if (candidate.method !== want) continue;
        if (best === null || compareRank(candidate.rank, best.rank) < 0) {
          best = candidate;
        }
      }
      return best;
    };

    const exact = pick(wanted);
    if (exact !== null) {
      return { status: "found", name: exact.name, params: exact.params };
    }

    if (wanted === "HEAD") {
      const viaGet = pick("GET");
      if (viaGet !== null) {
        return { status: "found", name: viaGet.name, params: viaGet.params };
      }
    }

    if (candidates.length === 0) return { status: "not-found" };

    const allowed = new Set<string>();
    for (const candidate of candidates) allowed.add(candidate.method);
    if (allowed.has("GET")) allowed.add("HEAD");

    return { status: "method-not-allowed", allowed: Array.from(allowed).sort() };
  }

  return { add, match };
}
