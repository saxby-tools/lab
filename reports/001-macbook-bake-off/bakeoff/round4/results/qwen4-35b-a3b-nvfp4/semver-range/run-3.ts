/**
 * Semantic versions and version ranges for a package installer.
 *
 * `parse` and `compare` follow the SemVer 2.0.0 ordering rules. `satisfies`
 * and `maxSatisfying` follow a npm-style range grammar:
 *
 *   range := set ("||" set)*
 *   set   := item+ | ""           // "a - b" is a hyphen range
 *   item  := ("<" | "<=" | ">" | ">=" | "=" | "^" | "~")? partial
 *   partial := number ("." (number | "x" | "X" | "*")){0,2}
 *              ("-" prerelease)? ("+" build)?
 *
 * Every exported function throws a `SyntaxError` on malformed input.
 */

/** A parsed semantic version. */
export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

/* --------------------------------------------------------------------------
 * Grammar
 * ------------------------------------------------------------------------ */

/** `MAJOR`, `MINOR` or `PATCH`: digits, with no leading zero. */
const NUMBER = "(?:0|[1-9]\\d*)";
/** One prerelease or build identifier: `0-9`, `A-Z`, `a-z` and `-`. */
const IDENTIFIER = "[0-9A-Za-z-]+";
/** One or more dot separated identifiers. */
const IDENTIFIER_LIST = IDENTIFIER + "(?:\\." + IDENTIFIER + ")*";
/** A wildcard part of a range. */
const WILDCARD = "[xX*]";

const VERSION_PATTERN = new RegExp(
  "^" +
    NUMBER +
    "\\." +
    NUMBER +
    "\\." +
    NUMBER +
    "(?:-(" +
    IDENTIFIER_LIST +
    "))?" +
    "(?:\\+(" +
    IDENTIFIER_LIST +
    "))?" +
    "$",
);

/** An operator directly followed by a partial, with no space between. */
const ITEM_PATTERN = new RegExp(
  "^(>=|<=|>|<|=|\\^|~)?(" +
    NUMBER +
    "|" +
    WILDCARD +
    ")" +
    "(?:\\.(" +
    NUMBER +
    "|" +
    WILDCARD +
    "))?" +
    "(?:\\.(" +
    NUMBER +
    "|" +
    WILDCARD +
    "))?" +
    "(?:-(" +
    IDENTIFIER_LIST +
    "))?" +
    "(?:\\+(" +
    IDENTIFIER_LIST +
    "))?" +
    "$",
);

const ONLY_WILDCARD = /^[xX*]$/;
const ONLY_DIGITS = /^\d+$/;
const SPACES = /\s+/;

type ComparatorOp = "<" | "<=" | ">" | ">=" | "=";

/** A comparison of a version against one fixed version. */
interface Comparator {
  op: ComparatorOp;
  version: Version;
}

/** A `||` separated set: every comparator in it must be passed. */
type ComparatorSet = Comparator[];

/** One range item: an optional operator plus one to three parts. */
interface Item {
  op: string;
  parts: (number | null)[];
  prerelease: (string | number)[];
}

/** A candidate of `maxSatisfying`, kept together with the text it came from. */
interface Candidate {
  raw: string;
  version: Version;
}

/* --------------------------------------------------------------------------
 * Versions
 * ------------------------------------------------------------------------ */

/** Parse a full `MAJOR.MINOR.PATCH` version. */
export function parse(version: string): Version {
  const match = VERSION_PATTERN.exec(version);
  if (match === null) {
    throw new SyntaxError(`Invalid version: ${JSON.stringify(version)}`);
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : prereleaseIdentifiers(match[4]),
    build: match[5] === undefined ? [] : match[5].split("."),
  };
}

/** `-1`, `0` or `1` as `a` orders against `b`. Build metadata is ignored. */
export function compare(a: string, b: string): number {
  return compareVersions(parse(a), parse(b));
}

/* --------------------------------------------------------------------------
 * Ranges
 * ------------------------------------------------------------------------ */

/** Whether `version` falls inside `range`. */
export function satisfies(version: string, range: string): boolean {
  const parsed = parse(version);
  return parseRange(range).some((set) => setSatisfies(set, parsed));
}

