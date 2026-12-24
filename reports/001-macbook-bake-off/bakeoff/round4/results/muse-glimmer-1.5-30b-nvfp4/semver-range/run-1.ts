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
  numbersCount: number;
  floorNums: [number, number, number];
  prerelease: (string | number)[];
}

function fail(message: string): never {
  throw new SyntaxError(message);
}

function parseNumericComponent(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    fail(`Invalid numeric component: ${value}`);
  }
  return Number(value);
}

function parsePrereleaseIdentifiers(
  value: string,
): (string | number)[] {
  if (value.length === 0) {
    fail("Empty prerelease");
  }
  const identifiers = value.split(".");
  const result: (string | number)[] = [];
  for (const identifier of identifiers) {
    if (identifier.length === 0) {
      fail("Empty prerelease identifier");
    }
    if (!/^[0-9A-Za-z-]+$/.test(identifier)) {
      fail(`Invalid prerelease identifier: ${identifier}`);
    }
    if (/^[0-9]+$/.test(identifier)) {
      if (identifier.length > 1 && identifier.startsWith("0")) {
        fail(`Invalid numeric prerelease identifier: ${identifier}`);
      }
      result.push(Number(identifier));
    } else {
      result.push(identifier);
    }
  }
  return result;
}

function parseBuildIdentifiers(value: string): string[] {
  if (value.length === 0) {
    fail("Empty build");
  }
  const identifiers = value.split(".");
  for (const identifier of identifiers) {
    if (identifier.length === 0) {
      fail("Empty build identifier");
    }
    if (!/^[0-9A-Za-z-]+$/.test(identifier)) {
      fail(`Invalid build identifier: ${identifier}`);
    }
  }
  return identifiers;
}

function splitBuild(input: string): {
  main: string;
  build: string[] | null;
} {
  const parts = input.split("+");
  if (parts.length > 2) {
    fail(`Invalid version: ${input}`);
  }
  if (parts.length === 2) {
    if (parts[1].length === 0) {
      fail(`Invalid build in: ${input}`);
    }
    return { main: parts[0], build: parseBuildIdentifiers(parts[1]) };
  }
  return { main: input, build: null };
}

function splitPrerelease(main: string): {
  core: string;
  prerelease: (string | number)[] | null;
} {
  const dashIndex = main.indexOf("-");
  if (dashIndex === -1) {
    return { core: main, prerelease: null };
  }
  const prereleaseText = main.slice(dashIndex + 1);
  if (prereleaseText.length === 0) {
    fail(`Invalid prerelease in: ${main}`);
  }
  return {
    core: main.slice(0, dashIndex),
    prerelease: parsePrereleaseIdentifiers(prereleaseText),
  };
}

export function parse(version: string): Version {
  if (typeof version !== "string" || version.length === 0) {
    fail("Invalid version");
  }
  const { main, build } = splitBuild(version);
  const { core, prerelease } = splitPrerelease(main);
  if (core.length === 0) {
    fail(`Invalid version: ${version}`);
  }
  const parts = core.split(".");
  if (parts.length !== 3) {
    fail(`Invalid version: ${version}`);
  }
  const numbers = parts.map(parseNumericComponent);
  return {
    major: numbers[0],
    minor: numbers[1],
    patch: numbers[2],
    prerelease: prerelease ?? [],
    build: build ?? [],
  };
}

function parsePartial(input: string): PartialInfo {
  if (input.length === 0) {
    fail("Invalid partial");
  }
  const { main, build } = splitBuild(input);
  const { core, prerelease } = splitPrerelease(main);
  if (core.length === 0) {
    fail(`Invalid partial: ${input}`);
  }
  const parts = core.split(".");
  if (parts.length < 1 || parts.length > 3) {
    fail(`Invalid partial: ${input}`);
  }

  let seenWildcard = false;
  const numbers: number[] = [];
  for (const part of parts) {
    if (part === "x" || part === "X" || part === "*") {
      seenWildcard = true;
    } else {
      if (seenWildcard) {
        fail(`Invalid partial: ${input}`);
      }
      numbers.push(parseNumericComponent(part));
    }
  }

  if (prerelease !== null || build !== null) {
    if (numbers.length !== 3) {
      fail(`Invalid partial: ${input}`);
    }
  }

  const floorNums: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < numbers.length; i++) {
    floorNums[i] = numbers[i];
  }

  return {
    numbers,
    numbersCount: numbers.length,
    floorNums,
    prerelease: prerelease ?? [],
  };
}

