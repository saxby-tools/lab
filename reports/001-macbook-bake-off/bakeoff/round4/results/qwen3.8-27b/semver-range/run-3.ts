export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

// ── helpers ──────────────────────────────────────────────────────────

function parseNumber(s: string, ctx: string): number {
  if (!/^[0-9]+$/.test(s)) {
    throw new SyntaxError(`Invalid number "${s}" in ${ctx}`);
  }
  if (s.length > 1 && s[0] === "0") {
    throw new SyntaxError(`Leading zero in "${s}" in ${ctx}`);
  }
  return Number(s);
}

function parseIdentifiers(
  s: string,
  ctx: string,
  numeric: boolean,
): (string | number)[] {
  if (s === "") return [];
  const parts = s.split(".");
  const out: (string | number)[] = [];
  for (const p of parts) {
    if (p.length === 0) throw new SyntaxError(`Empty identifier in ${ctx}`);
    if (!/^[0-9A-Za-z-]+$/.test(p)) {
      throw new SyntaxError(`Invalid identifier "${p}" in ${ctx}`);
    }
    if (numeric && /^[0-9]+$/.test(p)) {
      if (p.length > 1 && p[0] === "0") {
        throw new SyntaxError(
          `Leading zero in numeric identifier "${p}" in ${ctx}`,
        );
      }
      out.push(Number(p));
    } else {
      out.push(p);
    }
  }
  return out;
}

// ── version parsing ──────────────────────────────────────────────────

export function parse(version: string): Version {
  let rest = version;
  let buildStr = "";
  const plusIdx = rest.indexOf("+");
  if (plusIdx !== -1) {
    buildStr = rest.slice(plusIdx + 1);
    rest = rest.slice(0, plusIdx);
  }

  let core = rest;
  let preStr = "";
  const dashIdx = rest.indexOf("-");
  if (dashIdx !== -1) {
    preStr = rest.slice(dashIdx + 1);
    core = rest.slice(0, dashIdx);
  }

  const coreParts = core.split(".");
  if (coreParts.length !== 3) {
    throw new SyntaxError(`Invalid version: "${version}"`);
  }
  const major = parseNumber(coreParts[0], version);
  const minor = parseNumber(coreParts[1], version);
  const patch = parseNumber(coreParts[2], version);

  let prerelease: (string | number)[] = [];
  if (dashIdx !== -1) {
    if (preStr === "") throw new SyntaxError(`Empty prerelease in "${version}"`);
    prerelease = parseIdentifiers(preStr, version, true);
  }

  let build: string[] = [];
  if (plusIdx !== -1) {
    if (buildStr === "") throw new SyntaxError(`Empty build in "${version}"`);
    for (const p of buildStr.split(".")) {
      if (p.length === 0 || !/^[0-9A-Za-z-]+$/.test(p)) {
        throw new SyntaxError(`Invalid build identifier in "${version}"`);
      }
      build.push(p);
    }
  }

  return { major, minor, patch, prerelease, build };
}

// ── comparison ───────────────────────────────────────────────────────

function versionCompare(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const pa = a.prerelease;
  const pb = b.prerelease;

  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;

  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const ai = pa[i];
    const bi = pb[i];
    const aNum = typeof ai === "number";
    const bNum = typeof bi === "number";

    if (aNum && bNum) {
      if (ai !== bi) return (ai as number) < (bi as number) ? -1 : 1;
    } else if (aNum && !bNum) {
      return -1;
    } else if (!aNum && bNum) {
      return 1;
    } else {
      const as = ai as string;
      const bs = bi as string;
      if (as !== bs) return as < bs ? -1 : 1;
    }
  }

  if (pa.length !== pb.length) return pa.length < pb.length ? -1 : 1;
  return 0;
}

export function compare(a: string, b: string): number {
  return versionCompare(parse(a), parse(b));
}

// ── range parsing ────────────────────────────────────────────────────

interface Comparator {
  op: "<" | "<=" | ">" | ">=" | "=";
  version: Version;
}

interface ParsedPartial {
  numbers: (number | null)[]; // null = wildcard
  prerelease: (string | number)[];
}

