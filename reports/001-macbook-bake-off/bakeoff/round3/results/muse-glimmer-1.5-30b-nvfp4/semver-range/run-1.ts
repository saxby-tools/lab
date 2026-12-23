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

interface ParsedPartial {
  numCount: number;
  values: [number, number, number];
  prerelease: (string | number)[];
}

function fail(message: string): never {
  throw new SyntaxError(message);
}

function isWildcard(part: string): boolean {
  return part === "x" || part === "X" || part === "*";
}

function parseNumericPart(part: string): number {
  if (!/^[0-9]+$/.test(part)) {
    fail(`Invalid numeric part: ${JSON.stringify(part)}`);
  }
  if (part.length > 1 && part[0] === "0") {
    fail(`Numeric part has leading zero: ${JSON.stringify(part)}`);
  }
  return Number(part);
}

function parseBuildIdentifiers(input: string): string[] {
  if (input.length === 0) {
    fail("Empty build");
  }
  const parts = input.split(".");
  for (const part of parts) {
    if (part.length === 0 || !/^[0-9A-Za-z-]+$/.test(part)) {
      fail(`Invalid build identifier: ${JSON.stringify(part)}`);
    }
  }
  return parts;
}

function parsePrereleaseIdentifiers(input: string): (string | number)[] {
  if (input.length === 0) {
    fail("Empty prerelease");
  }
  const parts = input.split(".");
  const result: (string | number)[] = [];
  for (const part of parts) {
    if (part.length === 0 || !/^[0-9A-Za-z-]+$/.test(part)) {
      fail(`Invalid prerelease identifier: ${JSON.stringify(part)}`);
    }
    if (/^[0-9]+$/.test(part)) {
      if (part.length > 1 && part[0] === "0") {
        fail(`Numeric prerelease identifier has leading zero: ${JSON.stringify(part)}`);
      }
      result.push(Number(part));
    } else {
      result.push(part);
    }
  }
  return result;
}

function splitSuffixes(input: string): {
  core: string;
  prerelease: (string | number)[] | null;
  build: string[] | null;
} {
  let rest = input;
  let build: string[] | null = null;
  let prerelease: (string | number)[] | null = null;

  const plusIdx = rest.indexOf("+");
  if (plusIdx !== -1) {
    build = parseBuildIdentifiers(rest.slice(plusIdx + 1));
    rest = rest.slice(0, plusIdx);
  }

  const hyphenIdx = rest.indexOf("-");
  if (hyphenIdx !== -1) {
    prerelease = parsePrereleaseIdentifiers(rest.slice(hyphenIdx + 1));
    rest = rest.slice(0, hyphenIdx);
  }

  return { core: rest, prerelease, build };
}

export function parse(version: string): Version {
  if (typeof version !== "string" || version.length === 0) {
    fail("Invalid version");
  }
  const { core, prerelease, build } = splitSuffixes(version);
  const coreParts = core.split(".");
  if (coreParts.length !== 3) {
    fail(`Invalid version: ${JSON.stringify(version)}`);
  }
  return {
    major: parseNumericPart(coreParts[0]),
    minor: parseNumericPart(coreParts[1]),
    patch: parseNumericPart(coreParts[2]),
    prerelease: prerelease ?? [],
    build: build ?? [],
  };
}

function compareVersions(a: Version, b: Version): number {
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
    if (typeof av === "number" && typeof bv === "string") return -1;
    if (typeof av === "string" && typeof bv === "number") return 1;
    // Both strings, and not equal.
    return (av as string) < (bv as string) ? -1 : 1;
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

export function compare(a: string, b: string): number {
  return compareVersions(parse(a), parse(b));
}

function parsePartial(partialStr: string): ParsedPartial {
  if (partialStr.length === 0) {
    fail("Invalid partial");
  }
  const { core, prerelease, build } = splitSuffixes(partialStr);
  const parts = core.split(".");
  if (parts.length < 1 || parts.length > 3) {
    fail(`Invalid partial: ${JSON.stringify(partialStr)}`);
  }

  let seenWildcard = false;
  let numCount = 0;
  const values: [number, number, number] = [0, 0, 0];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (isWildcard(part)) {
      seenWildcard = true;
      values[i] = 0;
    } else {
      if (seenWildcard) {
        fail(`Numeric part after wildcard: ${JSON.stringify(partialStr)}`);
      }
      values[i] = parseNumericPart(part);
      numCount++;
    }
  }

  if (prerelease !== null || build !== null) {
    if (numCount !== 3) {
      fail(`Prerelease or build requires three numeric parts: ${JSON.stringify(partialStr)}`);
    }
  }

  return { numCount, values, prerelease: prerelease ?? [] };
}

function floorVersion(partial: ParsedPartial): Version {
  return {
    major: partial.values[0],
    minor: partial.values[1],
    patch: partial.values[2],
    prerelease: [...partial.prerelease],
    build: [],
  };
}

function nextVersion(partial: ParsedPartial): Version {
  if (partial.numCount === 0) {
    fail("Next version is undefined for a wildcard partial");
  }
  const values: [number, number, number] = [...partial.values];
  const idx = partial.numCount - 1;
  values[idx] += 1;
  for (let i = idx + 1; i < 3; i++) values[i] = 0;
  return {
    major: values[0],
    minor: values[1],
    patch: values[2],
    prerelease: [],
    build: [],
  };
}

function versionFromValues(values: [number, number, number]): Version {
  return {
    major: values[0],
    minor: values[1],
    patch: values[2],
    prerelease: [],
    build: [],
  };
}