/**
 * The highest version of `versions` inside `range`, as the string that was
 * passed in, or `null` when no version qualifies.
 */
export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const sets = parseRange(range);
  const candidates: Candidate[] = [];
  for (const raw of versions) {
    candidates.push({ raw, version: parse(raw) });
  }
  let best: Candidate | null = null;
  for (const candidate of candidates) {
    const inside = sets.some((set) => setSatisfies(set, candidate.version));
    if (!inside) continue;
    // A strict ">" keeps the first of several versions that compare equal.
    if (best === null || compareVersions(candidate.version, best.version) > 0) {
      best = candidate;
    }
  }
  return best === null ? null : best.raw;
}

/* --------------------------------------------------------------------------
 * Version ordering
 * ------------------------------------------------------------------------ */

function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  // Build metadata is ignored; a prerelease is lower than no prerelease.
  if (a.prerelease.length === 0) {
    return b.prerelease.length === 0 ? 0 : 1;
  }
  if (b.prerelease.length === 0) return -1;

  const shared = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < shared; i++) {
    const order = compareIdentifiers(a.prerelease[i], b.prerelease[i]);
    if (order !== 0) return order;
  }
  // The shorter prerelease list is lower.
  if (a.prerelease.length === b.prerelease.length) return 0;
  return a.prerelease.length < b.prerelease.length ? -1 : 1;
}