function parsePartial(str: string): ParsedPartial {
  let rest = str;
  let buildStr = "";
  const plusIdx = rest.indexOf("+");
  if (plusIdx !== -1) {
    buildStr = rest.slice(plusIdx + 1);
    rest = rest.slice(0, plusIdx);
  }

  let core = rest;
  let preStr = "";
  const dashIdx = rest.indexOf("-");
  if (dashIdx !== -1) {
    preStr = rest.slice(dashIdx + 1);
    core = rest.slice(0, dashIdx);
  }

  const coreParts = core.split(".");
  if (coreParts.length < 1 || coreParts.length > 3) {
    throw new SyntaxError(`Invalid partial: "${str}"`);
  }

  const numbers: (number | null)[] = [];
  let seenWildcard = false;
  for (const p of coreParts) {
    if (p === "x" || p === "X" || p === "*") {
      numbers.push(null);
      seenWildcard = true;
    } else {
      if (seenWildcard) {
        throw new SyntaxError(
          `Number after wildcard in partial: "${str}"`,
        );
      }
      numbers.push(parseNumber(p, str));
    }
  }

  let prerelease: (string | number)[] = [];
  if (dashIdx !== -1) {
    if (preStr === "") {
      throw new SyntaxError(`Empty prerelease in partial: "${str}"`);
    }
    if (numbers.length !== 3 || numbers.some((n) => n === null)) {
      throw new SyntaxError(
        `Prerelease only valid on full 3-number partial: "${str}"`,
      );
    }
    prerelease = parseIdentifiers(preStr, str, true);
  }

  if (plusIdx !== -1) {
    if (buildStr === "") {
      throw new SyntaxError(`Empty build in partial: "${str}"`);
    }
    for (const p of buildStr.split(".")) {
      if (p.length === 0 || !/^[0-9A-Za-z-]+$/.test(p)) {
        throw new SyntaxError(`Invalid build in partial: "${str}"`);
      }
    }
  }

  return { numbers, prerelease };
}

function floorOf(p: ParsedPartial): Version {
  return {
    major: p.numbers[0] ?? 0,
    minor: p.numbers[1] ?? 0,
    patch: p.numbers[2] ?? 0,
    prerelease: [...p.prerelease],
    build: [],
  };
}

function nextOf(p: ParsedPartial): Version {
  const m = p.numbers[0] ?? 0;
  const n = p.numbers[1] ?? 0;
  const pt = p.numbers[2] ?? 0;

  let lastNum = -1;
  for (let i = p.numbers.length - 1; i >= 0; i--) {
    if (p.numbers[i] !== null) {
      lastNum = i;
      break;
    }
  }

  let rm = m,
    rn = n,
    rp = pt;
  if (lastNum === 0) {
    rm = m + 1;
    rn = 0;
    rp = 0;
  } else if (lastNum === 1) {
    rn = n + 1;
    rp = 0;
  } else if (lastNum === 2) {
    rp = pt + 1;
  }

  return { major: rm, minor: rn, patch: rp, prerelease: [], build: [] };
}

function caretUpper(p: ParsedPartial): Version {
  const m = p.numbers[0] ?? 0;
  const n = p.numbers[1] ?? 0;
  const pt = p.numbers[2] ?? 0;

  // find leftmost non-zero
  let idx = -1;
  for (let i = 0; i < p.numbers.length; i++) {
    const v = p.numbers[i];
    if (v !== null && v > 0) {
      idx = i;
      break;
    }
  }

  let rm = m,
    rn = n,
    rp = pt;

  if (idx === -1) {
    // all given numbers are 0 – raise the last given
    let lastGiven = -1;
    for (let i = p.numbers.length - 1; i >= 0; i--) {
      if (p.numbers[i] !== null) {
        lastGiven = i;
        break;
      }
    }
    if (lastGiven === 0) {
      rm = m + 1;
      rn = 0;
      rp = 0;
    } else if (lastGiven === 1) {
      rn = n + 1;
      rp = 0;
    } else if (lastGiven === 2) {
      rp = pt + 1;
    }
  } else {
    if (idx === 0) {
      rm = m + 1;
      rn = 0;
      rp = 0;
    } else if (idx === 1) {
      rn = n + 1;
      rp = 0;
    } else {
      rp = pt + 1;
    }
  }

  return { major: rm, minor: rn, patch: rp, prerelease: [], build: [] };
}

function tildeUpper(p: ParsedPartial): Version {
  const m = p.numbers[0] ?? 0;
  const n = p.numbers[1] ?? 0;

  if (p.numbers.length >= 2 && p.numbers[1] !== null) {
    return { major: m, minor: n + 1, patch: 0, prerelease: [], build: [] };
  }
  return { major: m + 1, minor: 0, patch: 0, prerelease: [], build: [] };
}

function isFull(p: ParsedPartial): boolean {
  return p.numbers.length === 3 && p.numbers.every((n) => n !== null);
}

function itemToComps(op: string, p: ParsedPartial): Comparator[] {
  if (op !== "" && p.numbers[0] === null) {
    throw new SyntaxError(`Operator "${op}" before wildcard partial`);
  }

  if (op === "^") {
    return [
      { op: ">=", version: floorOf(p) },
      { op: "<", version: caretUpper(p) },
    ];
  }
  if (op === "~") {
    return [
      { op: ">=", version: floorOf(p) },
      { op: "<", version: tildeUpper(p) },
    ];
  }
  if (op === "" || op === "=") {
    if (isFull(p)) return [{ op: "=", version: floorOf(p) }];
    return [
      { op: ">=", version: floorOf(p) },
      { op: "<", version: nextOf(p) },
    ];
  }
  if (op === ">") {
    if (isFull(p)) return [{ op: ">", version: floorOf(p) }];
    return [{ op: ">=", version: nextOf(p) }];
  }
  if (op === ">=") {
    return [{ op: ">=", version: floorOf(p) }];
  }
  if (op === "<") {
    return [{ op: "<", version: floorOf(p) }];
  }
  if (op === "<=") {
    if (isFull(p)) return [{ op: "<=", version: floorOf(p) }];
    return [{ op: "<", version: nextOf(p) }];
  }
  throw new SyntaxError(`Unknown operator: "${op}"`);
}

