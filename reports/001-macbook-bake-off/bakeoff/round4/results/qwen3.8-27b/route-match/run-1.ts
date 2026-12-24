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

type Segment =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

interface StoredRoute {
  method: string;
  segments: Segment[];
  name: string;
}

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const METHOD_RE = /^[A-Za-z]+$/;

function segPriority(seg: Segment): number {
  switch (seg.kind) {
    case "static":
      return 0;
    case "param":
      return 1;
    case "wildcard":
      return 2;
  }
}

function routesAreDuplicate(a: StoredRoute, b: StoredRoute): boolean {
  if (a.method !== b.method) return false;
  if (a.segments.length !== b.segments.length) return false;
  for (let i = 0; i < a.segments.length; i++) {
    const sa = a.segments[i];
    const sb = b.segments[i];
    if (sa.kind !== sb.kind) return false;
    if (sa.kind === "static" && sb.kind === "static" && sa.value !== sb.value)
      return false;
  }
  return true;
}

function matchRoute(
  route: StoredRoute,
  pathSegs: string[],
): Record<string, string> | null {
  const rSegs = route.segments;
  const params: Record<string, string> = {};

  for (let i = 0; i < rSegs.length; i++) {
    const seg = rSegs[i];
    if (seg.kind === "static") {
      if (i >= pathSegs.length || pathSegs[i] !== seg.value) return null;
    } else if (seg.kind === "param") {
      if (i >= pathSegs.length) return null;
      params[seg.name] = pathSegs[i];
    } else {
      // wildcard – must consume at least one remaining segment
      if (i >= pathSegs.length) return null;
      params[seg.name] = pathSegs.slice(i).join("/");
      return params;
    }
  }

  if (rSegs.length !== pathSegs.length) return null;
  return params;
}

function parsePathSegments(path: string): string[] | null {
  if (path === "/") return [];
  if (path.length === 0 || path[0] !== "/") return null;

  let rest = path;
  // Drop exactly one trailing slash
  if (rest.length > 1 && rest[rest.length - 1] === "/") {
    rest = rest.slice(0, -1);
  }

  const text = rest.slice(1);
  const parts = text.split("/");

  for (const part of parts) {
    if (part === "") return null;
  }

  const segments: string[] = [];
  for (const part of parts) {
    try {
      segments.push(decodeURIComponent(part));
    } catch {
      return null;
    }
  }

  return segments;
}

function pickBest(
  candidates: { route: StoredRoute; params: Record<string, string> }[],
) {
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (compareRoutes(candidates[i].route, best.route) < 0) {
      best = candidates[i];
    }
  }
  return best;
}

function compareRoutes(a: StoredRoute, b: StoredRoute): number {
  const len = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < len; i++) {
    const pa = segPriority(a.segments[i]);
    const pb = segPriority(b.segments[i]);
    if (pa !== pb) return pa - pb;
  }
  return 0;
}

export function createRouter(): Router {
  const routes: StoredRoute[] = [];

  function add(method: string, pattern: string, name: string): void {
    // Validate method
    if (!METHOD_RE.test(method)) {
      throw new RouteError("Invalid method");
    }

    // Pattern must start with /
    if (!pattern.startsWith("/")) {
      throw new RouteError("Pattern must start with /");
    }

    const methodUpper = method.toUpperCase();

    let segments: Segment[] = [];
    let optionalName: string | null = null;

    if (pattern !== "/") {
      const text = pattern.slice(1);
      const parts = text.split("/");

      // Check for empty segments
      for (const part of parts) {
        if (part === "") {
          throw new RouteError("Empty segment in pattern");
        }
      }

      const usedNames = new Set<string>();
      segments = [];

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        const isLast = i === parts.length - 1;

        if (part[0] === "*") {
          // Wildcard segment
          const segName = part.slice(1);
          if (!NAME_RE.test(segName)) {
            throw new RouteError(`Invalid wildcard name: ${segName}`);
          }
          if (!isLast) {
            throw new RouteError("Wildcard must be last segment");
          }
          if (usedNames.has(segName)) {
            throw new RouteError(`Duplicate name: ${segName}`);
          }
          usedNames.add(segName);
          segments.push({ kind: "wildcard", name: segName });
        } else if (part[0] === ":") {
          // Param or optional-param segment
          let rest = part.slice(1);
          let isOptional = false;
          if (rest.length > 1 && rest[rest.length - 1] === "?") {
            isOptional = true;
            rest = rest.slice(0, -1);
          }

          if (!NAME_RE.test(rest)) {
            throw new RouteError(`Invalid param name: ${rest}`);
          }

          if (isOptional && !isLast) {
            throw new RouteError("Optional param must be last segment");
          }

          if (usedNames.has(rest)) {
            throw new RouteError(`Duplicate name: ${rest}`);
          }
          usedNames.add(rest);

          if (isOptional) {
            optionalName = rest;
            // Do not push – the expansion handles it
          } else {
            segments.push({ kind: "param", name: rest });
          }
        } else {
          // Static segment
          segments.push({ kind: "static", value: part });
        }
      }
    }

    // Build the route entries to insert
    const newRoutes: StoredRoute[] = [];

    if (optionalName !== null) {
      // "Without" form: pattern minus the optional segment
      newRoutes.push({
        method: methodUpper,
        segments: [...segments],
        name,
      });
      // "With" form: the optional segment as a plain param
      newRoutes.push({
        method: methodUpper,
        segments: [...segments, { kind: "param", name: optionalName }],
        name,
      });
    } else {
      newRoutes.push({
        method: methodUpper,
        segments: [...segments],
        name,
      });
    }

    // Duplicate check against all existing routes
    for (const nr of newRoutes) {
      for (const er of routes) {
        if (routesAreDuplicate(nr, er)) {
          throw new RouteError("Duplicate route");
        }
      }
    }

    // All checks passed – commit
    routes.push(...newRoutes);
  }

  function match(method: string, path: string): MatchResult {
    const methodUpper = method.toUpperCase();
    const pathSegs = parsePathSegments(path);

    if (pathSegs === null) {
      return { status: "not-found" };
    }

    // Collect every route whose pattern matches the path
    const allCandidates: {
      route: StoredRoute;
      params: Record<string, string>;
    }[] = [];

    for (const route of routes) {
      const params = matchRoute(route, pathSegs);
      if (params !== null) {
        allCandidates.push({ route, params });
      }
    }

    if (allCandidates.length === 0) {
      return { status: "not-found" };
    }

    // Step 1: exact method match
    const methodCands = allCandidates.filter(
      (c) => c.route.method === methodUpper,
    );
    if (methodCands.length > 0) {
      const best = pickBest(methodCands);
      return { status: "found", name: best.route.name, params: best.params };
    }

    // Step 2: HEAD falls back to GET
    if (methodUpper === "HEAD") {
      const getCands = allCandidates.filter((c) => c.route.method === "GET");
      if (getCands.length > 0) {
        const best = pickBest(getCands);
        return { status: "found", name: best.route.name, params: best.params };
      }
    }

    // Step 3: method not allowed
    const allowedSet = new Set<string>();
    for (const c of allCandidates) {
      allowedSet.add(c.route.method);
    }
    if (allowedSet.has("GET")) {
      allowedSet.add("HEAD");
    }
    const allowed = [...allowedSet].sort();
    return { status: "method-not-allowed", allowed };
  }

  return { add, match };
}
