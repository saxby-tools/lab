export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

const NUMERIC_PART_RE = /^(0|[1-9]\d*)$/;
const IDENTIFIER_RE = /^[0-9A-Za-z-]+$/;
const ALL_DIGITS_RE = /^[0-9]+$/;

function invalid(message: string): never {
  throw new SyntaxError(message);
}

function parsePrereleaseIdentifiers(input: string): (string | number)[] {
  if (input.length === 0) invalid("Empty prerelease");
  const parts = input.split(".");
  const result: (string | number)[] = [];
  for (const part of parts) {
    if (part.length === 0 || !IDENTIFIER_RE.test(part)) {
      invalid(`Invalid prerelease identifier: ${part}`);
    }
    if (ALL_DIGITS_RE.test(part)) {
      if (part.length > 1 && part.charAt(0) === "0") {
        invalid(`Numeric prerelease identifier with leading zero: ${part}`);
      }
      result.push(Number(part));
    } else {
      result.push(part);
    }
  }
  return result;
}

function parseBuildIdentifiers(input: string): string[] {
  if (input.length === 0) invalid("Empty build");
  const parts = input.split(".");
  for (const part of parts) {
    if (part.length === 0 || !IDENTIFIER_RE.test(part)) {
      invalid(`Invalid build identifier: ${part}`);
    }
  }
  return parts;
}

function parseVersionString(version: string): Version {
  if (typeof version !== "string") invalid("Version must be a string");
  let rest = version;
  let build: string[] = [];
  const plusIndex = rest.indexOf("+");
  if (plusIndex !== -1) {
    const buildStr = rest.slice(plusIndex + 1);
    if (buildStr.length === 0) invalid("Empty build");
    build = parseBuildIdentifiers(buildStr);
    rest = rest.slice(0, plusIndex);
  }
  let prerelease: (string | number)[] = [];
  const dashIndex = rest.indexOf("-");
  if (dashIndex !== -1) {
    const prereleaseStr = rest.slice(dashIndex + 1);
    if (prereleaseStr.length === 0) invalid("Empty prerelease");
    prerelease = parsePrereleaseIdentifiers(prereleaseStr);
    rest = rest.slice(0, dashIndex);
  }
  const coreParts = rest.split(".");
  if (coreParts.length !== 3) invalid(`Invalid version: ${version}`);
  const numbers: number[] = [];
  for (const part of coreParts) {
    if (!NUMERIC_PART_RE.test(part)) {
      invalid(`Invalid version number: ${part}`);
    }
    numbers.push(Number(part));
  }
  return {
    major: numbers[0] ?? 0,
    minor: numbers[1] ?? 0,
    patch: numbers[2] ?? 0,
    prerelease,
    build,
  };
}

