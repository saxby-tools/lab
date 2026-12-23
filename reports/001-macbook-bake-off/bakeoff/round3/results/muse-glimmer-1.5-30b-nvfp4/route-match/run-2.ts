export class RouteError extends Error {
  constructor(message: string = "Invalid route") {
    super(message);
    this.name = "RouteError";
    Object.setPrototypeOf(this, RouteError.prototype);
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

type Segment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

type RawSegment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "optional"; name: string }
  | { kind: "wildcard"; name: string };

interface StoredRoute {
  method: string;
  segments: Segment[];
  name: string;
}

function parseSegment(part: string): RawSegment {
  if (part.startsWith(":")) {
    if (part.endsWith("?")) {
      const name = part.slice(1, -1);
      if (!NAME_RE.test(name)) {
        throw new RouteError(`Invalid param segment: ${part}`);
      }
      return { kind: "optional", name };
    }
    const name = part.slice(1);
    if (!NAME_RE.test(name)) {
      throw new RouteError(`Invalid param segment: ${part}`);
    }
    return { kind: "param", name };
  }
  if (part.startsWith("*")) {
    const name = part.slice(1);
    if (!NAME_RE.test(name)) {
      throw new RouteError(`Invalid wildcard segment: ${part}`);
    }
    return { kind: "wildcard", name };
  }
  return { kind: "static", text: part };
}

function isDuplicateForm(a: Segment[], b: Segment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (!sa || !sb) return false;
    if (sa.kind !== sb.kind) return false;
    if (sa.kind === "static" && sb.kind === "static" && sa.text !== sb.text) {
      return false;
    }
  }
  return true;
}

function rank(kind: Segment["kind"]): number {
  if (kind === "static") return 3;
  if (kind === "param") return 2;
  return 1;
}

