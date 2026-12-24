export class RouteError extends Error {
  constructor(message = "Invalid route") {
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

const METHOD_PATTERN = /^[A-Za-z]+$/;
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type ParsedSegment =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  | { kind: "optional"; name: string }
  | { kind: "wildcard"; name: string };

type ConcreteSegment =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

interface InternalRoute {
  method: string;
  segments: ConcreteSegment[];
  name: string;
}

function asciiUpperCase(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 97 && code <= 122) {
      result += String.fromCharCode(code - 32);
    } else {
      result += value[i];
    }
  }
  return result;
}

function parsePattern(pattern: string): ParsedSegment[] {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) {
    throw new RouteError("Pattern must start with '/'");
  }

  if (pattern === "/") {
    return [];
  }

  const rawSegments = pattern.slice(1).split("/");
  const parsed: ParsedSegment[] = [];

  for (const raw of rawSegments) {
    if (raw === "") {
      throw new RouteError(`Pattern has an empty segment: ${pattern}`);
    }

    if (raw.startsWith(":")) {
      if (raw.endsWith("?")) {
        const name = raw.slice(1, -1);
        if (!NAME_PATTERN.test(name)) {
          throw new RouteError(`Invalid optional parameter name in pattern: ${pattern}`);
        }
        parsed.push({ kind: "optional", name });
      } else {
        const name = raw.slice(1);
        if (!NAME_PATTERN.test(name)) {
          throw new RouteError(`Invalid parameter name in pattern: ${pattern}`);
        }
        parsed.push({ kind: "param", name });
      }
    } else if (raw.startsWith("*")) {
      const name = raw.slice(1);
      if (!NAME_PATTERN.test(name)) {
        throw new RouteError(`Invalid wildcard name in pattern: ${pattern}`);
      }
      parsed.push({ kind: "wildcard", name });
    } else {
      parsed.push({ kind: "static", value: raw });
    }
  }

  for (let i = 0; i < parsed.length - 1; i++) {
    const segment = parsed[i];
    if (segment.kind === "optional" || segment.kind === "wildcard") {
      throw new RouteError(
        "An optional parameter or wildcard must be the last segment",
      );
    }
  }

  const seenNames = new Set<string>();
  for (const segment of parsed) {
    if (segment.kind === "static") continue;
    if (seenNames.has(segment.name)) {
      throw new RouteError(`Duplicate parameter name in pattern: ${pattern}`);
    }
    seenNames.add(segment.name);
  }

  return parsed;
}

function toConcrete(segment: ParsedSegment): ConcreteSegment {
  switch (segment.kind) {
    case "static":
      return { kind: "static", value: segment.value };
    case "param":
      return { kind: "param", name: segment.name };
    case "wildcard":
      return { kind: "wildcard", name: segment.name };
    case "optional":
      return { kind: "param", name: segment.name };
  }
}

function expandPattern(parsed: ParsedSegment[]): ConcreteSegment[][] {
  const last = parsed[parsed.length - 1];
  if (last && last.kind === "optional") {
    const prefix = parsed.slice(0, -1).map(toConcrete);
    const withParam: ConcreteSegment[] = [
      ...prefix,
      { kind: "param", name: last.name },
    ];
    return [prefix, withParam];
  }
  return [parsed.map(toConcrete)];
}

function duplicateKey(method: string, segments: ConcreteSegment[]): string {
  const encoded = segments.map((segment) => {
    if (segment.kind === "static") {
      return ["static", segment.value];
    }
    return [segment.kind];
  });
  return JSON.stringify([method, encoded]);
}

