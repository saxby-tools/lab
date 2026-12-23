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

type Segment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

type ParsedSegment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "optional"; name: string }
  | { kind: "wildcard"; name: string };

interface StoredRoute {
  method: string;
  segments: Segment[];
  name: string;
}

const METHOD_RE = /^[A-Za-z]+$/;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function setParam(
  params: Record<string, string>,
  key: string,
  value: string,
): void {
  Object.defineProperty(params, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function duplicateKey(method: string, segments: Segment[]): string {
  return JSON.stringify([
    method,
    segments.map((segment) =>
      segment.kind === "static" ? ["static", segment.text] : [segment.kind]
    ),
  ]);
}

function rank(segment: Segment): number {
  switch (segment.kind) {
    case "static":
      return 3;
    case "param":
      return 2;
    case "wildcard":
      return 1;
  }
}

function compareSegments(a: Segment[], b: Segment[]): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i++) {
    if (a[i].kind !== b[i].kind) {
      return rank(a[i]) - rank(b[i]);
    }
  }
  return b.length - a.length;
}

function matchSegments(
  segments: Segment[],
  pathSegments: string[],
): Record<string, string> | null {
  const params: Record<string, string> = {};

  if (segments.length > 0 && segments[segments.length - 1].kind === "wildcard") {
    if (pathSegments.length < segments.length) {
      return null;
    }
    const prefixLength = segments.length - 1;
    for (let i = 0; i < prefixLength; i++) {
      const segment = segments[i];
      const value = pathSegments[i];
      if (segment.kind === "static") {
        if (segment.text !== value) {
          return null;
        }
      } else if (segment.kind === "param") {
        setParam(params, segment.name, value);
      } else {
        return null;
      }
    }
    const wildcard = segments[segments.length - 1];
    if (wildcard.kind !== "wildcard") {
      return null;
    }
    setParam(params, wildcard.name, pathSegments.slice(prefixLength).join("/"));
    return params;
  }

  if (pathSegments.length !== segments.length) {
    return null;
  }
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const value = pathSegments[i];
    if (segment.kind === "static") {
      if (segment.text !== value) {
        return null;
      }
    } else if (segment.kind === "param") {
      setParam(params, segment.name, value);
    } else {
      return null;
    }
  }
  return params;
}

