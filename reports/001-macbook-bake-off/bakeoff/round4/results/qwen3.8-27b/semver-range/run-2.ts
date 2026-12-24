export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

// ── Version parsing ────────────────────────────────────────────────────────

const VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function parse(version: string): Version {
  const m = version.match(VERSION_RE);
  if (!m) throw new SyntaxError(`Invalid version: ${version}`);

  const major = parseInt(m[1], 10);
  const minor = parseInt(m[2], 10);
  const patch = parseInt(m[3], 10);

  let prerelease: (string | number)[] = [];
  if (m[4] !== undefined) {
    prerelease = m[4].split(".").map((id) => {
      if (/^\d+$/.test(id)) {
        if (id.length > 1 && id[0] === "0")
          throw new SyntaxError(`Invalid numeric prerelease identifier: ${id}`);
        return parseInt(id, 10);
      }
      return id;
    });
  }

  let build: string[] = [];
  if (m[5] !== undefined) {
    for (const part of m[5].split(".")) {
      if (part === "" || !/^[0-9A-Za-z-]+$/.test(part))
        throw new SyntaxError(`Invalid build identifier: ${part}`);
    }
    build = m[5].split(".");
  }

  return { major, minor, patch, prerelease, build };
}

// ── Version comparison ─────────────────────────────────────────────────────

function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease.length > 0;
  const bPre = b.prerelease.length > 0;
  if (!aPre && !bPre) return 0;
  if (!aPre) return 1;
  if (!bPre) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    const an = typeof ai === "number";
    const bn = typeof bi === "number";

    if (an && bn) {
      if ((ai as number) !== (bi as number))
        return (ai as number) < (bi as number) ? -1 : 1;
    } else if (an && !bn) {
      return -1;
    } else if (!an && bn) {
      return 1;
    } else {
      const as = ai as string;
      const bs = bi as string;
      if (as < bs) return -1;
      if (as > bs) return 1;
    }
  }
  if (a.prerelease.length !== b.prerelease.length)
    return a.prerelease.length < b.prerelease.length ? -1 : 1;
  return 0;
}

export function compare(a: string, b: string): number {
  return compareVersions(parse(a), parse(b));
}

// ── Range types ────────────────────────────────────────────────────────────

interface Comp {
  op: "<" | "<=" | ">" | ">=" | "=";
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
}

interface PartialInfo {
  parts: (number | null)[];
  prerelease: (string | number)[];
}

// ── Range parsing ──────────────────────────────────────────────────────────

function parseRange(range: string): Comp[][] {
  return range.split("||").map((s) => parseSet(s));
}

function parseSet(setStr: string): Comp[] {
  const trimmed = setStr.trim();
  if (trimmed === "")
    return [{ op: ">=", major: 0, minor: 0, patch: 0, prerelease: [] }];

  const tokens = trimmed.split(/\s+/);

  // Hyphen range: exactly 3 tokens, middle is a lone "-"
  if (tokens.length === 3 && tokens[1] === "-")
    return parseHyphenRange(tokens[0], tokens[2]);

  // Any lone "-" that is not part of a hyphen range is invalid
  for (const t of tokens) {
    if (t === "-") throw new SyntaxError("Lone '-' in range");
  }

  const comps: Comp[] = [];
  for (const token of tokens) {
    for (const c of parseItem(token)) comps.push(c);
  }
  if (comps.length === 0)
    return [{ op: ">=", major: 0, minor: 0, patch: 0, prerelease: [] }];
  return comps;
}

function parseHyphenRange(aStr: string, bStr: string): Comp[] {
  const a = parsePartial(aStr);
  const b = parsePartial(bStr);
  if (a.parts[0] === null)
    throw new SyntaxError(`Hyphen range left must start with number: ${aStr}`);
  if (b.parts[0] === null)
    throw new SyntaxError(`Hyphen range right must start with number: ${bStr}`);

  const fA = toFloor(a);
  const comps: Comp[] = [
    { op: ">=", ...fA },
  ];

  const bThree = b.parts.length === 3 && b.parts.every((p) => p !== null);
  if (bThree) {
    const fB = toFloor(b);
    comps.push({ op: "<=", ...fB });
  } else {
    const nB = toNext(b);
    comps.push({ op: "<", ...nB, prerelease: [] });
  }
  return comps;
}

