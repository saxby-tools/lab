export class RouteError extends Error {}

export type MatchResult =
  | { status: "found"; name: string; params: Record<string, string> }
  | { status: "method-not-allowed"; allowed: string[] }
  | { status: "not-found" };

export interface Router {
  add(method: string, pattern: string, name: string): void;
  match(method: string, path: string): MatchResult;
}

export function createRouter(): Router {
  type Kind = "static" | "param" | "wildcard";

  interface Seg {
    kind: Kind;
    text: string; // static value or param/wildcard name
  }

  interface Route {
    method: string;
    segments: Seg[];
    name: string;
  }

  const routes: Route[] = [];

  // ── helpers ──────────────────────────────────────────────────────────

  function isAsciiLetter(c: string): boolean {
    const d = c.charCodeAt(0);
    return (d >= 65 && d <= 90) || (d >= 97 && d <= 122);
  }

  function validName(s: string): boolean {
    if (s.length === 0) return false;
    if (!isAsciiLetter(s[0]) && s[0] !== "_") return false;
    for (let i = 1; i < s.length; i++) {
      const c = s[i];
      if (!isAsciiLetter(c) && c.charCodeAt(0) < 48 || c.charCodeAt(0) > 57 && c !== "_") {
        // re-check properly:
        const d = c.charCodeAt(0);
        if (!(d >= 48 && d <= 57) && c !== "_") return false;
      }
    }
    return true;
  }

  function kindPriority(k: Kind): number {
    if (k === "static") return 0;
    if (k === "param") return 1;
    return 2;
  }

  function sameRoute(a: Seg[], m: string, b: Seg[], bm: string): boolean {
    if (m !== bm || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i].kind !== b[i].kind) return false;
      if (a[i].kind === "static" && a[i].text !== b[i].text) return false;
    }
    return true;
  }

  // ── add ──────────────────────────────────────────────────────────────

  function add(method: string, pattern: string, name: string): void {
    // Validate method: one or more ASCII letters
    if (method.length === 0) throw new RouteError("Invalid method");
    for (let i = 0; i < method.length; i++) {
      if (!isAsciiLetter(method[i])) throw new RouteError("Invalid method");
    }
    const m = method.toUpperCase();

    // Pattern must start with /
    if (pattern[0] !== "/") throw new RouteError("Pattern must start with /");

    // Split into raw segment strings
    const raw: string[] = pattern === "/" ? [] : pattern.slice(1).split("/");

    // Reject empty segments (e.g. /a//b, /a/)
    for (const s of raw) {
      if (s.length === 0) throw new RouteError("Empty segment in pattern");
    }

    // Parse each segment
    const segs: Seg[] = [];
    const names = new Set<string>();
    let hasOptional = false;

    for (let i = 0; i < raw.length; i++) {
      const s = raw[i];
      const isLast = i === raw.length - 1;

      if (s[0] === ":") {
        let rest = s.slice(1);
        let optional = false;
        if (rest.length > 0 && rest[rest.length - 1] === "?") {
          optional = true;
          rest = rest.slice(0, -1);
        }
        if (!validName(rest)) throw new RouteError("Invalid param name");
        if (optional && !isLast) throw new RouteError("Optional param must be last segment");
        if (names.has(rest)) throw new RouteError("Duplicate name in pattern");
        names.add(rest);
        segs.push({ kind: "param", text: rest });
        if (optional) hasOptional = true;
      } else if (s[0] === "*") {
        const rest = s.slice(1);
        if (!validName(rest)) throw new RouteError("Invalid wildcard name");
        if (!isLast) throw new RouteError("Wildcard must be last segment");
        if (names.has(rest)) throw new RouteError("Duplicate name in pattern");
        names.add(rest);
        segs.push({ kind: "wildcard", text: rest });
      } else {
        segs.push({ kind: "static", text: s });
      }
    }

    // Expand optional trailing param into two forms
    const forms: Seg[][] = hasOptional ? [segs.slice(0, -1), segs] : [segs];

    // Duplicate check against every existing route
    for (const form of forms) {
      for (const existing of routes) {
        if (sameRoute(form, m, existing.segments, existing.method)) {
          throw new RouteError("Duplicate route");
        }
      }
    }

    // Commit
    for (const form of forms) {
      routes.push({ method: m, segments: form, name });
    }
  }

  // ── path parsing ─────────────────────────────────────────────────────

  function parsePath(path: string): string[] | null {
    if (path === "/") return [];
    if (path[0] !== "/") return null;

    let p = path;
    if (p[p.length - 1] === "/") p = p.slice(0, -1);

    const parts = p.slice(1).split("/");

    for (const part of parts) {
      if (part.length === 0) return null;
    }

    const decoded: string[] = [];
    for (const part of parts) {
      try {
        decoded.push(decodeURIComponent(part));
      } catch {
        return null;
      }
    }
    return decoded;
  }

  // ── segment matching ─────────────────────────────────────────────────

  function matchSegments(segs: Seg[], pSegs: string[]): Record<string, string> | null {
    const params: Record<string, string> = {};
    let pi = 0;

    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.kind === "static") {
        if (pi >= pSegs.length || pSegs[pi] !== s.text) return null;
        pi++;
      } else if (s.kind === "param") {
        if (pi >= pSegs.length) return null;
        params[s.text] = pSegs[pi];
        pi++;
      } else {
        // wildcard – must consume at least one remaining segment
        if (pi >= pSegs.length) return null;
        params[s.text] = pSegs.slice(pi).join("/");
        pi = pSegs.length;
      }
    }

    if (pi !== pSegs.length) return null;
    return params;
  }

  // ── route comparison ─────────────────────────────────────────────────

  function cmpRoutes(a: Route, b: Route): number {
    for (let i = 0; i < a.segments.length; i++) {
      const pa = kindPriority(a.segments[i].kind);
      const pb = kindPriority(b.segments[i].kind);
      if (pa !== pb) return pa - pb;
    }
    return 0;
  }

  function pickBest(cands: { route: Route; params: Record<string, string> }[]) {
    let best = 0;
    for (let i = 1; i < cands.length; i++) {
      if (cmpRoutes(cands[i].route, cands[best].route) < 0) best = i;
    }
    return cands[best];
  }

  // ── match ────────────────────────────────────────────────────────────

  function match(method: string, path: string): MatchResult {
    const m = method.toUpperCase();
    const pSegs = parsePath(path);
    if (pSegs === null) return { status: "not-found" };

    // Collect every route whose segments match the path
    const matched: { route: Route; params: Record<string, string> }[] = [];
    for (const route of routes) {
      const params = matchSegments(route.segments, pSegs);
      if (params !== null) matched.push({ route, params });
    }

    if (matched.length === 0) return { status: "not-found" };

    // 1. Exact method match
    const exact = matched.filter((x) => x.route.method === m);
    if (exact.length > 0) {
      const best = pickBest(exact);
      return { status: "found", name: best.route.name, params: best.params };
    }

    // 2. HEAD → GET fallback
    if (m === "HEAD") {
      const gets = matched.filter((x) => x.route.method === "GET");
      if (gets.length > 0) {
        const best = pickBest(gets);
        return { status: "found", name: best.route.name, params: best.params };
      }
    }

    // 3. Method not allowed
    const methodSet = new Set<string>();
    for (const x of matched) methodSet.add(x.route.method);
    if (methodSet.has("GET")) methodSet.add("HEAD");
    return { status: "method-not-allowed", allowed: [...methodSet].sort() };
  }

  return { add, match };
}