function versionFromNums(
  nums: [number, number, number],
  prerelease: (string | number)[] = [],
): Version {
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease: [...prerelease],
    build: [],
  };
}

function nextNums(partial: PartialInfo): [number, number, number] {
  const result: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < partial.numbers.length - 1; i++) {
    result[i] = partial.numbers[i];
  }
  result[partial.numbers.length - 1] =
    partial.numbers[partial.numbers.length - 1] + 1;
  return result;
}

function comparatorsForItem(token: string): Comparator[] {
  let op = "";
  let rest = token;

  if (token.startsWith("<=") || token.startsWith(">=")) {
    op = token.slice(0, 2);
    rest = token.slice(2);
  } else if (token.length > 0 && "<>=^~".includes(token[0])) {
    op = token[0];
    rest = token.slice(1);
  }

  if (rest.length === 0) {
    fail(`Invalid comparator: ${token}`);
  }

  const partial = parsePartial(rest);

  if (op !== "" && partial.numbersCount === 0) {
    fail(`Operator before wildcard partial: ${token}`);
  }

  if (op === "" && partial.numbersCount === 0) {
    return [{ op: ">=", version: versionFromNums([0, 0, 0]) }];
  }

  const floorVersion = versionFromNums(partial.floorNums, partial.prerelease);

  if (op === "" || op === "=") {
    if (partial.numbersCount === 3) {
      return [{ op: "=", version: floorVersion }];
    }
    return [
      { op: ">=", version: floorVersion },
      { op: "<", version: versionFromNums(nextNums(partial)) },
    ];
  }

  if (op === ">") {
    if (partial.numbersCount === 3) {
      return [{ op: ">", version: floorVersion }];
    }
    return [{ op: ">=", version: versionFromNums(nextNums(partial)) }];
  }

  if (op === ">=") {
    return [{ op: ">=", version: floorVersion }];
  }

  if (op === "<") {
    return [{ op: "<", version: floorVersion }];
  }

  if (op === "<=") {
    if (partial.numbersCount === 3) {
      return [{ op: "<=", version: floorVersion }];
    }
    return [{ op: "<", version: versionFromNums(nextNums(partial)) }];
  }

  if (op === "~") {
    let upper: [number, number, number];
    if (partial.numbersCount === 1) {
      upper = [partial.numbers[0] + 1, 0, 0];
    } else {
      upper = [partial.numbers[0], partial.numbers[1] + 1, 0];
    }
    return [
      { op: ">=", version: floorVersion },
      { op: "<", version: versionFromNums(upper) },
    ];
  }

  if (op === "^") {
    let index = -1;
    for (let i = 0; i < partial.numbers.length; i++) {
      if (partial.numbers[i] !== 0) {
        index = i;
        break;
      }
    }
    if (index === -1) {
      index = partial.numbers.length - 1;
    }
    const upper: [number, number, number] = [0, 0, 0];
    upper[index] = partial.numbers[index] + 1;
    return [
      { op: ">=", version: floorVersion },
      { op: "<", version: versionFromNums(upper) },
    ];
  }

  return fail(`Invalid comparator: ${token}`);
}

function comparatorsForHyphen(aText: string, bText: string): Comparator[] {
  if (aText.length === 0 || bText.length === 0) {
    fail("Invalid hyphen range");
  }
  if ("<>=^~".includes(aText[0]) || "<>=^~".includes(bText[0])) {
    fail("Invalid hyphen range");
  }

  const a = parsePartial(aText);
  const b = parsePartial(bText);

  if (a.numbersCount === 0 || b.numbersCount === 0) {
    fail("Invalid hyphen range");
  }

  const lower: Comparator = {
    op: ">=",
    version: versionFromNums(a.floorNums, a.prerelease),
  };

  let upper: Comparator;
  if (b.numbersCount === 3) {
    upper = {
      op: "<=",
      version: versionFromNums(b.floorNums, b.prerelease),
    };
  } else {
    upper = {
      op: "<",
      version: versionFromNums(nextNums(b)),
    };
  }

  return [lower, upper];
}

