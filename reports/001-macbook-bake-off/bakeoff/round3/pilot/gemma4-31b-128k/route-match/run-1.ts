export class RouteError extends Error {}

export type MatchResult =
  | { status: "found"; name: string; params: Record<string, string> }
  | { status: "method-not-allowed"; allowed: string[] }
  | { status: "not-found" };

export interface Router {
  add(method: string, pattern: string, name: string): void;
  match(method: string, path: string): MatchResult;
}

enum SegmentType {
  WILDCARD = 0,
  PARAM = 1,
  STATIC = 2,
}

interface Segment {
  type: SegmentType;
  value: string;
}

interface Route {
  method: string;
  segments: Segment[];
  name: string;
}

export function createRouter(): Router {
  const routes: Route[] = [];

  return {
    add(method: string, pattern: string, name: string) {
      if (!/^[a-zA-Z]+$/.test(method)) {
        throw new RouteError("Method must be ASCII letters");
      }
      if (!pattern.startsWith("/")) {
        throw new RouteError("Pattern must start with /");
      }

      const methodUpper = method.toUpperCase();

      // Parsing and validation
      const parsePattern = (pat: string): Segment[] => {
        if (pat === "/") return [];
        const parts = pat.slice(1).split("/");
        const segments: Segment[] = [];
        const seenNames = new Set<string>();

        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (!part) throw new RouteError("Empty segment detected");

          let type: SegmentType;
          let value: string;

          if (part.startsWith(":")) {
            const name = part.slice(1);
            if (name.endsWith("?")) {
              if (i !== parts.length - 1) {
                throw new RouteError("Optional param must be the last segment");
              }
              type = SegmentType.PARAM;
              value = name.slice(0, -1);
            } else {
              type = SegmentType.PARAM;
              value = name;
            }
          } else if (part.startsWith("*")) {
            if (i !== parts.length - 1) {
              throw new RouteError("Wildcard must be the last segment");
            }
            type = SegmentType.WILDCARD;
            value = part.slice(1);
          } else {
            type = SegmentType.STATIC;
            value = part;
          }

          if (type !== SegmentType.STATIC) {
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(value)) {
              throw new RouteError(`Invalid name: ${value}`);
            }
            if (seenNames.has(value)) {
              throw new RouteError(`Duplicate param name: ${value}`);
            }
            seenNames.add(value);
          }

          segments.push({ type, value });
        }
        return segments;
      };

      // Handle optional parameter expansion
      const isOptional = pattern.endsWith("?");
      const segmentsBase = isOptional
        ? parsePattern(pattern.slice(0, pattern.lastIndexOf(":")))
        : null;
      const segmentsFull = parsePattern(pattern);

      const configs = isOptional
        ? [
            { method: methodUpper, segments: segmentsBase!, name },
            { method: methodUpper, segments: segmentsFull, name },
          ]
        : [{ method: methodUpper, segments: segmentsFull, name }];

      // Duplicate route check
      for (const config of configs) {
        const isDuplicate = routes.some(
          (r) =>
            r.method === config.method &&
            r.segments.length === config.segments.length &&
            config.segments.every(
              (s, i) =>
                s.type === r.segments[i].type &&
                (s.type !== SegmentType.STATIC || s.value === r.segments[i].value)
            )
        );
        if (isDuplicate) throw new RouteError("Duplicate route");
      }

      routes.push(...configs);
    },

    match(method: string, path: string): MatchResult {
      const methodUpper = method.toUpperCase();

      if (!path.startsWith("/")) return { status: "not-found" };

      let normalizedPath = path;
      if (normalizedPath !== "/" && normalizedPath.endsWith("/")) {
        normalizedPath = normalizedPath.slice(0, -1);
      }

      const rawSegments = normalizedPath === "/" ? [] : normalizedPath.slice(1).split("/");
      const decodedSegments: string[] = [];

      for (const seg of rawSegments) {
        if (!seg) return { status: "not-found" };
        try {
          decodedSegments.push(decodeURIComponent(seg));
        } catch {
          return { status: "not-found" };
        }
      }

      const matches = (route: Route) => {
        const segs = route.segments;
        if (segs.length === 0) return decodedSegments.length === 0;

        const last = segs[segs.length - 1];
        if (last.type === SegmentType.WILDCARD) {
          if (decodedSegments.length < segs.length) return false;
          for (let i = 0; i < segs.length - 1; i++) {
            if (segs[i].type === SegmentType.STATIC && segs[i].value !== decodedSegments[i]) {
              return false;
            }
            if (segs[i].type === SegmentType.PARAM && decodedSegments[i] === undefined) {
              return false;
            }
          }
          return true;
        } else {
          if (decodedSegments.length !== segs.length) return false;
          for (let i = 0; i < segs.length; i++) {
            if (segs[i].type === SegmentType.STATIC && segs[i].value !== decodedSegments[i]) {
              return false;
            }
          }
          return true;
        }
      };

      const allCandidates = routes.filter((r) => matches(r));

      const getBestCandidate = (m: string) => {
        const methodCandidates = allCandidates.filter((r) => r.method === m);
        if (methodCandidates.length === 0) return null;

        return methodCandidates.reduce((best, current) => {
          for (let i = 0; i < Math.min(best.segments.length, current.segments.length); i++) {
            const typeB = best.segments[i].type;
            const typeC = current.segments[i].type;
            if (typeC > typeB) return current;
            if (typeB > typeC) return best;
          }
          return best;
        });
      };

      const bestForMethod = getBestCandidate(methodUpper);
      if (bestForMethod) {
        const params: Record<string, string> = {};
        bestForMethod.segments.forEach((s, i) => {
          if (s.type === SegmentType.PARAM) {
            params[s.value] = decodedSegments[i];
          } else if (s.type === SegmentType.WILDCARD) {
            params[s.value] = decodedSegments.slice(i).join("/");
          }
        });
        return { status: "found", name: bestForMethod.name, params };
      }

      if (methodUpper === "HEAD") {
        const bestForGet = getBestCandidate("GET");
        if (bestForGet) {
          const params: Record<string, string> = {};
          bestForGet.segments.forEach((s, i) => {
            if (s.type === SegmentType.PARAM) {
              params[s.value] = decodedSegments[i];
            } else if (s.type === SegmentType.WILDCARD) {
              params[s.value] = decodedSegments.slice(i).join("/");
            }
          });
          return { status: "found", name: bestForGet.name, params };
        }
      }

      if (allCandidates.length > 0) {
        const allowedSet = new Set<string>();
        allCandidates.forEach((c) => allowedSet.add(c.method));
        if (allowedSet.has("GET")) allowedSet.add("HEAD");
        return {
          status: "method-not-allowed",
          allowed: Array.from(allowedSet).sort(),
        };
      }

      return { status: "not-found" };
    },
  };
}
