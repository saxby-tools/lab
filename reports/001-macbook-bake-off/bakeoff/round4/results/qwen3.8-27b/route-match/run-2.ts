export class RouteError extends Error {
  constructor(msg?: string) {
    super(msg);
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

// ── internal types ────────────────────────────────────────────────────────

type Seg =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string }
  | { kind: "wildcard"; name: string };

type ParsedSeg =
  | { kind: "static"; value: string }
  | { kind: "param"; name: string; optional: boolean }
  | { kind: "wildcard"; name: string };

interface Route {
  method: string; // always upper-case
  segs: Seg[];
  name: string;
}

// ── helpers ───────────────────────────────────────────────────────────────

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const METHOD_RE = /^[A-Za-z]+$/;

function parsePattern(pattern: string): ParsedSeg[] {
  if (!pattern.startsWith("/")) throw new RouteError();
  if (pattern === "/") return [];
  if (pattern.endsWith("/")) throw new RouteError();

  const parts = pattern.slice(1).split("/");
  for (const p of parts) {
    if (p === "") throw new RouteError();
  }

  const segs: ParsedSeg[] = [];
  const names = new Set<string>();

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const isLast = i === parts.length - 1;

    if (part[0] === ":") {
      let rest = part.slice(1);
      let optional = false;
      if (rest.length >= 2 && rest[rest.length - 1] === "?") {
        optional = true;
        rest = rest.slice(0, -1);
      }
      if (!NAME_RE.test(rest)) throw new RouteError();
      if (optional && !isLast) throw new RouteError();
      if (names.has(rest)) throw new RouteError();
      names.add(rest);
      segs.push({ kind: "param", name: rest, optional });
    } else if (part[0] === "*") {
      const rest = part.slice(1);
      if (!NAME_RE.test(rest)) throw new RouteError();
      if (!isLast) throw new RouteError();
      if (names.has(rest)) throw new RouteError();
      names.add(rest);
      segs.push({ kind: "wildcard", name: rest });
    } else {
      segs.push({ kind: "static", value: part });
    }
  }

  return segs;
}

function parsePath(path: string): string[] | null {
  if (path === "/") return [];
  if (!path.startsWith("/")) return null;

  let p = path;
  if (p.endsWith("/")) p = p.slice(0, -1);

  const raw = p.slice(1).split("/");
  for (const s of raw) {
    if (s === "") return null;
  }

  try {
    return raw.map(decodeURIComponent);
  } catch {
    return null;
  }
}

function matchRoute(route: Route, pSegs: string[]): Record<string, string> | null {
  const { segs } = route;
  const params: Record<string, string> = {};

  if (segs.length === 0) {
    return pSegs.length === 0 ? params : null;
  }

  const last = segs[segs.length - 1];

  if (last.kind === "wildcard") {
    if (pSegs.length < segs.length) return null;
    for (let i = 0; i < segs.length - 1; i++) {
      const s = segs[i];
      if (s.kind === "static") {
        if (s.value !== pSegs[i]) return null;
      } else if (s.kind === "param") {
        params[s.name] = pSegs[i];
      }
    }
    params[last.name] = pSegs.slice(segs.length - 1).join("/");
    return params;
  }

  if (pSegs.length !== segs.length) return null;

  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s.kind === "static") {
      if (s.value !== pSegs[i]) return null;
    } else if (s.kind === "param") {
      params[s.name] = pSegs[i];
    }
  }
  return params;
}

function sameSegs(a: Seg[], b: Seg[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].kind !== b[i].kind) return false;
    if (a[i].kind === "static" && b[i].kind === "static") {
      if (a[i].value !== b[i].value) return false;
    }
  }
  return true;
}

function rank(kind: Seg["kind"]): number {
  if (kind === "static") return 2;
  if (kind === "param") return 1;
  return 0; // wildcard
}

function cmpRoutes(a: Route, b: Route): number {
  // Negative means a has higher priority.
  const n = Math.max(a.segs.length, b.segs.length);
  for (let i = 0; i < n; i++) {
    const ra = i < a.segs.length ? rank(a.segs[i].kind) : 0;
    const rb = i < b.segs.length ? rank(b.segs[i].kind) : 0;
    if (ra !== rb) return rb - ra;
  }
  return 0;
}

function pickBest(
  cands: { route: Route; params: Record<string, string> }[],
): { route: Route; params: Record<string, string> } {
  let best = cands[0];
  for (let i = 1; i < cands.length; i++) {
    if (cmpRoutes(cands[i].route, best.route) < 0) best = cands[i];
  }
  return best;
}

function toSeg(s: ParsedSeg): Seg {
  switch (s.kind) {
    case "static":
      return { kind: "static", value: s.value };
    case "param":
      return { kind: "param", name: s.name };
    case "wildcard":
      return { kind: "wildcard", name: s.name };
  }
}

// ── router ────────────────────────────────────────────────────────────────

export function createRouter(): Router {
  const routes: Route[] = [];

  function add(method: string, pattern: string, name: string): void {
    // validate method
    if (!METHOD_RE.test(method)) throw new RouteError();
    const m = method.toUpperCase();

    // parse pattern
    const parsed = parsePattern(pattern);

    // expand optional last-param into one or two forms
    const forms: Seg[][] = [];
    const li = parsed.length - 1;
    const opt =
      li >= 0 && parsed[li].kind === "param" && parsed[li].optional
        ? parsed[li]
        : null;

    if (opt) {
      const base: Seg[] = parsed.slice(0, li).map(toSeg);
      forms.push([...base]);
      forms.push([...base, { kind: "param", name: opt.name }]);
    } else {
      forms.push(parsed.map(toSeg));
    }

    // duplicate check (all-or-nothing)
    for (const f of forms) {
      for (const r of routes) {
        if (r.method === m && sameSegs(r.segs, f)) throw new RouteError();
      }
    }

    // commit
    for (const f of forms) {
      routes.push({ method: m, segs: f, name });
    }
  }

  function match(method: string, path: string): MatchResult {
    const m = method.toUpperCase();
    const pSegs = parsePath(path);
    if (pSegs === null) return { status: "not-found" };

    // collect every candidate (any method)
    const cands: { route: Route; params: Record<string, string> }[] = [];
    for (const r of routes) {
      const p = matchRoute(r, pSegs);
      if (p !== null) cands.push({ route: r, params: p });
    }

    // 1 – requested method
    const mine = cands.filter((c) => c.route.method === m);
    if (mine.length) {
      const b = pickBest(mine);
      return { status: "found", name: b.route.name, params: b.params };
    }

    // 2 – HEAD falls back to GET
    if (m === "HEAD") {
      const gs = cands.filter((c) => c.route.method === "GET");
      if (gs.length) {
        const b = pickBest(gs);
        return { status: "found", name: b.route.name, params: b.params };
      }
    }

    // 3 – method-not-allowed
    if (cands.length) {
      const ms = new Set<string>();
      for (const c of cands) ms.add(c.route.method);
      if (ms.has("GET")) ms.add("HEAD");
      return { status: "method-not-allowed", allowed: [...ms].sort() };
    }

    // 4 – not found
    return { status: "not-found" };
  }

  return { add, match };
}
