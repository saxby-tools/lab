export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

// ─── helpers ────────────────────────────────────────────────────────────

function num(s: string): number {
  if (!/^\d+$/.test(s)) throw new SyntaxError(`Invalid number: "${s}"`);
  if (s.length > 1 && s[0] === "0")
    throw new SyntaxError(`Leading zero in number: "${s}"`);
  return parseInt(s, 10);
}

function parsePre(str: string): (string | number)[] {
  const ids = str.split(".");
  for (const id of ids) {
    if (id === "" || !/^[0-9A-Za-z-]+$/.test(id))
      throw new SyntaxError(`Invalid prerelease identifier: "${id}"`);
  }
  return ids.map((id) => {
    if (/^\d+$/.test(id)) {
      if (id.length > 1 && id[0] === "0")
        throw new SyntaxError(`Leading zero in numeric prerelease: "${id}"`);
      return parseInt(id, 10);
    }
    return id;
  });
}

function parseBld(str: string): string[] {
  if (str === "") throw new SyntaxError("Empty build metadata");
  const parts = str.split(".");
  for (const p of parts) {
    if (p === "" || !/^[0-9A-Za-z-]+$/.test(p))
      throw new SyntaxError(`Invalid build identifier: "${p}"`);
  }
  return parts;
}

// ─── parse ──────────────────────────────────────────────────────────────

export function parse(version: string): Version {
  let rest = version;
  let build: string[] = [];

  const pi = rest.indexOf("+");
  if (pi >= 0) {
    build = parseBld(rest.slice(pi + 1));
    rest = rest.slice(0, pi);
  }

  let prerelease: (string | number)[] = [];
  let core: string;
  const di = rest.indexOf("-");
  if (di >= 0) {
    core = rest.slice(0, di);
    const ps = rest.slice(di + 1);
    if (ps === "") throw new SyntaxError("Empty prerelease");
    prerelease = parsePre(ps);
  } else {
    core = rest;
  }

  const parts = core.split(".");
  if (parts.length !== 3) throw new SyntaxError(`Invalid version: "${version}"`);

  return {
    major: num(parts[0]),
    minor: num(parts[1]),
    patch: num(parts[2]),
    prerelease,
    build,
  };
}

// ─── compare ────────────────────────────────────────────────────────────

function cmpV(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const ap = a.prerelease,
    bp = b.prerelease;
  if (ap.length === 0 && bp.length === 0) return 0;
  if (ap.length === 0) return 1;
  if (bp.length === 0) return -1;

  const len = Math.min(ap.length, bp.length);
  for (let i = 0; i < len; i++) {
    const x = ap[i],
      y = bp[i];
    const xn = typeof x === "number",
      yn = typeof y === "number";
    if (xn && yn) {
      if (x !== y) return (x as number) < (y as number) ? -1 : 1;
    } else if (xn) return -1;
    else if (yn) return 1;
    else {
      const xs = x as string,
        ys = y as string;
      if (xs < ys) return -1;
      if (xs > ys) return 1;
    }
  }
  if (ap.length !== bp.length) return ap.length < bp.length ? -1 : 1;
  return 0;
}

export function compare(a: string, b: string): number {
  return cmpV(parse(a), parse(b));
}

// ─── range internals ────────────────────────────────────────────────────

type Op = "<" | "<=" | ">" | ">=" | "=";

interface Cmp {
  op: Op;
  v: Version;
}

interface Part {
  M: number | null;
  m: number | null;
  p: number | null;
  pre: (string | number)[];
  fw: boolean; // first part is a wildcard
  full: boolean; // all three parts are numbers
}

function mkV(
  m: number,
  n: number,
  p: number,
  pre: (string | number)[] = [],
): Version {
  return { major: m, minor: n, patch: p, prerelease: pre, build: [] };
}

function parsePart(s: string): Part {
  if (s === "") throw new SyntaxError("Empty partial");

  let rest = s;

  // build metadata (validate but ignore)
  const pi = rest.indexOf("+");
  if (pi >= 0) {
    parseBld(rest.slice(pi + 1));
    rest = rest.slice(0, pi);
  }

  // prerelease
  let pre: (string | number)[] = [];
  let core: string;
  const di = rest.indexOf("-");
  if (di >= 0) {
    core = rest.slice(0, di);
    const ps = rest.slice(di + 1);
    if (ps === "") throw new SyntaxError("Empty prerelease in partial");
    pre = parsePre(ps);
  } else {
    core = rest;
  }

  const parts = core.split(".");
  if (parts.length < 1 || parts.length > 3)
    throw new SyntaxError(`Invalid partial: "${s}"`);

  let M: number | null = null;
  let m: number | null = null;
  let p: number | null = null;
  let sawW = false;
  let fw = false;

  for (let i = 0; i < parts.length; i++) {
    const t = parts[i];
    if (t === "x" || t === "X" || t === "*") {
      sawW = true;
      if (i === 0) fw = true;
    } else {
      if (sawW) throw new SyntaxError(`Number after wildcard in partial: "${s}"`);
      const n = num(t);
      if (i === 0) M = n;
      else if (i === 1) m = n;
      else p = n;
    }
  }

  if (pre.length > 0 && (M === null || m === null || p === null))
    throw new SyntaxError("Prerelease requires three numeric parts");

  return {
    M,
    m,
    p,
    pre,
    fw,
    full: M !== null && m !== null && p !== null,
  };
}

function flr(pt: Part): Version {
  return mkV(pt.M ?? 0, pt.m ?? 0, pt.p ?? 0, pt.pre);
}