function parsePath(path: string): string[] | null {
  if (path === "/") {
    return [];
  }
  if (!path.startsWith("/")) {
    return null;
  }

  const effective = path.endsWith("/") ? path.slice(0, -1) : path;
  const rawSegments = effective.slice(1).split("/");
  const decoded: string[] = [];

  for (const raw of rawSegments) {
    if (raw === "") {
      return null;
    }
    try {
      decoded.push(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }

  return decoded;
}

function tryMatch(
  segments: readonly ConcreteSegment[],
  pathSegments: readonly string[],
): Record<string, string> | null {
  const params: Record<string, string> = {};
  let pathIndex = 0;

  for (const segment of segments) {
    if (segment.kind === "wildcard") {
      if (pathIndex >= pathSegments.length) {
        return null;
      }
      params[segment.name] = pathSegments.slice(pathIndex).join("/");
      pathIndex = pathSegments.length;
      break;
    }

    if (pathIndex >= pathSegments.length) {
      return null;
    }

    if (segment.kind === "static") {
      if (pathSegments[pathIndex] !== segment.value) {
        return null;
      }
    } else {
      params[segment.name] = pathSegments[pathIndex];
    }
    pathIndex++;
  }

  if (pathIndex !== pathSegments.length) {
    return null;
  }

  return params;
}

function specificityRank(kind: ConcreteSegment["kind"]): number {
  if (kind === "static") return 0;
  if (kind === "param") return 1;
  return 2;
}

function isMoreSpecific(
  candidate: readonly ConcreteSegment[],
  current: readonly ConcreteSegment[],
): boolean {
  const length = Math.min(candidate.length, current.length);
  for (let i = 0; i < length; i++) {
    const diff =
      specificityRank(candidate[i].kind) - specificityRank(current[i].kind);
    if (diff !== 0) {
      return diff < 0;
    }
  }
  return false;
}

export function createRouter(): Router {
  const routes: InternalRoute[] = [];
  const duplicateKeys = new Set<string>();

  function findBest(
    methodUpper: string,
    pathSegments: readonly string[],
  ): { name: string; params: Record<string, string> } | null {
    let best: InternalRoute | null = null;
    let bestParams: Record<string, string> | null = null;

    for (const route of routes) {
      if (route.method !== methodUpper) continue;
      const params = tryMatch(route.segments, pathSegments);
      if (params === null) continue;

      if (best === null || bestParams === null) {
        best = route;
        bestParams = params;
        continue;
      }

      if (isMoreSpecific(route.segments, best.segments)) {
        best = route;
        bestParams = params;
      }
    }

    if (best === null || bestParams === null) {
      return null;
    }
    return { name: best.name, params: bestParams };
  }

  const router: Router = {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_PATTERN.test(method)) {
        throw new RouteError("Method must be one or more ASCII letters");
      }
      if (typeof pattern !== "string" || !pattern.startsWith("/")) {
        throw new RouteError("Pattern must start with '/'");
      }

      const methodUpper = asciiUpperCase(method);
      const parsed = parsePattern(pattern);
      const expanded = expandPattern(parsed);

      const keys: string[] = [];
      for (const segments of expanded) {
        const key = duplicateKey(methodUpper, segments);
        if (duplicateKeys.has(key) || keys.includes(key)) {
          throw new RouteError(`Duplicate route: ${methodUpper} ${pattern}`);
        }
        keys.push(key);
      }

      for (let i = 0; i < expanded.length; i++) {
        duplicateKeys.add(keys[i]);
        routes.push({
          method: methodUpper,
          segments: expanded[i],
          name,
        });
      }
    },

    match(method: string, path: string): MatchResult {
      try {
        if (typeof method !== "string" || typeof path !== "string") {
          return { status: "not-found" };
        }

        const pathSegments = parsePath(path);
        if (pathSegments === null) {
          return { status: "not-found" };
        }

        const methodUpper = asciiUpperCase(method);

        const best = findBest(methodUpper, pathSegments);
        if (best !== null) {
          return { status: "found", name: best.name, params: best.params };
        }

        if (methodUpper === "HEAD") {
          const bestGet = findBest("GET", pathSegments);
          if (bestGet !== null) {
            return {
              status: "found",
              name: bestGet.name,
              params: bestGet.params,
            };
          }
        }

        const allowedSet = new Set<string>();
        for (const route of routes) {
          if (route.method === methodUpper) continue;
          if (tryMatch(route.segments, pathSegments) !== null) {
            allowedSet.add(route.method);
          }
        }

        if (allowedSet.size === 0) {
          return { status: "not-found" };
        }

        if (methodUpper !== "HEAD" && allowedSet.has("GET")) {
          allowedSet.add("HEAD");
        }

        const allowed = [...allowedSet].sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0
        );
        return { status: "method-not-allowed", allowed };
      } catch {
        return { status: "not-found" };
      }
    },
  };

  return router;
}