function compareVersionObjects(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const av = a.prerelease[i];
    const bv = b.prerelease[i];
    if (av === bv) continue;
    if (typeof av === "number" && typeof bv === "number") {
      return av < bv ? -1 : 1;
    }
    if (typeof av === "number") return -1;
    if (typeof bv === "number") return 1;
    return (av as string) < (bv as string) ? -1 : 1;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

export function parse(version: string): Version {
  return parseVersionString(version);
}

export function compare(a: string, b: string): number {
  return compareVersionObjects(
    parseVersionString(a),
    parseVersionString(b),
  );
}

interface Partial {
  numbers: number[];
  prerelease: (string | number)[];
}

function parsePartialString(input: string): Partial {
  if (input.length === 0) invalid("Empty partial");
  let rest = input;
  let buildStr: string | null = null;
  const plusIndex = rest.indexOf("+");
  if (plusIndex !== -1) {
    buildStr = rest.slice(plusIndex + 1);
    if (buildStr.length === 0) invalid("Empty build");
    rest = rest.slice(0, plusIndex);
  }
  let prereleaseStr: string | null = null;
  const dashIndex = rest.indexOf("-");
  if (dashIndex !== -1) {
    prereleaseStr = rest.slice(dashIndex + 1);
    if (prereleaseStr.length === 0) invalid("Empty prerelease");
    rest = rest.slice(0, dashIndex);
  }
  const coreParts = rest.split(".");
  if (coreParts.length < 1 || coreParts.length > 3) {
    invalid(`Invalid partial: ${input}`);
  }
  const numbers: number[] = [];
  let seenWildcard = false;
  for (const part of coreParts) {
    if (part === "x" || part === "X" || part === "*") {
      seenWildcard = true;
    } else if (NUMERIC_PART_RE.test(part)) {
      if (seenWildcard) {
        invalid(`Number after wildcard in partial: ${input}`);
      }
      numbers.push(Number(part));
    } else {
      invalid(`Invalid partial part: ${part}`);
    }
  }
  if (
    (prereleaseStr !== null || buildStr !== null) && numbers.length !== 3
  ) {
    invalid(`Prerelease or build only allowed with three numbers: ${input}`);
  }
  let prerelease: (string | number)[] = [];
  if (prereleaseStr !== null) {
    prerelease = parsePrereleaseIdentifiers(prereleaseStr);
  }
  if (buildStr !== null) {
    // Validate build, then ignore it.
    parseBuildIdentifiers(buildStr);
  }
  return { numbers, prerelease };
}

type ComparatorOperator = "<" | "<=" | ">" | ">=" | "=";

interface Comparator {
  op: ComparatorOperator;
  version: Version;
}

function makeVersion(
  major: number,
  minor: number,
  patch: number,
  prerelease: (string | number)[] = [],
): Version {
  return { major, minor, patch, prerelease, build: [] };
}

function floorVersion(p: Partial): Version {
  return makeVersion(
    p.numbers[0] ?? 0,
    p.numbers[1] ?? 0,
    p.numbers[2] ?? 0,
    p.prerelease,
  );
}

function nextVersion(p: Partial): Version {
  const n = p.numbers.length;
  if (n === 0) invalid("Next version requires a number");
  const parts = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    parts[i] = p.numbers[i] ?? 0;
  }
  parts[n - 1] = (p.numbers[n - 1] ?? 0) + 1;
  return makeVersion(parts[0], parts[1], parts[2], []);
}

function expandItem(token: string): Comparator[] {
  let op: string | null = null;
  let partialStr = token;
  if (token.startsWith("<=") || token.startsWith(">=")) {
    op = token.slice(0, 2);
    partialStr = token.slice(2);
  } else if (
    token.length > 0 &&
    (token.charAt(0) === "<" || token.charAt(0) === ">" ||
      token.charAt(0) === "=" || token.charAt(0) === "^" ||
      token.charAt(0) === "~")
  ) {
    op = token.charAt(0);
    partialStr = token.slice(1);
  }
  if (partialStr.length === 0) invalid(`Invalid comparator: ${token}`);

  const partial = parsePartialString(partialStr);

  if (partial.numbers.length === 0) {
    if (op !== null) invalid(`Operator before wildcard: ${token}`);
    return [{ op: ">=", version: makeVersion(0, 0, 0) }];
  }

  const floor = floorVersion(partial);
  const n = partial.numbers.length;

  if (op === null || op === "=") {
    if (n === 3) return [{ op: "=", version: floor }];
    return [
      { op: ">=", version: floor },
      { op: "<", version: nextVersion(partial) },
    ];
  }
  if (op === ">") {
    if (n === 3) return [{ op: ">", version: floor }];
    return [{ op: ">=", version: nextVersion(partial) }];
  }
  if (op === ">=") {
    return [{ op: ">=", version: floor }];
  }
  if (op === "<") {
    return [{ op: "<", version: floor }];
  }
  if (op === "<=") {
    if (n === 3) return [{ op: "<=", version: floor }];
    return [{ op: "<", version: nextVersion(partial) }];
  }
  if (op === "~") {
    const upper = n >= 2
      ? makeVersion(
        partial.numbers[0] ?? 0,
        (partial.numbers[1] ?? 0) + 1,
        0,
      )
      : makeVersion((partial.numbers[0] ?? 0) + 1, 0, 0);
    return [
      { op: ">=", version: floor },
      { op: "<", version: upper },
    ];
  }
  if (op === "^") {
    let idx = -1;
    for (let i = 0; i < n; i++) {
      if ((partial.numbers[i] ?? 0) !== 0) {
        idx = i;
        break;
      }
    }
    if (idx === -1) idx = n - 1;
    const upperParts = [0, 0, 0];
    upperParts[idx] = (partial.numbers[idx] ?? 0) + 1;
    const upper = makeVersion(upperParts[0], upperParts[1], upperParts[2]);
    return [
      { op: ">=", version: floor },
      { op: "<", version: upper },
    ];
  }
  return invalid(`Invalid operator: ${op}`);
}