function nxt(pt: Part): Version {
  if (pt.p !== null) return mkV(pt.M!, pt.m!, pt.p + 1);
  if (pt.m !== null) return mkV(pt.M!, pt.m + 1, 0);
  return mkV((pt.M ?? 0) + 1, 0, 0);
}

function caratU(pt: Part): Version {
  const ns: number[] = [];
  if (pt.M !== null) ns.push(pt.M);
  if (pt.m !== null) ns.push(pt.m);
  if (pt.p !== null) ns.push(pt.p);

  let idx = ns.findIndex((n) => n !== 0);
  const r = [...ns];
  if (idx < 0) {
    r[ns.length - 1] = 1;
  } else {
    r[idx] = ns[idx] + 1;
    for (let j = idx + 1; j < ns.length; j++) r[j] = 0;
  }
  while (r.length < 3) r.push(0);
  return mkV(r[0], r[1], r[2]);
}

function tildeU(pt: Part): Version {
  if (pt.m !== null) return mkV(pt.M!, pt.m + 1, 0);
  return mkV((pt.M ?? 0) + 1, 0, 0);
}

function expand(op: string, pt: Part): Cmp[] {
  if (pt.fw) {
    if (op === "") return [{ op: ">=", v: mkV(0, 0, 0) }];
    throw new SyntaxError(`Operator "${op}" before wildcard partial`);
  }

  switch (op) {
    case "":
    case "=":
      if (pt.full) return [{ op: "=", v: flr(pt) }];
      return [
        { op: ">=", v: flr(pt) },
        { op: "<", v: nxt(pt) },
      ];
    case ">":
      if (pt.full) return [{ op: ">", v: flr(pt) }];
      return [{ op: ">=", v: nxt(pt) }];
    case ">=":
      return [{ op: ">=", v: flr(pt) }];
    case "<":
      return [{ op: "<", v: flr(pt) }];
    case "<=":
      if (pt.full) return [{ op: "<=", v: flr(pt) }];
      return [{ op: "<", v: nxt(pt) }];
    case "~":
      return [
        { op: ">=", v: flr(pt) },
        { op: "<", v: tildeU(pt) },
      ];
    case "^":
      return [
        { op: ">=", v: flr(pt) },
        { op: "<", v: caratU(pt) },
      ];
    default:
      throw new SyntaxError(`Unknown operator: "${op}"`);
  }
}

function parseItem(tok: string): Cmp[] {
  let op = "";
  let rest = tok;

  if (tok.startsWith("<=")) {
    op = "<=";
    rest = tok.slice(2);
  } else if (tok.startsWith(">=")) {
    op = ">=";
    rest = tok.slice(2);
  } else if (tok.startsWith("<")) {
    op = "<";
    rest = tok.slice(1);
  } else if (tok.startsWith(">")) {
    op = ">";
    rest = tok.slice(1);
  } else if (tok.startsWith("=")) {
    op = "=";
    rest = tok.slice(1);
  } else if (tok.startsWith("^")) {
    op = "^";
    rest = tok.slice(1);
  } else if (tok.startsWith("~")) {
    op = "~";
    rest = tok.slice(1);
  }

  return expand(op, parsePart(rest));
}

function parseSet(s: string): Cmp[] {
  const t = s.trim();
  if (t === "") return [{ op: ">=", v: mkV(0, 0, 0) }];

  const toks = t.split(/\s+/);

  // hyphen range: exactly 3 tokens, middle is "-"
  if (toks.length === 3 && toks[1] === "-") {
    const a = parsePart(toks[0]);
    const b = parsePart(toks[2]);
    if (a.fw) throw new SyntaxError("Hyphen range: left must start with a number");
    if (b.fw) throw new SyntaxError("Hyphen range: right must start with a number");

    const cs: Cmp[] = [{ op: ">=", v: flr(a) }];
    if (b.full) {
      cs.push({ op: "<=", v: mkV(b.M!, b.m!, b.p!, b.pre) });
    } else {
      cs.push({ op: "<", v: nxt(b) });
    }
    return cs;
  }

  for (const tok of toks) {
    if (tok === "-") throw new SyntaxError("Invalid lone hyphen in range");
  }

  const cs: Cmp[] = [];
  for (const tok of toks) cs.push(...parseItem(tok));
  return cs;
}

function parseRange(range: string): Cmp[][] {
  return range.split("||").map(parseSet);
}

// ─── satisfies / maxSatisfying ──────────────────────────────────────────

function setOk(v: Version, cs: Cmp[]): boolean {
  for (const c of cs) {
    const r = cmpV(v, c.v);
    switch (c.op) {
      case "=":
        if (r !== 0) return false;
        break;
      case ">":
        if (r <= 0) return false;
        break;
      case ">=":
        if (r < 0) return false;
        break;
      case "<":
        if (r >= 0) return false;
        break;
      case "<=":
        if (r > 0) return false;
        break;
    }
  }

  // prerelease guard
  if (v.prerelease.length > 0) {
    const ok = cs.some(
      (c) =>
        c.v.prerelease.length > 0 &&
        c.v.major === v.major &&
        c.v.minor === v.minor &&
        c.v.patch === v.patch,
    );
    if (!ok) return false;
  }

  return true;
}

function satisfiesV(v: Version, range: string): boolean {
  for (const cs of parseRange(range)) {
    if (setOk(v, cs)) return true;
  }
  return false;
}

export function satisfies(version: string, range: string): boolean {
  return satisfiesV(parse(version), range);
}

export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  parseRange(range); // validate range up-front

  let best: string | null = null;
  let bv: Version | null = null;

  for (const vs of versions) {
    const v = parse(vs);
    if (satisfiesV(v, range)) {
      if (bv === null || cmpV(v, bv) > 0) {
        best = vs;
        bv = v;
      }
    }
  }

  return best;
}