function parseSet(setStr: string): Comparator[] {
  const trimmed = setStr.trim();
  if (trimmed === "") {
    return [
      {
        op: ">=",
        version: { major: 0, minor: 0, patch: 0, prerelease: [], build: [] },
      },
    ];
  }

  const tokens = trimmed.split(/\s+/);

  // hyphen range: exactly three items, middle is "-"
  if (tokens.length === 3 && tokens[1] === "-") {
    const pa = parsePartial(tokens[0]);
    const pb = parsePartial(tokens[2]);
    if (pa.numbers[0] === null || pb.numbers[0] === null) {
      throw new SyntaxError(
        `Hyphen range ends must start with a number: "${setStr}"`,
      );
    }
    const comps: Comparator[] = [{ op: ">=", version: floorOf(pa) }];
    if (isFull(pb)) {
      comps.push({ op: "<=", version: floorOf(pb) });
    } else {
      comps.push({ op: "<", version: nextOf(pb) });
    }
    return comps;
  }

  // lone hyphen anywhere else
  for (const t of tokens) {
    if (t === "-") {
      throw new SyntaxError(`Lone hyphen in range: "${setStr}"`);
    }
  }

  const comps: Comparator[] = [];
  for (const token of tokens) {
    let op = "";
    let rest = token;
    if (token.startsWith("<=")) {
      op = "<=";
      rest = token.slice(2);
    } else if (token.startsWith(">=")) {
      op = ">=";
      rest = token.slice(2);
    } else if (token.startsWith("<")) {
      op = "<";
      rest = token.slice(1);
    } else if (token.startsWith(">")) {
      op = ">";
      rest = token.slice(1);
    } else if (token.startsWith("=")) {
      op = "=";
      rest = token.slice(1);
    } else if (token.startsWith("^")) {
      op = "^";
      rest = token.slice(1);
    } else if (token.startsWith("~")) {
      op = "~";
      rest = token.slice(1);
    }

    if (rest === "") {
      throw new SyntaxError(`Empty partial after operator: "${token}"`);
    }

    const partial = parsePartial(rest);

    // all-wildcard with no operator → >=0.0.0
    if (op === "" && partial.numbers.every((n) => n === null)) {
      comps.push({
        op: ">=",
        version: { major: 0, minor: 0, patch: 0, prerelease: [], build: [] },
      });
      continue;
    }

    for (const c of itemToComps(op, partial)) {
      comps.push(c);
    }
  }

  return comps;
}

// ── matching ─────────────────────────────────────────────────────────

function matchesComparator(v: Version, c: Comparator): boolean {
  const cmp = versionCompare(v, c.version);
  switch (c.op) {
    case ">=":
      return cmp >= 0;
    case ">":
      return cmp > 0;
    case "<=":
      return cmp <= 0;
    case "<":
      return cmp < 0;
    case "=":
      return cmp === 0;
  }
  throw new SyntaxError("Unreachable");
}

function matchesSet(v: Version, comps: Comparator[]): boolean {
  for (const c of comps) {
    if (!matchesComparator(v, c)) return false;
  }
  // prerelease gate
  if (v.prerelease.length > 0) {
    let ok = false;
    for (const c of comps) {
      if (
        c.version.prerelease.length > 0 &&
        c.version.major === v.major &&
        c.version.minor === v.minor &&
        c.version.patch === v.patch
      ) {
        ok = true;
        break;
      }
    }
    if (!ok) return false;
  }
  return true;
}

// ── public API ───────────────────────────────────────────────────────

export function satisfies(version: string, range: string): boolean {
  const v = parse(version);
  const sets = range.split("||").map((s) => parseSet(s));
  for (const comps of sets) {
    if (matchesSet(v, comps)) return true;
  }
  return false;
}

export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const parsed = versions.map((s: string) => ({ str: s, v: parse(s) }));
  const sets = range.split("||").map((s) => parseSet(s));

  let best: { str: string; v: Version } | null = null;
  for (const item of parsed) {
    let match = false;
    for (const comps of sets) {
      if (matchesSet(item.v, comps)) {
        match = true;
        break;
      }
    }
    if (!match) continue;
    if (best === null) {
      best = item;
    } else {
      const c = versionCompare(item.v, best.v);
      if (c > 0) best = item;
      // c === 0 → keep first; c < 0 → keep current best
    }
  }
  return best ? best.str : null;
}