function hasOperatorPrefix(token: string): boolean {
  return token.startsWith("<=") || token.startsWith(">=") ||
    (token.length > 0 &&
      (token.charAt(0) === "<" || token.charAt(0) === ">" ||
        token.charAt(0) === "=" || token.charAt(0) === "^" ||
        token.charAt(0) === "~"));
}

function expandHyphen(aToken: string, bToken: string): Comparator[] {
  if (hasOperatorPrefix(aToken) || hasOperatorPrefix(bToken)) {
    invalid("Hyphen range bounds must not have operators");
  }
  const a = parsePartialString(aToken);
  const b = parsePartialString(bToken);
  if (a.numbers.length === 0 || b.numbers.length === 0) {
    invalid("Hyphen range bounds must start with a number");
  }
  const lower: Comparator = { op: ">=", version: floorVersion(a) };
  const upper: Comparator = b.numbers.length === 3
    ? { op: "<=", version: floorVersion(b) }
    : { op: "<", version: nextVersion(b) };
  return [lower, upper];
}

function parseSet(setStr: string): Comparator[] {
  const trimmed = setStr.replace(/^ +/, "").replace(/ +$/, "");
  if (trimmed.length === 0) {
    return [{ op: ">=", version: makeVersion(0, 0, 0) }];
  }
  const tokens = trimmed.split(/ +/);
  if (tokens.length === 3 && tokens[1] === "-") {
    return expandHyphen(tokens[0] as string, tokens[2] as string);
  }
  for (const token of tokens) {
    if (token === "-") invalid("Lone '-' in range");
  }
  const comparators: Comparator[] = [];
  for (const token of tokens) {
    comparators.push(...expandItem(token));
  }
  return comparators;
}

function parseRange(range: string): Comparator[][] {
  if (typeof range !== "string") invalid("Range must be a string");
  const parts = range.split("||");
  const sets: Comparator[][] = [];
  for (const part of parts) {
    sets.push(parseSet(part));
  }
  return sets;
}

function testComparator(version: Version, comparator: Comparator): boolean {
  const cmp = compareVersionObjects(version, comparator.version);
  switch (comparator.op) {
    case "<":
      return cmp < 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case ">=":
      return cmp >= 0;
    case "=":
      return cmp === 0;
  }
}

function satisfiesParsed(version: Version, sets: Comparator[][]): boolean {
  for (const set of sets) {
    let allPass = true;
    for (const comp of set) {
      if (!testComparator(version, comp)) {
        allPass = false;
        break;
      }
    }
    if (!allPass) continue;
    if (version.prerelease.length > 0) {
      const allowed = set.some((comp) =>
        comp.version.prerelease.length > 0 &&
        comp.version.major === version.major &&
        comp.version.minor === version.minor &&
        comp.version.patch === version.patch
      );
      if (!allowed) continue;
    }
    return true;
  }
  return false;
}

export function satisfies(version: string, range: string): boolean {
  const parsedVersion = parseVersionString(version);
  const sets = parseRange(range);
  return satisfiesParsed(parsedVersion, sets);
}

export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const sets = parseRange(range);
  const parsedVersions = versions.map((v) => ({
    original: v,
    parsed: parseVersionString(v),
  }));
  let best: { original: string; parsed: Version } | null = null;
  for (const entry of parsedVersions) {
    if (!satisfiesParsed(entry.parsed, sets)) continue;
    if (best === null || compareVersionObjects(entry.parsed, best.parsed) > 0) {
      best = entry;
    }
  }
  return best ? best.original : null;
}
