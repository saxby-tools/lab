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

type SegmentKind = "static" | "param" | "wildcard";

interface StaticSegment {
  kind: "static";
  text: string;
}

interface ParamSegment {
  kind: "param";
  name: string;
}

interface WildcardSegment {
  kind: "wildcard";
  name: string;
}

type Segment = StaticSegment | ParamSegment | WildcardSegment;

type ParsedSegment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string; optional: boolean }
  | { kind: "wildcard"; name: string };

interface StoredRoute {
  method: string;
  segments: Segment[];
  name: string;
}

const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const METHOD_PATTERN = /^[A-Za-z]+$/;

function priority(kind: SegmentKind): number {
  if (kind === "static") return 0;
  if (kind === "param") return 1;
  return 2;
}

function compareRoutes(a: StoredRoute, b: StoredRoute): number {
  const minLength = Math.min(a.segments.length, b.segments.length);
  for (let i = 0; i < minLength; i++) {
    const aSegment = a.segments[i];
    const bSegment = b.segments[i];
    if (aSegment === undefined || bSegment === undefined) break;
    const aPriority = priority(aSegment.kind);
    const bPriority = priority(bSegment.kind);
    if (aPriority !== bPriority) return aPriority - bPriority;
  }
  return b.segments.length - a.segments.length;
}

function signatureFor(method: string, segments: Segment[]): string {
  return JSON.stringify([
    method,
    segments.map((segment) =>
      segment.kind === "static" ? ["static", segment.text] : [segment.kind]
    ),
  ]);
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

function toAsciiUpper(value: string): string {
  return value.replace(/[a-z]/g, (ch) => ch.toUpperCase());
}

function parsePattern(pattern: string): ParsedSegment[] {
  if (pattern === "/") return [];

  const rawParts = pattern.slice(1).split("/");
  const parsed: ParsedSegment[] = [];

  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i];
    if (part === undefined || part === "") {
      throw new RouteError("Pattern contains an empty segment");
    }

    if (part.startsWith(":")) {
      const optional = part.endsWith("?");
      const name = optional ? part.slice(1, -1) : part.slice(1);
      if (!NAME_PATTERN.test(name)) {
        throw new RouteError(`Invalid parameter name in segment: ${part}`);
      }
      if (optional && i !== rawParts.length - 1) {
        throw new RouteError("Optional parameter must be the last segment");
      }
      parsed.push({ kind: "param", name, optional });
    } else if (part.startsWith("*")) {
      const name = part.slice(1);
      if (!NAME_PATTERN.test(name)) {
        throw new RouteError(`Invalid wildcard name in segment: ${part}`);
      }
      if (i !== rawParts.length - 1) {
        throw new RouteError("Wildcard must be the last segment");
      }
      parsed.push({ kind: "wildcard", name });
    } else {
      parsed.push({ kind: "static", text: part });
    }
  }

  const seenNames = new Set<string>();
  for (const segment of parsed) {
    if (segment.kind === "param" || segment.kind === "wildcard") {
      if (seenNames.has(segment.name)) {
        throw new RouteError(`Duplicate parameter name: ${segment.name}`);
      }
      seenNames.add(segment.name);
    }
  }

  return parsed;
}

function toSegment(segment: ParsedSegment): Segment {
  if (segment.kind === "static") {
    return { kind: "static", text: segment.text };
  }
  if (segment.kind === "param") {
    return { kind: "param", name: segment.name };
  }
  return { kind: "wildcard", name: segment.name };
}

