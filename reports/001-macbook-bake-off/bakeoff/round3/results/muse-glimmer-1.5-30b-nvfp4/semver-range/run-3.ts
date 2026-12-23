export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

type ComparatorOp = "<" | "<=" | ">" | ">=" | "=";

interface Comparator {
  op: ComparatorOp;
  version: Version;
}

interface PartialInfo {
  numbers: number[];
  prerelease: (string | number)[];
}

function fail(message: string): never {
  throw new SyntaxError(message);
}

const IDENTIFIER_RE = /^[0-9A-Za-z-]+$/;
const DIGITS_RE = /^\d+$/;
const VERSION_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseCoreNumber(text: string): number {
  if (text.length > 1 && text[0] === "0") {
    fail(`Invalid leading zero in number: ${text}`);
  }
  return Number(text);
}

function parsePrereleaseString(text: string): (string | number)[] {
  if (text === "") fail("Empty prerelease");
  const parts = text.split(".");
  const result: (string | number)[] = [];
  for (const part of parts) {
    if (part === "" || !IDENTIFIER_RE.test(part)) {
      fail(`Invalid prerelease identifier: ${part}`);
    }
    if (DIGITS_RE.test(part)) {
      if (part.length > 1 && part[0] === "0") {
        fail(`Invalid leading zero in numeric prerelease identifier: ${part}`);
      }
      result.push(Number(part));
    } else {
      result.push(part);
    }
  }
  return result;
}

function parseBuildString(text: string): string[] {
  if (text === "") fail("Empty build");
  const parts = text.split(".");
  for (const part of parts) {
    if (part === "" || !IDENTIFIER_RE.test(part)) {
      fail(`Invalid build identifier: ${part}`);
    }
  }
  return parts;
}

export function parse(version: string): Version {
  if (typeof version !== "string") fail("Version must be a string");
  const match = VERSION_RE.exec(version);
  if (!match) fail(`Invalid version: ${version}`);

  const major = parseCoreNumber(match[1]);
  const minor = parseCoreNumber(match[2]);
  const patch = parseCoreNumber(match[3]);
  const prerelease = match[4] !== undefined
    ? parsePrereleaseString(match[4])
    : [];
  const build = match[5] !== undefined ? parseBuildString(match[5]) : [];

  return { major, minor, patch, prerelease, build };
}

function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aIsNum = typeof ai === "number";
    const bIsNum = typeof bi === "number";
    if (aIsNum && bIsNum) {
      return (ai as number) < (bi as number) ? -1 : 1;
    }
    if (aIsNum) return -1;
    if (bIsNum) return 1;
    return (ai as string) < (bi as string) ? -1 : 1;
  }

  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

export function compare(a: string, b: string): number {
  return compareVersions(parse(a), parse(b));
}

function parsePartial(text: string): PartialInfo {
  if (text === "") fail("Empty partial");

  let rest = text;
  let buildText: string | undefined;
  const plusIndex = rest.indexOf("+");
  if (plusIndex !== -1) {
    buildText = rest.slice(plusIndex + 1);
    rest = rest.slice(0, plusIndex);
    // Validate build; its value is ignored.
    parseBuildString(buildText);
  }

  let prereleaseText: string | undefined;
  let core = rest;
  const dashIndex = rest.indexOf("-");
  if (dashIndex !== -1) {
    core = rest.slice(0, dashIndex);
    prereleaseText = rest.slice(dashIndex + 1);
  }

  const parts = core.split(".");
  if (parts.length < 1 || parts.length > 3) {
    fail(`Invalid partial: ${text}`);
  }

  const numbers: number[] = [];
  let seenWildcard = false;
  for (const part of parts) {
    if (part === "x" || part === "X" || part === "*") {
      seenWildcard = true;
      continue;
    }
    if (seenWildcard) {
      fail(`Invalid partial (number after wildcard): ${text}`);
    }
    if (!DIGITS_RE.test(part)) {
      fail(`Invalid partial component: ${part}`);
    }
    numbers.push(parseCoreNumber(part));
  }

  if ((prereleaseText !== undefined || buildText !== undefined) &&
    numbers.length !== 3) {
    fail(`Prerelease/build only allowed on a partial with three numbers: ${text}`);
  }

  const prerelease = prereleaseText !== undefined
    ? parsePrereleaseString(prereleaseText)
    : [];

  return { numbers, prerelease };
}

function floorVersion(partial: PartialInfo): Version {
  return {
    major: partial.numbers[0] ?? 0,
    minor: partial.numbers[1] ?? 0,
    patch: partial.numbers[2] ?? 0,
    prerelease: [...partial.prerelease],
    build: [],
  };
}

function nextVersion(partial: PartialInfo): Version {
  if (partial.numbers.length === 0) fail("Cannot compute next of wildcard partial");
  const arr = [0, 0, 0];
  for (let i = 0; i < partial.numbers.length; i++) {
    arr[i] = partial.numbers[i];
  }
  arr[partial.numbers.length - 1] += 1;
  return {
    major: arr[0],
    minor: arr[1],
    patch: arr[2],
    prerelease: [],
    build: [],
  };
}