function parseItem(token: string): Comp[] {
  let op: string | null = null;
  let rest = token;

  if (token.startsWith(">=")) {
    op = ">=";
    rest = token.slice(2);
  } else if (token.startsWith("<=")) {
    op = "<=";
    rest = token.slice(2);
  } else if (token.startsWith(">")) {
    op = ">";
    rest = token.slice(1);
  } else if (token.startsWith("<")) {
    op = "<";
    rest = token.slice(1);
  } else if (token.startsWith("^")) {
    op = "^";
    rest = token.slice(1);
  } else if (token.startsWith("~")) {
    op = "~";
    rest = token.slice(1);
  } else if (token.startsWith("=")) {
    op = "=";
    rest = token.slice(1);
  }

  // Operator before a wildcard-first or empty partial is invalid
  if (
    op !== null &&
    (rest === "" || rest[0] === "x" || rest[0] === "X" || rest[0] === "*")
  ) {
    throw new SyntaxError(`Operator before wildcard or empty partial: ${token}`);
  }

  const p = parsePartial(rest);

  // Bare wildcard-only item (no operator) → >=0.0.0
  if (op === null && p.parts.every((x) => x === null))
    return [{ op: ">=", major: 0, minor: 0, patch: 0, prerelease: [] }];

  const three = p.parts.length === 3 && p.parts.every((x) => x !== null);
  const floor = toFloor(p);
  const next = toNext(p);

  switch (op) {
    case null:
    case "=":
      if (three)
        return [{ op: "=", ...floor }];
      return [
        { op: ">=", ...floor },
        { op: "<", major: next.major, minor: next.minor, patch: next.patch, prerelease: [] },
      ];

    case ">":
      if (three) return [{ op: ">", ...floor }];
      return [{ op: ">=", major: next.major, minor: next.minor, patch: next.patch, prerelease: [] }];

    case ">=":
      return [{ op: ">=", ...floor }];

    case "<":
      return [{ op: "<", ...floor }];

    case "<=":
      if (three) return [{ op: "<=", ...floor }];
      return [{ op: "<", major: next.major, minor: next.minor, patch: next.patch, prerelease: [] }];

    case "~": {
      const lower: Comp = { op: ">=", ...floor };
      let upper: Comp;
      if (p.parts.length > 1 && p.parts[1] !== null) {
        upper = {
          op: "<",
          major: floor.major,
          minor: (p.parts[1] as number) + 1,
          patch: 0,
          prerelease: [],
        };
      } else {
        upper = {
          op: "<",
          major: floor.major + 1,
          minor: 0,
          patch: 0,
          prerelease: [],
        };
      }
      return [lower, upper];
    }

    case "^": {
      const lower: Comp = { op: ">=", ...floor };
      const uv = toCaretUpper(p);
      return [lower, { op: "<", ...uv, prerelease: [] }];
    }

    default:
      throw new SyntaxError(`Unknown operator in: ${token}`);
  }
}

function parsePartial(str: string): PartialInfo {
  if (str === "") throw new SyntaxError("Empty partial");

  let rest = str;

  // ── build ──
  const plusIdx = rest.indexOf("+");
  let hasBuild = false;
  if (plusIdx !== -1) {
    hasBuild = true;
    const bStr = rest.slice(plusIdx + 1);
    if (bStr === "") throw new SyntaxError("Empty build");
    for (const id of bStr.split(".")) {
      if (id === "" || !/^[0-9A-Za-z-]+$/.test(id))
        throw new SyntaxError(`Invalid build identifier: ${id}`);
    }
    rest = rest.slice(0, plusIdx);
  }

  // ── prerelease ──
  let prerelease: (string | number)[] = [];
  let hasPre = false;
  const dashIdx = rest.indexOf("-");
  if (dashIdx !== -1) {
    hasPre = true;
    const pStr = rest.slice(dashIdx + 1);
    if (pStr === "") throw new SyntaxError("Empty prerelease");
    rest = rest.slice(0, dashIdx);
    for (const id of pStr.split(".")) {
      if (id === "" || !/^[0-9A-Za-z-]+$/.test(id))
        throw new SyntaxError(`Invalid prerelease identifier: ${id}`);
    }
    prerelease = pStr.split(".").map((id) => {
      if (/^\d+$/.test(id)) {
        if (id.length > 1 && id[0] === "0")
          throw new SyntaxError(`Leading zero in numeric prerelease: ${id}`);
        return parseInt(id, 10);
      }
      return id;
    });
  }

  // ── base ──
  const baseParts = rest.split(".");
  if (baseParts.length === 0 || baseParts.length > 3)
    throw new SyntaxError(`Invalid partial: ${str}`);

  const parts: (number | null)[] = [];
  let seenWc = false;
  for (const part of baseParts) {
    if (part === "") throw new SyntaxError(`Empty part in partial: ${str}`);
    if (part === "x" || part === "X" || part === "*") {
      parts.push(null);
      seenWc = true;
    } else {
      if (seenWc) throw new SyntaxError(`Number after wildcard: ${str}`);
      if (!/^(0|[1-9]\d*)$/.test(part))
        throw new SyntaxError(`Invalid number in partial: ${part}`);
      parts.push(parseInt(part, 10));
    }
  }

  // Prerelease / build only allowed with exactly three numeric parts
  if ((hasPre || hasBuild) && (parts.length !== 3 || parts.some((x) => x === null)))
    throw new SyntaxError("Prerelease/build only with three numeric parts");

  return { parts, prerelease };
}