function matchRoute(
  route: StoredRoute,
  decodedSegments: string[],
): Record<string, string> | null {
  const segments = route.segments;
  const lastSegment = segments.length > 0
    ? segments[segments.length - 1]
    : undefined;

  if (lastSegment !== undefined && lastSegment.kind === "wildcard") {
    if (decodedSegments.length < segments.length) return null;

    const params: Record<string, string> = {};
    for (let i = 0; i < segments.length - 1; i++) {
      const segment = segments[i];
      const decoded = decodedSegments[i];
      if (segment === undefined || decoded === undefined) return null;
      if (segment.kind === "static") {
        if (segment.text !== decoded) return null;
      } else if (segment.kind === "param") {
        setParam(params, segment.name, decoded);
      } else {
        return null;
      }
    }
    setParam(
      params,
      lastSegment.name,
      decodedSegments.slice(segments.length - 1).join("/"),
    );
    return params;
  }

  if (decodedSegments.length !== segments.length) return null;

  const params: Record<string, string> = {};
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const decoded = decodedSegments[i];
    if (segment === undefined || decoded === undefined) return null;
    if (segment.kind === "static") {
      if (segment.text !== decoded) return null;
    } else if (segment.kind === "param") {
      setParam(params, segment.name, decoded);
    } else {
      return null;
    }
  }
  return params;
}

export function createRouter(): Router {
  const routes: StoredRoute[] = [];
  const signatures = new Set<string>();

  return {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_PATTERN.test(method)) {
        throw new RouteError("Method must be one or more ASCII letters");
      }
      if (typeof pattern !== "string" || !pattern.startsWith("/")) {
        throw new RouteError("Pattern must start with '/'");
      }

      const parsed = parsePattern(pattern);
      const normalizedMethod = method.toUpperCase();

      const lastParsed = parsed.length > 0
        ? parsed[parsed.length - 1]
        : undefined;
      let expansions: Segment[][];
      if (
        lastParsed !== undefined &&
        lastParsed.kind === "param" &&
        lastParsed.optional
      ) {
        expansions = [
          parsed.slice(0, -1).map(toSegment),
          parsed.map(toSegment),
        ];
      } else {
        expansions = [parsed.map(toSegment)];
      }

      const keys: string[] = [];
      for (const expansion of expansions) {
        const key = signatureFor(normalizedMethod, expansion);
        if (signatures.has(key)) {
          throw new RouteError("Duplicate route");
        }
        keys.push(key);
      }
      if (new Set(keys).size !== keys.length) {
        throw new RouteError("Duplicate route");
      }

      for (let i = 0; i < expansions.length; i++) {
        const expansion = expansions[i];
        const key = keys[i];
        if (expansion === undefined || key === undefined) continue;
        routes.push({ method: normalizedMethod, segments: expansion, name });
        signatures.add(key);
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
          if (!path.startsWith("/")) return { status: "not-found" };
          let effective = path;
          if (effective.endsWith("/")) {
            effective = effective.slice(0, -1);
          }
          if (effective === "") return { status: "not-found" };

          const rawParts = effective.slice(1).split("/");
          decodedSegments = [];
          for (const raw of rawParts) {
            if (raw === "") return { status: "not-found" };
            let decoded: string;
            try {
              decoded = decodeURIComponent(raw);
            } catch {
              return { status: "not-found" };
            }
            decodedSegments.push(decoded);
          }
        }

        const bestByMethod = new Map<
          string,
          { route: StoredRoute; params: Record<string, string> }
        >();
        for (const route of routes) {
          const params = matchRoute(route, decodedSegments);
          if (params === null) continue;
          const existing = bestByMethod.get(route.method);
          if (existing === undefined || compareRoutes(route, existing.route) < 0) {
            bestByMethod.set(route.method, { route, params });
          }
        }

        const requestedMethod = toAsciiUpper(method);
        const direct = bestByMethod.get(requestedMethod);
        if (direct !== undefined) {
          return {
            status: "found",
            name: direct.route.name,
            params: direct.params,
          };
        }

        if (requestedMethod === "HEAD") {
          const getCandidate = bestByMethod.get("GET");
          if (getCandidate !== undefined) {
            return {
              status: "found",
              name: getCandidate.route.name,
              params: getCandidate.params,
            };
          }
        }

        if (bestByMethod.size > 0) {
          const allowedSet = new Set<string>();
          for (const candidateMethod of bestByMethod.keys()) {
            if (candidateMethod !== requestedMethod) {
              allowedSet.add(candidateMethod);
            }
          }
          if (allowedSet.size === 0) return { status: "not-found" };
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