function tildeUpperVersion(partial: PartialInfo): Version {
  if (partial.numbers.length === 1) {
    return {
      major: partial.numbers[0] + 1,
      minor: 0,
      patch: 0,
      prerelease: [],
      build: [],
    };
  }
  return {
    major: partial.numbers[0],
    minor: partial.numbers[1] + 1,
    patch: 0,
    prerelease: [],
    build: [],
  };
}

function caretUpperVersion(partial: PartialInfo): Version {
  const nums = partial.numbers;
  let indexToRaise = -1;
  for (let i = 0; i < nums.length; i++) {
    if (nums[i] !== 0) {
      indexToRaise = i;
      break;
    }
  }
  if (indexToRaise === -1) {
    indexToRaise = nums.length - 1;
  }
  const arr = [0, 0, 0];
  for (let i = 0; i < indexToRaise; i++) {
    arr[i] = nums[i];
  }
  arr[indexToRaise] = nums[indexToRaise] + 1;
  return {
    major: arr[0],
    minor: arr[1],
    patch: arr[2],
    prerelease: [],
    build: [],
  };
}

function expandItem(token: string): Comparator[] {
  let op: string | null = null;
  let rest = token;

  if (rest.startsWith("<=") || rest.startsWith(">=")) {
    op = rest.slice(0, 2);
    rest = rest.slice(2);
  } else if (
    rest[0] === "<" || rest[0] === ">" || rest[0] === "=" ||
    rest[0] === "^" || rest[0] === "~"
  ) {
    op = rest[0];
    rest = rest.slice(1);
  }

  if (rest === "") fail(`Invalid item: ${token}`);

  const partial = parsePartial(rest);

  if (op !== null && partial.numbers.length === 0) {
    fail(`Operator not allowed before wildcard partial: ${token}`);
  }

  const floor = floorVersion(partial);
  const n = partial.numbers.length;

  if (op === null || op === "=") {
    if (n === 0) {
      return [{
        op: ">=",
        version: { major: 0, minor: 0, patch: 0, prerelease: [], build: [] },
      }];
    }
    if (n === 3) {
      return [{ op: "=", version: floor }];
    }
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
    return [
      { op: ">=", version: floor },
      { op: "<", version: tildeUpperVersion(partial) },
    ];
  }

  if (op === "^") {
    return [
      { op: ">=", version: floor },
      { op: "<", version: caretUpperVersion(partial) },
    ];
  }

  return fail(`Invalid operator: ${op}`);
}

function parseSet(setText: string): Comparator[] {
  const tokens = setText.split(" ").filter((t) => t !== "");

  if (tokens.length === 0) {
    return [{
      op: ">=",
      version: { major: 0, minor: 0, patch: 0, prerelease: [], build: [] },
    }];
  }

  if (tokens.includes("-")) {
    if (tokens.length !== 3 || tokens[1] !== "-") {
      fail(`Invalid hyphen range in set: ${setText}`);
    }
    const aToken = tokens[0];
    const bToken = tokens[2];
    if (/^[<>=^~]/.test(aToken) || /^[<>=^~]/.test(bToken)) {
      fail(`Hyphen range endpoints must have no operator: ${setText}`);
    }
    const a = parsePartial(aToken);
    const b = parsePartial(bToken);
    if (a.numbers.length === 0 || b.numbers.length === 0) {
      fail(`Hyphen range endpoints must start with a number: ${setText}`);
    }
    const lower: Comparator = { op: ">=", version: floorVersion(a) };
    const upper: Comparator = b.numbers.length === 3
      ? { op: "<=", version: floorVersion(b) }
      : { op: "<", version: nextVersion(b) };
    return [lower, upper];
  }

  const comparators: Comparator[] = [];
  for (const token of tokens) {
    comparators.push(...expandItem(token));
  }
  return comparators;
}

function parseRange(range: string): Comparator[][] {
  if (typeof range !== "string") fail("Range must be a string");
  return range.split("||").map(parseSet);
}

function testComparator(version: Version, comparator: Comparator): boolean {
  const cmp = compareVersions(version, comparator.version);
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
    let passes = true;
    for (const comparator of set) {
      if (!testComparator(version, comparator)) {
        passes = false;
        break;
      }
    }
    if (!passes) continue;

    if (version.prerelease.length === 0) return true;

    const hasPrereleaseComparatorWithSameTriple = set.some((c) =>
      c.version.prerelease.length > 0 &&
      c.version.major === version.major &&
      c.version.minor === version.minor &&
      c.version.patch === version.patch
    );
    if (hasPrereleaseComparatorWithSameTriple) return true;
  }
  return false;
}

export function satisfies(version: string, range: string): boolean {
  const parsedVersion = parse(version);
  const sets = parseRange(range);
  return satisfiesParsed(parsedVersion, sets);
}

export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const sets = parseRange(range);
  const parsedVersions = versions.map((v) => parse(v));

  let bestIndex = -1;
  let bestVersion: Version | null = null;

  for (let i = 0; i < parsedVersions.length; i++) {
    const candidate = parsedVersions[i];
    if (!satisfiesParsed(candidate, sets)) continue;
    if (bestVersion === null || compareVersions(candidate, bestVersion) > 0) {
      bestVersion = candidate;
      bestIndex = i;
    }
  }

  return bestIndex === -1 ? null : versions[bestIndex];
}