// ── Helpers ────────────────────────────────────────────────────────────────

function toFloor(p: PartialInfo): {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
} {
  return {
    major: p.parts[0] ?? 0,
    minor: p.parts[1] ?? 0,
    patch: p.parts[2] ?? 0,
    prerelease: p.prerelease,
  };
}

function toNext(p: PartialInfo): {
  major: number;
  minor: number;
  patch: number;
} {
  let lastIdx = -1;
  for (let i = p.parts.length - 1; i >= 0; i--) {
    if (p.parts[i] !== null) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx === -1) return { major: 0, minor: 0, patch: 0 };

  const r = [0, 0, 0];
  for (let i = 0; i < p.parts.length; i++)
    if (p.parts[i] !== null) r[i] = p.parts[i] as number;
  r[lastIdx]++;
  for (let i = lastIdx + 1; i < 3; i++) r[i] = 0;
  return { major: r[0], minor: r[1], patch: r[2] };
}

function toCaretUpper(p: PartialInfo): {
  major: number;
  minor: number;
  patch: number;
} {
  const nums: (number | null)[] = [null, null, null];
  for (let i = 0; i < p.parts.length; i++) nums[i] = p.parts[i];

  let raiseIdx = -1;
  for (let i = 0; i < p.parts.length; i++) {
    if (nums[i] !== null && nums[i] !== 0) {
      raiseIdx = i;
      break;
    }
  }
  if (raiseIdx === -1) raiseIdx = p.parts.length - 1;

  const r = [0, 0, 0];
  r[raiseIdx] = (nums[raiseIdx] as number) + 1;
  return { major: r[0], minor: r[1], patch: r[2] };
}

// ── Satisfaction ───────────────────────────────────────────────────────────

function satisfiesSet(v: Version, comps: Comp[]): boolean {
  for (const c of comps) {
    const cv: Version = {
      major: c.major,
      minor: c.minor,
      patch: c.patch,
      prerelease: c.prerelease,
      build: [],
    };
    const cmp = compareVersions(v, cv);
    switch (c.op) {
      case ">=":
        if (cmp < 0) return false;
        break;
      case ">":
        if (cmp <= 0) return false;
        break;
      case "<=":
        if (cmp > 0) return false;
        break;
      case "<":
        if (cmp >= 0) return false;
        break;
      case "=":
        if (cmp !== 0) return false;
        break;
    }
  }

  // Prerelease gate: a version carrying a prerelease satisfies a set only
  // when at least one comparator in that set also carries a prerelease with
  // the same major.minor.patch.
  if (v.prerelease.length > 0) {
    const hasMatch = comps.some(
      (c) =>
        c.prerelease.length > 0 &&
        c.major === v.major &&
        c.minor === v.minor &&
        c.patch === v.patch,
    );
    if (!hasMatch) return false;
  }

  return true;
}

export function satisfies(version: string, range: string): boolean {
  const v = parse(version);
  const sets = parseRange(range);
  return sets.some((set) => satisfiesSet(v, set));
}

export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const sets = parseRange(range);
  const parsed = versions.map((s) => ({ str: s, v: parse(s) }));

  let best: { str: string; v: Version } | null = null;
  for (const p of parsed) {
    if (sets.some((set) => satisfiesSet(p.v, set))) {
      if (best === null || compareVersions(p.v, best.v) > 0) {
        best = p;
      }
    }
  }
  return best !== null ? best.str : null;
}