function compareIdentifiers(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  // A numeric identifier is always lower than an alphanumeric one.
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function prereleaseIdentifiers(raw: string): (string | number)[] {
  return raw.split(".").map(prereleaseIdentifier);
}

function prereleaseIdentifier(identifier: string): string | number {
  if (!ONLY_DIGITS.test(identifier)) return identifier;
  if (identifier.length > 1 && identifier.startsWith("0")) {
    throw new SyntaxError(
      `Invalid prerelease identifier: ${JSON.stringify(identifier)}`,
    );
  }
  return Number(identifier);
}

/* --------------------------------------------------------------------------
 * Range parsing
 * ------------------------------------------------------------------------ */

function parseRange(range: string): ComparatorSet[] {
  return range.split("||").map(parseSet);
}

function parseSet(set: string): ComparatorSet {
  const trimmed = set.trim();
  const tokens = trimmed === "" ? [] : trimmed.split(SPACES);

  if (tokens.length === 0) return anyVersion();
  if (tokens.length === 3 && tokens[1] === "-") {
    return hyphenRange(hyphenBound(tokens[0]), hyphenBound(tokens[2]));
  }

  const comparators: ComparatorSet = [];
  for (const token of tokens) {
    comparators.push(...itemComparators(token));
  }
  return comparators;
}

function parseItem(token: string): Item {
  const match = ITEM_PATTERN.exec(token);
  if (match === null) {
    throw new SyntaxError(`Invalid range item: ${JSON.stringify(token)}`);
  }

  const parts: (number | null)[] = [];
  let sawWildcard = false;
  for (const raw of [match[2], match[3], match[4]]) {
    if (raw === undefined) {
      // Parts left off are wildcards.
      parts.push(null);
      continue;
    }
    if (ONLY_WILDCARD.test(raw)) {
      parts.push(null);
      sawWildcard = true;
      continue;
    }
    if (sawWildcard) {
      throw new SyntaxError(`Invalid range item: ${JSON.stringify(token)}`);
    }
    parts.push(Number(raw));
  }

  const op = match[1] ?? "";
  if (op !== "" && parts[0] === null) {
    throw new SyntaxError(`Invalid range item: ${JSON.stringify(token)}`);
  }

  const hasPrerelease = match[5] !== undefined;
  const hasBuild = match[6] !== undefined;
  if ((hasPrerelease || hasBuild) && !isComplete(parts)) {
    throw new SyntaxError(`Invalid range item: ${JSON.stringify(token)}`);
  }

  return {
    op,
    parts,
    prerelease: hasPrerelease ? prereleaseIdentifiers(match[5]) : [],
  };
}

function hyphenBound(token: string): Item {
  const item = parseItem(token);
  if (item.op !== "" || item.parts[0] === null) {
    throw new SyntaxError(`Invalid hyphen range: ${JSON.stringify(token)}`);
  }
  return item;
}

function hyphenRange(lower: Item, upper: Item): ComparatorSet {
  const comparators: ComparatorSet = [
    { op: ">=", version: versionOfParts(lower.parts, lower.prerelease) },
  ];
  if (isComplete(upper.parts)) {
    comparators.push({
      op: "<=",
      version: versionOfParts(upper.parts, upper.prerelease),
    });
  } else {
    comparators.push({ op: "<", version: next(upper.parts) });
  }
  return comparators;
}

function itemComparators(token: string): ComparatorSet {
  const item = parseItem(token);

  // A bare wildcard, with optional wildcards after it, is "anything".
  if (item.op === "" && item.parts[0] === null) return anyVersion();

  const floor = versionOfParts(item.parts, item.prerelease);
  const exact = isComplete(item.parts);

  switch (item.op) {
    case ">":
      return exact
        ? [{ op: ">", version: floor }]
        : [{ op: ">=", version: next(item.parts) }];
    case ">=":
      return [{ op: ">=", version: floor }];
    case "<":
      return [{ op: "<", version: floor }];
    case "<=":
      return exact
        ? [{ op: "<=", version: floor }]
        : [{ op: "<", version: next(item.parts) }];
    case "^":
      return [
        { op: ">=", version: floor },
        { op: "<", version: caretUpper(item.parts) },
      ];
    case "~":
      return [
        { op: ">=", version: floor },
        { op: "<", version: tildeUpper(item.parts) },
      ];
    default:
      // No operator, or "=", means this exact version or this band of it.
      return exact
        ? [{ op: "=", version: floor }]
        : [
          { op: ">=", version: floor },
          { op: "<", version: next(item.parts) },
        ];
  }
}

/* --------------------------------------------------------------------------
 * Bounds of a partial
 * ------------------------------------------------------------------------ */

function versionOfParts(
  parts: (number | null)[],
  prerelease: (string | number)[],
): Version {
  return {
    major: parts[0] ?? 0,
    minor: parts[1] ?? 0,
    patch: parts[2] ?? 0,
    prerelease,
    build: [],
  };
}

function anyVersion(): ComparatorSet {
  return [{ op: ">=", version: versionOfParts([0, 0, 0], []) }];
}

/** The partial with its last given number raised and the wildcards zeroed. */
function next(parts: (number | null)[]): Version {
  return raised(parts, lastNumber(parts));
}

function raised(parts: (number | null)[], index: number): Version {
  const bound = [0, 0, 0];
  bound[index] = (parts[index] as number) + 1;
  return versionOfParts(bound, []);
}

/** `~` raises the minor when one is given, otherwise the major. */
function tildeUpper(parts: (number | null)[]): Version {
  const major = parts[0] ?? 0;
  const minor = parts[1];
  return minor === null
    ? versionOfParts([major + 1, 0, 0], [])
    : versionOfParts([major, minor + 1, 0], []);
}

/** `^` raises the leftmost non-zero given number, or the last given one. */
function caretUpper(parts: (number | null)[]): Version {
  let index = -1;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part !== null && part !== 0) {
      index = i;
      break;
    }
  }
  if (index === -1) index = lastNumber(parts);
  return raised(parts, index);
}

function lastNumber(parts: (number | null)[]): number {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i] !== null) return i;
  }
  throw new SyntaxError("Range item without a number");
}

function isComplete(parts: (number | null)[]): boolean {
  return parts.every((part) => part !== null);
}

/* --------------------------------------------------------------------------
 * Matching
 * ------------------------------------------------------------------------ */

function setSatisfies(set: ComparatorSet, version: Version): boolean {
  for (const comparator of set) {
    if (!passes(comparator, version)) return false;
  }
  if (version.prerelease.length === 0) return true;

  // A prerelease is only accepted when the same set pins this very
  // major.minor.patch through a comparator carrying a prerelease.
  for (const comparator of set) {
    const bound = comparator.version;
    if (
      bound.prerelease.length > 0 &&
      bound.major === version.major &&
      bound.minor === version.minor &&
      bound.patch === version.patch
    ) {
      return true;
    }
  }
  return false;
}

function passes(comparator: Comparator, version: Version): boolean {
  const order = compareVersions(version, comparator.version);
  switch (comparator.op) {
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    default:
      return order === 0; // "="
  }
}
