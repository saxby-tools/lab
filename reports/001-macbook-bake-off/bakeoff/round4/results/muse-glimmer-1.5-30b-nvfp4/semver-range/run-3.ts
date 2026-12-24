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

interface PartialVersion {
  expanded: (number | null)[];
  numberCount: number;
  prerelease: (string | number)[];
}

function fail(message: string): never {
  throw new SyntaxError(message);
}

function parseNumberString(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    fail(`Invalid numeric component: ${value}`);
  }
  if (value.length > 1 && value[0] === "0") {
    fail(`Leading zero in numeric component: ${value}`);
  }
  return Number(value);
}

function parsePrereleaseString(value: string): (string | number)[] {
  if (value === "") {
    fail("Empty prerelease");
  }
  const identifiers = value.split(".");
  const result: (string | number)[] = [];
  for (const identifier of identifiers) {
    if (identifier === "" || !/^[0-9A-Za-z-]+$/.test(identifier)) {
      fail(`Invalid prerelease identifier: ${identifier}`);
    }
    if (/^[0-9]+$/.test(identifier)) {
      if (identifier.length > 1 && identifier[0] === "0") {
        fail(`Leading zero in numeric prerelease identifier: ${identifier}`);
      }
      result.push(Number(identifier));
    } else {
      result.push(identifier);
    }
  }
  return result;
}

function parseBuildString(value: string): string[] {
  if (value === "") {
    fail("Empty build");
  }
  const identifiers = value.split(".");
  for (const identifier of identifiers) {
    if (identifier === "" || !/^[0-9A-Za-z-]+$/.test(identifier)) {
      fail(`Invalid build identifier: ${identifier}`);
    }
  }
  return identifiers;
}

function parseVersionInternal(version: string): Version {
  if (typeof version !== "string" || version === "") {
    fail("Invalid version");
  }
  let main = version;
  let build: string[] = [];
  const plusIndex = version.indexOf("+");
  if (plusIndex !== -1) {
    main = version.slice(0, plusIndex);
    build = parseBuildString(version.slice(plusIndex + 1));
  }
  let coreStr = main;
  let prerelease: (string | number)[] = [];
  const dashIndex = main.indexOf("-");
  if (dashIndex !== -1) {
    coreStr = main.slice(0, dashIndex);
    prerelease = parsePrereleaseString(main.slice(dashIndex + 1));
  }
  if (coreStr === "") {
    fail("Invalid version core");
  }
  const coreParts = coreStr.split(".");
  if (coreParts.length !== 3) {
    fail("Version must have major, minor and patch");
  }
  const major = parseNumberString(coreParts[0]!);
  const minor = parseNumberString(coreParts[1]!);
  const patch = parseNumberString(coreParts[2]!);
  return { major, minor, patch, prerelease, build };
}

function compareVersionObjects(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const av = a.prerelease[i]!;
    const bv = b.prerelease[i]!;
    if (typeof av === "number" && typeof bv === "number") {
      if (av !== bv) return av < bv ? -1 : 1;
    } else if (typeof av === "number") {
      return -1;
    } else if (typeof bv === "number") {
      return 1;
    } else {
      if (av !== bv) return av < bv ? -1 : 1;
    }
  }
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

function parsePartial(token: string): PartialVersion {
  if (token === "") {
    fail("Empty partial");
  }
  let main = token;
  let hasBuild = false;
  const plusIndex = token.indexOf("+");
  if (plusIndex !== -1) {
    hasBuild = true;
    main = token.slice(0, plusIndex);
    parseBuildString(token.slice(plusIndex + 1));
  }
  let coreStr = main;
  let prerelease: (string | number)[] = [];
  let hasPrerelease = false;
  const dashIndex = main.indexOf("-");
  if (dashIndex !== -1) {
    hasPrerelease = true;
    coreStr = main.slice(0, dashIndex);
    prerelease = parsePrereleaseString(main.slice(dashIndex + 1));
  }
  if (coreStr === "") {
    fail("Invalid partial");
  }
  const rawParts = coreStr.split(".");
  if (rawParts.length < 1 || rawParts.length > 3) {
    fail("Partial must have one to three parts");
  }
  const parts: (number | null)[] = [];
  let seenWildcard = false;
  for (const raw of rawParts) {
    if (raw === "x" || raw === "X" || raw === "*") {
      seenWildcard = true;
      parts.push(null);
    } else {
      if (seenWildcard) {
        fail("Numeric part after wildcard");
      }
      parts.push(parseNumberString(raw));
    }
  }
  let numberCount = 0;
  while (numberCount < parts.length && parts[numberCount] !== null) {
    numberCount++;
  }
  if ((hasPrerelease || hasBuild) && !(parts.length === 3 && numberCount === 3)) {
    fail("Prerelease and build require three numeric parts");
  }
  const expanded: (number | null)[] = [null, null, null];
  for (let i = 0; i < parts.length; i++) {
    expanded[i] = parts[i]!;
  }
  return { expanded, numberCount, prerelease };
}