function setParam(
  params: Record<string, string>,
  name: string,
  value: string,
): void {
  Object.defineProperty(params, name, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function createRouter(): Router {
  const routes: StoredRoute[] = [];

  function isBetter(a: StoredRoute, b: StoredRoute): boolean {
    const minLen = Math.min(a.segments.length, b.segments.length);
    for (let i = 0; i < minLen; i++) {
      const sa = a.segments[i];
      const sb = b.segments[i];
      if (!sa || !sb) continue;
      const ra = rank(sa.kind);
      const rb = rank(sb.kind);
      if (ra !== rb) return ra > rb;
    }
    return false;
  }

  function tryMatch(
    route: StoredRoute,
    pathSegments: string[],
  ): Record<string, string> | null {
    const segs = route.segments;
    const last = segs.length > 0 ? segs[segs.length - 1] : undefined;

    if (last && last.kind === "wildcard") {
      if (pathSegments.length < segs.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < segs.length - 1; i++) {
        const seg = segs[i];
        const value = pathSegments[i];
        if (!seg || value === undefined) return null;
        if (seg.kind === "static") {
          if (seg.text !== value) return null;
        } else if (seg.kind === "param") {
          setParam(params, seg.name, value);
        } else {
          return null;
        }
      }
      setParam(params, last.name, pathSegments.slice(segs.length - 1).join("/"));
      return params;
    }

    if (pathSegments.length !== segs.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const value = pathSegments[i];
      if (!seg || value === undefined) return null;
      if (seg.kind === "static") {
        if (seg.text !== value) return null;
      } else if (seg.kind === "param") {
        setParam(params, seg.name, value);
      } else {
        return null;
      }
    }
    return params;
  }

  function bestForMethod(
    method: string,
    pathSegments: string[],
  ): { name: string; params: Record<string, string> } | null {
    let bestRoute: StoredRoute | null = null;
    let bestParams: Record<string, string> | null = null;
    for (const route of routes) {
      if (route.method !== method) continue;
      const params = tryMatch(route, pathSegments);
      if (params === null) continue;
      if (bestRoute === null || isBetter(route, bestRoute)) {
        bestRoute = route;
        bestParams = params;
      }
    }
    if (bestRoute === null || bestParams === null) return null;
    return { name: bestRoute.name, params: bestParams };
  }

  return {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_RE.test(method)) {
        throw new RouteError(`Invalid method: ${String(method)}`);
      }
      if (typeof pattern !== "string" || !pattern.startsWith("/")) {
        throw new RouteError(`Invalid pattern: ${String(pattern)}`);
      }

      let rawSegments: RawSegment[] = [];
      if (pattern !== "/") {
        const parts = pattern.slice(1).split("/");
        for (const part of parts) {
          if (part === "") {
            throw new RouteError(`Empty segment in pattern: ${pattern}`);
          }
        }
        rawSegments = parts.map(parseSegment);

        for (let i = 0; i < rawSegments.length; i++) {
          const seg = rawSegments[i];
          if (!seg) continue;
          if (
            (seg.kind === "optional" || seg.kind === "wildcard") &&
            i !== rawSegments.length - 1
          ) {
            throw new RouteError(
              `Optional param or wildcard must be the last segment: ${pattern}`,
            );
          }
        }

        const seen = new Set<string>();
        for (const seg of rawSegments) {
          if (
            seg.kind === "param" ||
            seg.kind === "optional" ||
            seg.kind === "wildcard"
          ) {
            if (seen.has(seg.name)) {
              throw new RouteError(
                `Duplicate param name in pattern: ${pattern}`,
              );
            }
            seen.add(seg.name);
          }
        }
      }

      const toExpanded = (seg: RawSegment): Segment => {
        switch (seg.kind) {
          case "static":
            return { kind: "static", text: seg.text };
          case "param":
            return { kind: "param", name: seg.name };
          case "wildcard":
            return { kind: "wildcard", name: seg.name };
          case "optional":
            return { kind: "param", name: seg.name };
        }
        throw new RouteError("Invalid segment");
      };

      const lastRaw = rawSegments.length > 0
        ? rawSegments[rawSegments.length - 1]
        : undefined;
      const expandedForms: Segment[][] = [];
      if (lastRaw && lastRaw.kind === "optional") {
        expandedForms.push(rawSegments.slice(0, -1).map(toExpanded));
        expandedForms.push(rawSegments.map(toExpanded));
      } else {
        expandedForms.push(rawSegments.map(toExpanded));
      }

      const normalizedMethod = method.toUpperCase();

      for (const form of expandedForms) {
        for (const existing of routes) {
          if (existing.method !== normalizedMethod) continue;
          if (isDuplicateForm(form, existing.segments)) {
            throw new RouteError(`Duplicate route: ${method} ${pattern}`);
          }
        }
      }

      for (const form of expandedForms) {
        routes.push({ method: normalizedMethod, segments: form, name });
      }
    },

    match(method: string, path: string): MatchResult {
      try {
        if (typeof method !== "string" || typeof path !== "string") {
          return { status: "not-found" };
        }
        const normalizedMethod = method.toUpperCase();

        let pathSegments: string[];
        if (path === "/") {
          pathSegments = [];
        } else {
          if (!path.startsWith("/")) return { status: "not-found" };
          let p = path;
          if (p.endsWith("/")) p = p.slice(0, -1);
          if (p === "") return { status: "not-found" };
          const rawParts = p.slice(1).split("/");
          for (const part of rawParts) {
            if (part === "") return { status: "not-found" };
          }
          pathSegments = [];
          for (const part of rawParts) {
            let decoded: string;
            try {
              decoded = decodeURIComponent(part);
            } catch {
              return { status: "not-found" };
            }
            pathSegments.push(decoded);
          }
        }

        const direct = bestForMethod(normalizedMethod, pathSegments);
        if (direct !== null) {
          return { status: "found", name: direct.name, params: direct.params };
        }

        if (normalizedMethod === "HEAD") {
          const getBest = bestForMethod("GET", pathSegments);
          if (getBest !== null) {
            return {
              status: "found",
              name: getBest.name,
              params: getBest.params,
            };
          }
        }

        const allowedSet = new Set<string>();
        for (const route of routes) {
          if (route.method === normalizedMethod) continue;
          if (tryMatch(route, pathSegments) !== null) {
            allowedSet.add(route.method);
          }
        }
        if (allowedSet.size > 0) {
          if (allowedSet.has("GET")) allowedSet.add("HEAD");
          const allowed = Array.from(allowedSet).sort();
          return { status: "method-not-allowed", allowed };
        }

        return { status: "not-found" };
      } catch {
        return { status: "not-found" };
      }
    },
  };
}