function trimSpaces(value: string): string {
  let start = 0;
  while (start < value.length && value[start] === " ") {
    start++;
  }
  let end = value.length;
  while (end > start && value[end - 1] === " ") {
    end--;
  }
  return value.slice(start, end);
}

function parseSet(setText: string): Comparator[] {
  const trimmed = trimSpaces(setText);
  if (trimmed.length === 0) {
    return [{ op: ">=", version: versionFromNums([0, 0, 0]) }];
  }

  const tokens = trimmed.split(/ +/);

  if (tokens.length === 3 && tokens[1] === "-") {
    return comparatorsForHyphen(tokens[0], tokens[2]);
  }

  if (tokens.includes("-")) {
    fail(`Invalid hyphen range in set: ${setText}`);
  }

  const result: Comparator[] = [];
  for (const token of tokens) {
    result.push(...comparatorsForItem(token));
  }
  return result;
}

function parseRange(range: string): Comparator[][] {
  if (typeof range !== "string") {
    fail("Invalid range");
  }
  return range.split("||").map(parseSet);
}

function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) {
    return a.major < b.major ? -1 : 1;
  }
  if (a.minor !== b.minor) {
    return a.minor < b.minor ? -1 : 1;
  }
  if (a.patch !== b.patch) {
    return a.patch < b.patch ? -1 : 1;
  }

  if (a.prerelease.length === 0 && b.prerelease.length === 0) {
    return 0;
  }
  if (a.prerelease.length === 0) {
    return 1;
  }
  if (b.prerelease.length === 0) {
    return -1;
  }

  const length = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const av = a.prerelease[i];
    const bv = b.prerelease[i];
    if (typeof av === "number" && typeof bv === "number") {
      if (av !== bv) {
        return av < bv ? -1 : 1;
      }
    } else if (typeof av === "number") {
      return -1;
    } else if (typeof bv === "number") {
      return 1;
    } else if (av !== bv) {
      return av < bv ? -1 : 1;
    }
  }

  if (a.prerelease.length === b.prerelease.length) {
    return 0;
  }
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

export function compare(a: string, b: string): number {
  return compareVersions(parse(a), parse(b));
}

function satisfiesParsed(version: Version, sets: Comparator[][]): boolean {
  for (const set of sets) {
    let passes = true;
    for (const comparator of set) {
      const cmp = compareVersions(version, comparator.version);
      let ok = false;
      switch (comparator.op) {
        case "<":
          ok = cmp < 0;
          break;
        case "<=":
          ok = cmp <= 0;
          break;
        case ">":
          ok = cmp > 0;
          break;
        case ">=":
          ok = cmp >= 0;
          break;
        case "=":
          ok = cmp === 0;
          break;
      }
      if (!ok) {
        passes = false;
        break;
      }
    }
    if (!passes) {
      continue;
    }
    if (version.prerelease.length > 0) {
      const allowed = set.some(
        (comparator) =>
          comparator.version.prerelease.length > 0 &&
          comparator.version.major === version.major &&
          comparator.version.minor === version.minor &&
          comparator.version.patch === version.patch,
      );
      if (!allowed) {
        continue;
      }
    }
    return true;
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
  if (!Array.isArray(versions)) {
    fail("Invalid versions list");
  }

  const parsedVersions = versions.map((original) => ({
    original,
    version: parse(original),
  }));

  const sets = parseRange(range);

  let best: { original: string; version: Version } | null = null;
  for (const entry of parsedVersions) {
    if (!satisfiesParsed(entry.version, sets)) {
      continue;
    }
    if (best === null || compareVersions(entry.version, best.version) > 0) {
      best = entry;
    }
  }
  return best === null ? null : best.original;
}