function makeVersion(
  major: number,
  minor: number,
  patch: number,
  prerelease: (string | number)[] = [],
): Version {
  return { major, minor, patch, prerelease: [...prerelease], build: [] };
}

function floorVersion(partial: PartialVersion): Version {
  return makeVersion(
    partial.expanded[0] ?? 0,
    partial.expanded[1] ?? 0,
    partial.expanded[2] ?? 0,
    partial.prerelease,
  );
}

function nextVersion(partial: PartialVersion): Version {
  if (partial.numberCount === 0) {
    fail("Next version requires a numeric part");
  }
  const values = [
    partial.expanded[0] ?? 0,
    partial.expanded[1] ?? 0,
    partial.expanded[2] ?? 0,
  ];
  values[partial.numberCount - 1] = (values[partial.numberCount - 1] ?? 0) + 1;
  for (let i = partial.numberCount; i < 3; i++) {
    values[i] = 0;
  }
  return makeVersion(values[0]!, values[1]!, values[2]!, []);
}

function tildeUpperVersion(partial: PartialVersion): Version {
  if (partial.numberCount === 0) {
    fail("Tilde range requires a numeric part");
  }
  if (partial.numberCount >= 2) {
    return makeVersion(
      partial.expanded[0] ?? 0,
      (partial.expanded[1] ?? 0) + 1,
      0,
      [],
    );
  }
  return makeVersion((partial.expanded[0] ?? 0) + 1, 0, 0, []);
}

function caretUpperVersion(partial: PartialVersion): Version {
  if (partial.numberCount === 0) {
    fail("Caret range requires a numeric part");
  }
  let firstNonZero = -1;
  for (let i = 0; i < partial.numberCount; i++) {
    if ((partial.expanded[i] ?? 0) !== 0) {
      firstNonZero = i;
      break;
    }
  }
  const values = [0, 0, 0];
  if (firstNonZero !== -1) {
    values[firstNonZero] = (partial.expanded[firstNonZero] ?? 0) + 1;
  } else {
    values[partial.numberCount - 1] = 1;
  }
  return makeVersion(values[0]!, values[1]!, values[2]!, []);
}

function parseItem(token: string): Comparator[] {
  let op = "";
  let rest = token;
  if (token.startsWith("<=") || token.startsWith(">=")) {
    op = token.slice(0, 2);
    rest = token.slice(2);
  } else if (
    token.length > 0 &&
    (token[0] === "<" || token[0] === ">" || token[0] === "=" ||
      token[0] === "^" || token[0] === "~")
  ) {
    op = token[0]!;
    rest = token.slice(1);
  }
  if (rest === "") {
    fail("Missing partial after operator");
  }
  const partial = parsePartial(rest);
  if (op !== "" && partial.expanded[0] === null) {
    fail("Operator before wildcard partial");
  }
  if (partial.numberCount === 0) {
    return [{ op: ">=", version: makeVersion(0, 0, 0, []) }];
  }
  const floor = floorVersion(partial);
  if (op === "" || op === "=") {
    if (partial.numberCount === 3) {
      return [{ op: "=", version: floor }];
    }
    return [
      { op: ">=", version: floor },
      { op: "<", version: nextVersion(partial) },
    ];
  }
  if (op === ">") {
    if (partial.numberCount === 3) {
      return [{ op: ">", version: floor }];
    }
    return [{ op: ">=", version: nextVersion(partial) }];
  }
  if (op === ">=") {
    return [{ op: ">=", version: floor }];
  }
  if (op === "<") {
    return [{ op: "<", version: floor }];
  }
  if (op === "<=") {
    if (partial.numberCount === 3) {
      return [{ op: "<=", version: floor }];
    }
    return [{ op: "<", version: nextVersion(partial) }];
  }
  if (op === "^") {
    return [
      { op: ">=", version: floor },
      { op: "<", version: caretUpperVersion(partial) },
    ];
  }
  if (op === "~") {
    return [
      { op: ">=", version: floor },
      { op: "<", version: tildeUpperVersion(partial) },
    ];
  }
  return fail("Invalid operator");
}