export function createRouter(): Router {
  const routes: StoredRoute[] = [];
  const duplicateKeys = new Set<string>();

  return {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_RE.test(method)) {
        throw new RouteError(`Invalid method: ${String(method)}`);
      }
      if (typeof pattern !== "string" || !pattern.startsWith("/")) {
        throw new RouteError(`Invalid pattern: ${String(pattern)}`);
      }

      const normalizedMethod = method.toUpperCase();

      const rawSegments: string[] = pattern === "/"
        ? []
        : pattern.slice(1).split("/");

      for (const raw of rawSegments) {
        if (raw === "") {
          throw new RouteError(`Empty segment in pattern: ${pattern}`);
        }
      }

      const parsed: ParsedSegment[] = [];
      const seenNames = new Set<string>();

      for (let index = 0; index < rawSegments.length; index++) {
        const raw = rawSegments[index];
        const isLast = index === rawSegments.length - 1;

        if (raw.startsWith(":")) {
          const rest = raw.slice(1);
          let paramName: string;
          let optional = false;
          if (rest.endsWith("?")) {
            optional = true;
            paramName = rest.slice(0, -1);
          } else {
            paramName = rest;
          }
          if (!NAME_RE.test(paramName)) {
            throw new RouteError(`Invalid param name in pattern: ${pattern}`);
          }
          if (optional && !isLast) {
            throw new RouteError(
              `Optional param must be the last segment: ${pattern}`,
            );
          }
          if (seenNames.has(paramName)) {
            throw new RouteError(
              `Duplicate param name in pattern: ${pattern}`,
            );
          }
          seenNames.add(paramName);
          parsed.push(
            optional
              ? { kind: "optional", name: paramName }
              : { kind: "param", name: paramName },
          );
        } else if (raw.startsWith("*")) {
          const wildcardName = raw.slice(1);
          if (!NAME_RE.test(wildcardName)) {
            throw new RouteError(
              `Invalid wildcard name in pattern: ${pattern}`,
            );
          }
          if (!isLast) {
            throw new RouteError(`Wildcard must be the last segment: ${pattern}`);
          }
          if (seenNames.has(wildcardName)) {
            throw new RouteError(
              `Duplicate param name in pattern: ${pattern}`,
            );
          }
          seenNames.add(wildcardName);
          parsed.push({ kind: "wildcard", name: wildcardName });
        } else {
          parsed.push({ kind: "static", text: raw });
        }
      }

      const expansions: Segment[][] = [];

      if (parsed.length > 0 && parsed[parsed.length - 1].kind === "optional") {
        const without: Segment[] = parsed.slice(0, -1).map((segment) => {
          if (segment.kind === "static" || segment.kind === "param") {
            return segment;
          }
          throw new RouteError(`Invalid pattern: ${pattern}`);
        });
        const withParam: Segment[] = parsed.map((segment) => {
          if (segment.kind === "optional") {
            return { kind: "param", name: segment.name };
          }
          if (
            segment.kind === "static" ||
            segment.kind === "param" ||
            segment.kind === "wildcard"
          ) {
            return segment;
          }
          throw new RouteError(`Invalid pattern: ${pattern}`);
        });
        expansions.push(without, withParam);
      } else {
        const converted: Segment[] = parsed.map((segment) => {
          if (
            segment.kind === "static" ||
            segment.kind === "param" ||
            segment.kind === "wildcard"
          ) {
            return segment;
          }
          throw new RouteError(`Invalid pattern: ${pattern}`);
        });
        expansions.push(converted);
      }

      const keys = expansions.map((segments) =>
        duplicateKey(normalizedMethod, segments)
      );
      const newKeys = new Set<string>();
      for (const key of keys) {
        if (duplicateKeys.has(key) || newKeys.has(key)) {
          throw new RouteError(`Duplicate route: ${normalizedMethod} ${pattern}`);
        }
        newKeys.add(key);
      }

      for (let i = 0; i < expansions.length; i++) {
        routes.push({
          method: normalizedMethod,
          segments: expansions[i],
          name,
        });
        duplicateKeys.add(keys[i]);
      }
    },

    match(method: string, path: string): MatchResult {
      try {
        if (typeof method !== "string" || typeof path !== "string") {
          return { status: "not-found" };
        }

        let decodedSegments: string[];

        if (path === "/") {
          decodedSegments = [];
        } else {
          if (!path.startsWith("/")) {
            return { status: "not-found" };
          }
          let effective = path;
          if (effective.endsWith("/")) {
            effective = effective.slice(0, -1);
          }
          const rawSegments = effective.slice(1).split("/");
          decodedSegments = [];
          for (const raw of rawSegments) {
            if (raw === "") {
              return { status: "not-found" };
            }
            let decoded: string;
            try {
              decoded = decodeURIComponent(raw);
            } catch {
              return { status: "not-found" };
            }
            decodedSegments.push(decoded);
          }
        }

        const requestedMethod = method.toUpperCase();

        const findBest = (
          targetMethod: string,
        ): { route: StoredRoute; params: Record<string, string> } | null => {
          let best: { route: StoredRoute; params: Record<string, string> } | null =
            null;
          for (const route of routes) {
            if (route.method !== targetMethod) {
              continue;
            }
            const params = matchSegments(route.segments, decodedSegments);
            if (params === null) {
              continue;
            }
            if (
              best === null ||
              compareSegments(route.segments, best.route.segments) > 0
            ) {
              best = { route, params };
            }
          }
          return best;
        };

        const direct = findBest(requestedMethod);
        if (direct !== null) {
          return {
            status: "found",
            name: direct.route.name,
            params: direct.params,
          };
        }

        if (requestedMethod === "HEAD") {
          const viaGet = findBest("GET");
          if (viaGet !== null) {
            return {
              status: "found",
              name: viaGet.route.name,
              params: viaGet.params,
            };
          }
        }

        const allowedSet = new Set<string>();
        for (const route of routes) {
          if (route.method === requestedMethod) {
            continue;
          }
          if (matchSegments(route.segments, decodedSegments) !== null) {
            allowedSet.add(route.method);
          }
        }
        if (allowedSet.size === 0) {
          return { status: "not-found" };
        }
        if (allowedSet.has("GET") && requestedMethod !== "HEAD") {
          allowedSet.add("HEAD");
        }
        return {
          status: "method-not-allowed",
          allowed: [...allowedSet].sort(),
        };
      } catch {
        return { status: "not-found" };
      }
    },
  };
}
