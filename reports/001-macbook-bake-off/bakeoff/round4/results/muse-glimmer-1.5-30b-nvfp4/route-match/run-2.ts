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

type SegmentKind = "static" | "param" | "wildcard";

interface Segment {
  kind: SegmentKind;
  text?: string;
  name?: string;
}

interface StoredRoute {
  method: string;
  segments: Segment[];
  name: string;
}

const METHOD_RE = /^[A-Za-z]+$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parsePattern(pattern: string): Segment[][] {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) {
    throw new RouteError("Pattern must start with '/'");
  }
  if (pattern === "/") {
    return [[]];
  }

  const rawSegments = pattern.slice(1).split("/");
  if (rawSegments.some((segment) => segment === "")) {
    throw new RouteError("Pattern segment must not be empty");
  }

  const parsed: Segment[] = [];
  const seenNames = new Set<string>();
  let endsWithOptional = false;

  for (let i = 0; i < rawSegments.length; i++) {
    const raw = rawSegments[i];
    const isLast = i === rawSegments.length - 1;

    if (raw.startsWith(":")) {
      let rest = raw.slice(1);
      let optional = false;
      if (rest.endsWith("?")) {
        optional = true;
        rest = rest.slice(0, -1);
      }
      if (!NAME_RE.test(rest)) {
        throw new RouteError(`Invalid param name in segment '${raw}'`);
      }
      if (optional && !isLast) {
        throw new RouteError("Optional param must be the last segment");
      }
      if (seenNames.has(rest)) {
        throw new RouteError(`Duplicate param name '${rest}'`);
      }
      seenNames.add(rest);
      if (optional) {
        endsWithOptional = true;
      }
      parsed.push({ kind: "param", name: rest });
    } else if (raw.startsWith("*")) {
      const rest = raw.slice(1);
      if (!NAME_RE.test(rest)) {
        throw new RouteError(`Invalid wildcard name in segment '${raw}'`);
      }
      if (!isLast) {
        throw new RouteError("Wildcard must be the last segment");
      }
      if (seenNames.has(rest)) {
        throw new RouteError(`Duplicate param name '${rest}'`);
      }
      seenNames.add(rest);
      parsed.push({ kind: "wildcard", name: rest });
    } else {
      parsed.push({ kind: "static", text: raw });
    }
  }

  if (endsWithOptional) {
    const prefix = parsed.slice(0, -1);
    return [prefix, parsed];
  }
  return [parsed];
}

function signatureFor(method: string, segments: Segment[]): string {
  return JSON.stringify([
    method,
    segments.map((segment) =>
      segment.kind === "static"
        ? ["static", segment.text ?? ""]
        : [segment.kind]
    ),
  ]);
}

function tryMatch(
  segments: Segment[],
  pathSegments: string[],
): Record<string, string> | null {
  const last = segments.length > 0 ? segments[segments.length - 1] : undefined;

  if (last !== undefined && last.kind === "wildcard") {
    if (pathSegments.length < segments.length) {
      return null;
    }
    const prefixLength = segments.length - 1;
    const params: Record<string, string> = {};
    for (let i = 0; i < prefixLength; i++) {
      const segment = segments[i];
      const value = pathSegments[i];
      if (segment.kind === "static") {
        if (segment.text !== value) {
          return null;
        }
      } else if (segment.kind === "param" && segment.name !== undefined) {
        params[segment.name] = value;
      } else {
        return null;
      }
    }
    if (last.name !== undefined) {
      params[last.name] = pathSegments.slice(prefixLength).join("/");
    }
    return params;
  }

  if (pathSegments.length !== segments.length) {
    return null;
  }
  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const value = pathSegments[i];
    if (segment.kind === "static") {
      if (segment.text !== value) {
        return null;
      }
    } else if (segment.kind === "param" && segment.name !== undefined) {
      params[segment.name] = value;
    } else {
      return null;
    }
  }
  return params;
}