function parseHyphenRange(tokens: string[]): Comparator[] {
  const aToken = tokens[0];
  const bToken = tokens[2];
  if (aToken === undefined || bToken === undefined) {
    fail("Invalid hyphen range");
  }
  if (
    aToken.startsWith("<") || aToken.startsWith(">") || aToken.startsWith("=") ||
    aToken.startsWith("^") || aToken.startsWith("~")
  ) {
    fail("Hyphen range bound must not have an operator");
  }
  if (
    bToken.startsWith("<") || bToken.startsWith(">") || bToken.startsWith("=") ||
    bToken.startsWith("^") || bToken.startsWith("~")
  ) {
    fail("Hyphen range bound must not have an operator");
  }
  const aPartial = parsePartial(aToken);
  const bPartial = parsePartial(bToken);
  if (aPartial.expanded[0] === null || bPartial.expanded[0] === null) {
    fail("Hyphen range bounds must start with a number");
  }
  const lower: Comparator = { op: ">=", version: floorVersion(aPartial) };
  const upper: Comparator = bPartial.numberCount === 3
    ? { op: "<=", version: floorVersion(bPartial) }
    : { op: "<", version: nextVersion(bPartial) };
  return [lower, upper];
}

function parseSet(setString: string): Comparator[] {
  let start = 0;
  while (start < setString.length && setString[start] === " ") {
    start++;
  }
  let end = setString.length;
  while (end > start && setString[end - 1] === " ") {
    end--;
  }
  const trimmed = setString.slice(start, end);
  if (trimmed === "") {
    return [{ op: ">=", version: makeVersion(0, 0, 0, []) }];
  }
  const tokens = trimmed.split(/ +/);
  if (tokens.length === 3 && tokens[1] === "-") {
    return parseHyphenRange(tokens);
  }
  for (const token of tokens) {
    if (token === "-") {
      fail("Lone hyphen");
    }
  }
  const comparators: Comparator[] = [];
  for (const token of tokens) {
    comparators.push(...parseItem(token));
  }
  return comparators;
}

function parseRange(range: string): Comparator[][] {
  if (typeof range !== "string") {
    fail("Invalid range");
  }
  return range.split("||").map((part) => parseSet(part));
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

function satisfiesSet(version: Version, comparators: Comparator[]): boolean {
  for (const comparator of comparators) {
    if (!testComparator(version, comparator)) {
      return false;
    }
  }
  if (version.prerelease.length > 0) {
    const allowed = comparators.some(
      (comparator) =>
        comparator.version.prerelease.length > 0 &&
        comparator.version.major === version.major &&
        comparator.version.minor === version.minor &&
        comparator.version.patch === version.patch,
    );
    if (!allowed) {
      return false;
    }
  }
  return true;
}

export function parse(version: string): Version {
  if (typeof version !== "string") {
    fail("Invalid version");
  }
  return parseVersionInternal(version);
}

export function compare(a: string, b: string): number {
  const av = parseVersionInternal(a);
  const bv = parseVersionInternal(b);
  return compareVersionObjects(av, bv);
}

export function satisfies(version: string, range: string): boolean {
  const v = parseVersionInternal(version);
  const sets = parseRange(range);
  return sets.some((set) => satisfiesSet(v, set));
}

export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  if (!Array.isArray(versions)) {
    fail("Invalid versions list");
  }
  const sets = parseRange(range);
  let best: string | null = null;
  let bestVersion: Version | null = null;
  for (const versionStr of versions) {
    const v = parseVersionInternal(versionStr);
    if (!sets.some((set) => satisfiesSet(v, set))) {
      continue;
    }
    if (bestVersion === null || compareVersionObjects(v, bestVersion) > 0) {
      best = versionStr;
      bestVersion = v;
    }
  }
  return best;
}
