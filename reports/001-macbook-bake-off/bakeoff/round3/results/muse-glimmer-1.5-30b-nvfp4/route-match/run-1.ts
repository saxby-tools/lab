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

const METHOD_PATTERN = /^[A-Za-z]+$/;
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

type ParsedKind = "static" | "param" | "optional" | "wildcard";
type StoredKind = "static" | "param" | "wildcard";

interface ParsedSegment {
  kind: ParsedKind;
  text: string;
  name: string;
}

interface StoredSegment {
  kind: StoredKind;
  text: string;
  name: string;
}

interface StoredRoute {
  method: string;
  segments: StoredSegment[];
  name: string;
}

interface Candidate {
  route: StoredRoute;
  params: Record<string, string>;
}

function toStoredSegment(segment: ParsedSegment): StoredSegment {
  if (segment.kind === "static") {
    return { kind: "static", text: segment.text, name: "" };
  }
  if (segment.kind === "wildcard") {
    return { kind: "wildcard", text: "", name: segment.name };
  }
  return { kind: "param", text: "", name: segment.name };
}

function routeKey(method: string, segments: StoredSegment[]): string {
  return method + "\0" + JSON.stringify(
    segments.map((segment) =>
      segment.kind === "static" ? ["static", segment.text] : [segment.kind]
    )
  );
}

function kindPriority(kind: StoredKind): number {
  if (kind === "static") return 3;
  if (kind === "param") return 2;
  return 1;
}

function isBetterRoute(candidate: StoredRoute, current: StoredRoute): boolean {
  const length = Math.min(candidate.segments.length, current.segments.length);
  for (let i = 0; i < length; i++) {
    const candidatePriority = kindPriority(candidate.segments[i].kind);
    const currentPriority = kindPriority(current.segments[i].kind);
    if (candidatePriority !== currentPriority) {
      return candidatePriority > currentPriority;
    }
  }
  return false;
}

function pickBest(candidates: Candidate[]): Candidate {
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (isBetterRoute(candidates[i].route, best.route)) {
      best = candidates[i];
    }
  }
  return best;
}

function tryMatchRoute(
  route: StoredRoute,
  pathSegments: string[],
): Record<string, string> | null {
  const params: Record<string, string> = {};
  const segments = route.segments;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment.kind === "wildcard") {
      if (i >= pathSegments.length) return null;
      params[segment.name] = pathSegments.slice(i).join("/");
      return params;
    }
    if (i >= pathSegments.length) return null;
    if (segment.kind === "static") {
      if (pathSegments[i] !== segment.text) return null;
    } else {
      params[segment.name] = pathSegments[i];
    }
  }
  if (segments.length !== pathSegments.length) return null;
  return params;
}

export function createRouter(): Router {
  const routes: StoredRoute[] = [];
  const seenKeys = new Set<string>();

  return {
    add(method: string, pattern: string, name: string): void {
      if (typeof method !== "string" || !METHOD_PATTERN.test(method)) {
        throw new RouteError("Invalid method");
      }
      if (typeof pattern !== "string" || !pattern.startsWith("/")) {
        throw new RouteError("Invalid pattern");
      }

      let parsed: ParsedSegment[] = [];
      if (pattern !== "/") {
        const rawParts = pattern.slice(1).split("/");
        parsed = rawParts.map((raw) => {
          if (raw === "") {
            throw new RouteError("Empty segment in pattern");
          }
          if (raw.startsWith(":")) {
            let body = raw.slice(1);
            let optional = false;
            if (body.endsWith("?")) {
              optional = true;
              body = body.slice(0, -1);
            }
            if (!NAME_PATTERN.test(body)) {
              throw new RouteError("Invalid param name");
            }
            return {
              kind: optional ? "optional" as const : "param" as const,
              text: "",
              name: body,
            };
          }
          if (raw.startsWith("*")) {
            const body = raw.slice(1);
            if (!NAME_PATTERN.test(body)) {
              throw new RouteError("Invalid wildcard name");
            }
            return { kind: "wildcard" as const, text: "", name: body };
          }
          return { kind: "static" as const, text: raw, name: "" };
        });

        for (let i = 0; i < parsed.length; i++) {
          if (
            (parsed[i].kind === "optional" || parsed[i].kind === "wildcard") &&
            i !== parsed.length - 1
          ) {
            throw new RouteError("Optional param or wildcard must be last");
          }
        }
      }

      const seenNames = new Set<string>();
      for (const segment of parsed) {
        if (segment.kind !== "static") {
          if (seenNames.has(segment.name)) {
            throw new RouteError("Duplicate param name");
          }
          seenNames.add(segment.name);
        }
      }

      let expansions: StoredSegment[][];
      if (parsed.length > 0 && parsed[parsed.length - 1].kind === "optional") {
        const withoutLast = parsed.slice(0, -1).map(toStoredSegment);
        const withLast = parsed.map((segment) =>
          segment.kind === "optional"
            ? { kind: "param" as const, text: "", name: segment.name }
            : toStoredSegment(segment)
        );
        expansions = [withoutLast, withLast];
      } else {
        expansions = [parsed.map(toStoredSegment)];
      }

      const upperMethod = method.toUpperCase();
      const newKeys: string[] = [];
      for (const expansion of expansions) {
        const key = routeKey(upperMethod, expansion);
        if (seenKeys.has(key)) {
          throw new RouteError("Duplicate route");
        }
        newKeys.push(key);
      }
      if (new Set(newKeys).size !== newKeys.length) {
        throw new RouteError("Duplicate route");
      }

      for (let i = 0; i < expansions.length; i++) {
        seenKeys.add(newKeys[i]);
        routes.push({
          method: upperMethod,
          segments: expansions[i],
          name,
        });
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
          let effectivePath = path;
          if (effectivePath.endsWith("/")) {
            effectivePath = effectivePath.slice(0, -1);
          }
          const rawSegments = effectivePath.slice(1).split("/");
          for (const raw of rawSegments) {
            if (raw === "") {
              return { status: "not-found" };
            }
          }
          decodedSegments = [];
          try {
            for (const raw of rawSegments) {
              decodedSegments.push(decodeURIComponent(raw));
            }
          } catch {
            return { status: "not-found" };
          }
        }

        const candidates: Candidate[] = [];
        for (const route of routes) {
          const params = tryMatchRoute(route, decodedSegments);
          if (params !== null) {
            candidates.push({ route, params });
          }
        }

        if (candidates.length === 0) {
          return { status: "not-found" };
        }

        const upperMethod = method.toUpperCase();

        const exact = candidates.filter(
          (candidate) => candidate.route.method === upperMethod,
        );
        if (exact.length > 0) {
          const best = pickBest(exact);
          return { status: "found", name: best.route.name, params: best.params };
        }

        if (upperMethod === "HEAD") {
          const getCandidates = candidates.filter(
            (candidate) => candidate.route.method === "GET",
          );
          if (getCandidates.length > 0) {
            const best = pickBest(getCandidates);
            return {
              status: "found",
              name: best.route.name,
              params: best.params,
            };
          }
        }

        const allowedSet = new Set<string>(
          candidates.map((candidate) => candidate.route.method),
        );
        if (allowedSet.has("GET")) {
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
}