function expandItem(op: string | null, partial: ParsedPartial): Comparator[] {
  if (partial.numCount === 0) {
    if (op !== null) {
      fail("Operator before a wildcard partial is invalid");
    }
    return [{ op: ">=", version: versionFromValues([0, 0, 0]) }];
  }

  const floor = floorVersion(partial);

  switch (op) {
    case null:
    case "=":
      if (partial.numCount === 3) {
        return [{ op: "=", version: floor }];
      }
      return [
        { op: ">=", version: floor },
        { op: "<", version: nextVersion(partial) },
      ];
    case ">":
      if (partial.numCount === 3) {
        return [{ op: ">", version: floor }];
      }
      return [{ op: ">=", version: nextVersion(partial) }];
    case ">=":
      return [{ op: ">=", version: floor }];
    case "<":
      if (partial.numCount === 3) {
        return [{ op: "<", version: floor }];
      }
      return [{ op: "<", version: floor }];
    case "<=":
      if (partial.numCount === 3) {
        return [{ op: "<=", version: floor }];
      }
      return [{ op: "<", version: nextVersion(partial) }];
    case "~": {
      const upper: [number, number, number] = partial.numCount >= 2
        ? [partial.values[0], partial.values[1] + 1, 0]
        : [partial.values[0] + 1, 0, 0];
      return [
        { op: ">=", version: floor },
        { op: "<", version: versionFromValues(upper) },
      ];
    }
    case "^": {
      let idx = -1;
      for (let i = 0; i < partial.numCount; i++) {
        if (partial.values[i] !== 0) {
          idx = i;
          break;
        }
      }
      if (idx === -1) idx = partial.numCount - 1;
      const upper: [number, number, number] = [...partial.values];
      upper[idx] += 1;
      for (let i = idx + 1; i < 3; i++) upper[i] = 0;
      return [
        { op: ">=", version: floor },
        { op: "<", version: versionFromValues(upper) },
      ];
    }
    default:
      fail(`Invalid operator: ${JSON.stringify(op)}`);
  }
}

function trimSpaces(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === " ") start++;
  while (end > start && s[end - 1] === " ") end--;
  return s.slice(start, end);
}

function parseSet(setStr: string): Comparator[] {
  const trimmed = trimSpaces(setStr);
  if (trimmed.length === 0) {
    return [{ op: ">=", version: versionFromValues([0, 0, 0]) }];
  }

  const items = trimmed.split(/ +/);

  if (items.length === 3 && items[1] === "-") {
    const a = parsePartial(items[0]);
    const b = parsePartial(items[2]);
    if (a.numCount === 0 || b.numCount === 0) {
      fail("Hyphen range bounds must start with a number");
    }
    const comparators: Comparator[] = [{ op: ">=", version: floorVersion(a) }];
    if (b.numCount === 3) {
      comparators.push({ op: "<=", version: floorVersion(b) });
    } else {
      comparators.push({ op: "<", version: nextVersion(b) });
    }
    return comparators;
  }

  if (items.includes("-")) {
    fail("Lone '-' is only valid in a hyphen range");
  }

  const comparators: Comparator[] = [];
  for (const item of items) {
    let op: string | null = null;
    let rest = item;
    if (rest.startsWith("<=") || rest.startsWith(">=")) {
      op = rest.slice(0, 2);
      rest = rest.slice(2);
    } else if (
      rest.startsWith("<") ||
      rest.startsWith(">") ||
      rest.startsWith("=") ||
      rest.startsWith("^") ||
      rest.startsWith("~")
    ) {
      op = rest.slice(0, 1);
      rest = rest.slice(1);
    }
    if (rest.length === 0) {
      fail(`Invalid item: ${JSON.stringify(item)}`);
    }
    const partial = parsePartial(rest);
    comparators.push(...expandItem(op, partial));
  }
  return comparators;
}

function parseRange(range: string): Comparator[][] {
  if (typeof range !== "string") {
    fail("Invalid range");
  }
  return range.split("||").map((s) => parseSet(s));
}

function comparatorSatisfied(v: Version, comp: Comparator): boolean {
  const c = compareVersions(v, comp.version);
  switch (comp.op) {
    case "<":
      return c < 0;
    case "<=":
      return c <= 0;
    case ">":
      return c > 0;
    case ">=":
      return c >= 0;
    case "=":
      return c === 0;
  }
}

function setSatisfies(v: Version, comparators: Comparator[]): boolean {
  for (const comp of comparators) {
    if (!comparatorSatisfied(v, comp)) return false;
  }
  if (v.prerelease.length > 0) {
    const ok = comparators.some(
      (comp) =>
        comp.version.prerelease.length > 0 &&
        comp.version.major === v.major &&
        comp.version.minor === v.minor &&
        comp.version.patch === v.patch,
    );
    if (!ok) return false;
  }
  return true;
}

export function satisfies(version: string, range: string): boolean {
  const v = parse(version);
  const sets = parseRange(range);
  for (const set of sets) {
    if (setSatisfies(v, set)) return true;
  }
  return false;
}

export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const sets = parseRange(range);
  const parsedVersions = versions.map((v) => parse(v));

  let bestIndex: number | null = null;
  let bestVersion: Version | null = null;

  for (let i = 0; i < parsedVersions.length; i++) {
    const candidate = parsedVersions[i];
    let ok = false;
    for (const set of sets) {
      if (setSatisfies(candidate, set)) {
        ok = true;
        break;
      }
    }
    if (!ok) continue;
    if (bestVersion === null || compareVersions(candidate, bestVersion) > 0) {
      bestVersion = candidate;
      bestIndex = i;
    }
  }

  return bestIndex === null ? null : versions[bestIndex];
}