function kindRank(kind: SegmentKind): number {
  if (kind === "static") return 0;
  if (kind === "param") return 1;
  return 2;
}

function compareRoutes(a: Segment[], b: Segment[]): number {
  const maxLength = Math.max(a.length, b.length);
  for (let i = 0; i < maxLength; i++) {
    const aSegment = a[i];
    const bSegment = b[i];
    if (aSegment === undefined) return 1;
    if (bSegment === undefined) return -1;
    const rankDifference = kindRank(aSegment.kind) - kindRank(bSegment.kind);
    if (rankDifference !== 0) {
      return rankDifference;
    }
  }
  return 0;
}

export function createRouter(): Router {
  const routes: StoredRoute[] = [];
  const signatures = new Set<string>();

  return {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_RE.test(method)) {
        throw new RouteError("Method must be one or more ASCII letters");
      }

      const expansions = parsePattern(pattern);
      const upperMethod = method.toUpperCase();

      const sigs: string[] = [];
      for (const expansion of expansions) {
        const signature = signatureFor(upperMethod, expansion);
        if (signatures.has(signature) || sigs.includes(signature)) {
          throw new RouteError("Duplicate route");
        }
        sigs.push(signature);
      }

      for (let i = 0; i < expansions.length; i++) {
        routes.push({ method: upperMethod, segments: expansions[i], name });
        signatures.add(sigs[i]);
      }
    },

    match(method: string, path: string): MatchResult {
      try {
        if (typeof method !== "string" || typeof path !== "string") {
          return { status: "not-found" };
        }
        if (!path.startsWith("/")) {
          return { status: "not-found" };
        }

        let decodedSegments: string[];
        if (path === "/") {
          decodedSegments = [];
        } else {
          let p = path;
          if (p.endsWith("/")) {
            p = p.slice(0, -1);
          }
          if (p === "") {
            return { status: "not-found" };
          }
          const rawSegments = p.slice(1).split("/");
          if (rawSegments.some((segment) => segment === "")) {
            return { status: "not-found" };
          }
          try {
            decodedSegments = rawSegments.map((segment) =>
              decodeURIComponent(segment)
            );
          } catch {
            return { status: "not-found" };
          }
        }

        const upperMethod = method.toUpperCase();
        let bestRequested: {
          route: StoredRoute;
          params: Record<string, string>;
        } | null = null;
        let bestGet: {
          route: StoredRoute;
          params: Record<string, string>;
        } | null = null;
        const otherMethods = new Set<string>();

        for (const route of routes) {
          const params = tryMatch(route.segments, decodedSegments);
          if (params === null) {
            continue;
          }
          if (route.method === upperMethod) {
            if (
              bestRequested === null ||
              compareRoutes(route.segments, bestRequested.route.segments) < 0
            ) {
              bestRequested = { route, params };
            }
          } else if (upperMethod === "HEAD" && route.method === "GET") {
            if (
              bestGet === null ||
              compareRoutes(route.segments, bestGet.route.segments) < 0
            ) {
              bestGet = { route, params };
            }
            otherMethods.add(route.method);
          } else {
            otherMethods.add(route.method);
          }
        }

        if (bestRequested !== null) {
          return {
            status: "found",
            name: bestRequested.route.name,
            params: bestRequested.params,
          };
        }
        if (upperMethod === "HEAD" && bestGet !== null) {
          return {
            status: "found",
            name: bestGet.route.name,
            params: bestGet.params,
          };
        }
        if (otherMethods.size > 0) {
          const allowed = Array.from(otherMethods);
          if (allowed.includes("GET") && !allowed.includes("HEAD")) {
            allowed.push("HEAD");
          }
          allowed.sort();
          return { status: "method-not-allowed", allowed };
        }
        return { status: "not-found" };
      } catch {
        return { status: "not-found" };
      }
    },
  };
}
