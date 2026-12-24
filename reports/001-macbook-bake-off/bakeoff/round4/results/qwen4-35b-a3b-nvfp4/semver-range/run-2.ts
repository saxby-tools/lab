/**
 * Semantic versions: parsing, ordering and range matching for a package
 * installer.
 *
 * Every entry point throws a `SyntaxError` when it is handed a version or a
 * range it cannot parse.
 */

/** A parsed semantic version. */
export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

/** Prerelease identifiers, numeric ones already turned into numbers. */
type Identifiers = (string | number)[];

/* ---------------------------------------------------------------- grammar */

const NUM = "(?:0|[1-9]\\d*)";
const WILDCARD = "[xX*]";
const IDENTIFIER = "[0-9A-Za-z-]+";
const IDENTIFIER_LIST = IDENTIFIER + "(?:\\." + IDENTIFIER + ")*";

/** `MAJOR.MINOR.PATCH[-prerelease][+build]` */
const VERSION_RE = new RegExp(
  "^(" + NUM + ")\\.(" + NUM + ")\\.(" + NUM + ")" +
    "(?:-(" + IDENTIFIER_LIST + "))?" +
    "(?:\\+(" + IDENTIFIER_LIST + "))?$",
);

/** `MAJOR[.MINOR[.PATCH]][-prerelease][+build]` with `x`, `X` and `*` parts */
const PARTIAL_RE = new RegExp(
  "^(" + NUM + "|" + WILDCARD + ")(?:\\.(" + NUM + "|" + WILDCARD + "))?" +
    "(?:\\.(" + NUM + "|" + WILDCARD + "))?" +
    "(?:-(" + IDENTIFIER_LIST + "))?" +
    "(?:\\+(" + IDENTIFIER_LIST + "))?$",
);

const ONLY_DIGITS = /^\d+$/;
const ONLY_WILDCARD = /^[xX*]$/;
const HYPHEN = "-";

/** Longest first, so `>=` is never read as `>` followed by junk. */
const OPERATORS = [">=", "<=", "^", "~", ">", "<", "="];

const SET_SEPARATOR = "||";
const WHITESPACE = /\s+/;

/* --------------------------------------------------------------- errors */

function describe(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (value === null || value === undefined) {
    return String(value);
  }
  return typeof value === "symbol" ? value.description ?? "Symbol" : String(value);
}

function invalidVersion(value: unknown): SyntaxError {
  return new SyntaxError(`Invalid version: ${describe(value)}`);
}

function invalidRange(value: unknown): SyntaxError {
  return new SyntaxError(`Invalid range: ${describe(value)}`);
}

/* -------------------------------------------------------------- versions */

function makeVersion(
  major: number,
  minor: number,
  patch: number,
  prerelease: Identifiers = [],
): Version {
  return { major, minor, patch, prerelease: prerelease.slice(), build: [] };
}

/**
 * Splits a prerelease or build list into identifiers. Prerelease identifiers
 * made only of digits are returned as numbers and must not carry a leading
 * zero. Returns `null` when an identifier is empty or has such a leading zero.
 */
function splitIdentifiers(list: string): Identifiers | null {
  const out: Identifiers = [];
  for (const identifier of list.split(".")) {
    if (identifier === "") {
      return null;
    }
    if (ONLY_DIGITS.test(identifier)) {
      if (identifier.length > 1 && identifier.startsWith("0")) {
        return null;
      }
      out.push(Number(identifier));
    } else {
      out.push(identifier);
    }
  }
  return out;
}

function asVersion(value: unknown): Version | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = VERSION_RE.exec(value);
  if (match === null) {
    return null;
  }
  const prerelease = match[4] === undefined ? [] : splitIdentifiers(match[4]);
  if (prerelease === null) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build: match[5] === undefined ? [] : match[5].split("."),
  };
}

function readVersion(value: unknown): Version {
  const parsed = asVersion(value);
  if (parsed === null) {
    throw invalidVersion(value);
  }
  return parsed;
}

function compareIdentifiers(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  if (typeof a === "number") {
    return -1; // a number is always lower than a string
  }
  if (typeof b === "number") {
    return 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePrerelease(a: Identifiers, b: Identifiers): number {
  if (a.length === 0) {
    return b.length === 0 ? 0 : 1;
  }
  if (b.length === 0) {
    return -1;
  }
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const order = compareIdentifiers(a[i], b[i]);
    if (order !== 0) {
      return order;
    }
  }
  if (a.length === b.length) {
    return 0;
  }
  return a.length < b.length ? -1 : 1;
}

/** Orders two versions, ignoring their build metadata. */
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
  return comparePrerelease(a.prerelease, b.prerelease);
}

/* ---------------------------------------------------------------- ranges */

/** An operator written straight in front of a partial. */
type Operator = "<" | "<=" | ">" | ">=" | "=" | "^" | "~";
/** An operator a comparator may end up with. */
type ComparatorKind = "<" | "<=" | ">" | ">=" | "=";

interface Partial {
  /** The parts as written: a number, or `null` for a wildcard. */
  parts: (number | null)[];
  prerelease: Identifiers;
  build: string[];
}

interface Item {
  operator: Operator | null;
  partial: Partial;
}

interface Comparator {
  kind: ComparatorKind;
  version: Version;
}

/** Every comparator of one set; a set is satisfied when all of them pass. */
type ComparatorSet = Comparator[];

function asPartial(value: string): Partial | null {
  const match = PARTIAL_RE.exec(value);
  if (match === null) {
    return null;
  }
  const written: string[] = [match[1]];
  if (match[2] !== undefined) {
    written.push(match[2]);
  }
  if (match[3] !== undefined) {
    written.push(match[3]);
  }
  const parts: (number | null)[] = [];
  let seenWildcard = false;
  for (const part of written) {
    if (ONLY_WILDCARD.test(part)) {
      seenWildcard = true;
      parts.push(null);
    } else {
      if (seenWildcard) {
        return null; // nothing but wildcards may follow a wildcard
      }
      parts.push(Number(part));
    }
  }
  const prerelease = match[4] === undefined ? [] : splitIdentifiers(match[4]);
  if (prerelease === null) {
    return null;
  }
  const build = match[5] === undefined ? [] : match[5].split(".");
  if (prerelease.length !== 0 || build.length !== 0) {
    // a prerelease or a build belongs to a partial of three numbers only
    if (parts.length !== 3 || parts[0] === null || parts[1] === null || parts[2] === null) {
      return null;
    }
  }
  return { parts, prerelease, build };
}

function asItem(value: string): Item | null {
  let operator: Operator | null = null;
  let rest = value;
  for (const candidate of OPERATORS) {
    if (rest.startsWith(candidate)) {
      operator = candidate;
      rest = rest.slice(candidate.length);
      break;
    }
  }
  if (rest === "") {
    return null;
  }
  const partial = asPartial(rest);
  if (partial === null) {
    return null;
  }
  if (operator !== null && partial.parts[0] === null) {
    return null; // no operator in front of a wildcard
  }
  return { operator, partial };
}

/** Index of the last part that is a number, or -1 when all parts are wildcards. */
function lastNumber(partial: Partial): number {
  let index = -1;
  for (let i = 0; i < partial.parts.length; i++) {
    if (partial.parts[i] !== null) {
      index = i;
    }
  }
  return index;
}

/** The partial with every wildcard set to 0, keeping any prerelease. */
function floorOf(partial: Partial): Version {
  return makeVersion(
    partial.parts[0] ?? 0,
    partial.parts[1] ?? 0,
    partial.parts[2] ?? 0,
    partial.prerelease,
  );
}

/** The partial with its last number raised by one and wildcards set to 0. */
function nextOf(partial: Partial): Version {
  const major = partial.parts[0] ?? 0;
  const minor = partial.parts[1] ?? 0;
  const patch = partial.parts[2] ?? 0;
  switch (lastNumber(partial)) {
    case 0:
      return makeVersion(major + 1, minor, patch);
    case 1:
      return makeVersion(major, minor + 1, patch);
    case 2:
      return makeVersion(major, minor, patch + 1);
    default:
      return makeVersion(major, minor, patch);
  }
}

/** `~`: raises the minor when one is given, the major when it is not. */
function tildeUpper(partial: Partial): Version {
  const major = partial.parts[0] ?? 0;
  if (partial.parts.length > 1 && partial.parts[1] !== null) {
    return makeVersion(major, partial.parts[1] + 1, 0);
  }
  return makeVersion(major + 1, 0, 0);
}

/** `^`: raises the leftmost non-zero number given, or the last number when all are 0. */
function caretUpper(partial: Partial): Version {
  const major = partial.parts[0] ?? 0;
  const minor = partial.parts[1] ?? 0;
  const patch = partial.parts[2] ?? 0;
  let raised = -1;
  let last = -1;
  for (let i = 0; i < partial.parts.length; i++) {
    const part = partial.parts[i];
    if (part === null) {
      continue;
    }
    last = i;
    if (raised === -1 && part !== 0) {
      raised = i;
    }
  }
  switch (raised === -1 ? last : raised) {
    case 0:
      return makeVersion(major + 1, 0, 0);
    case 1:
      return makeVersion(major, minor + 1, 0);
    case 2:
      return makeVersion(major, minor, patch + 1);
    default:
      return makeVersion(major, minor, patch);
  }
}

/** Expands one item into the comparators it stands for. */
function comparatorsFor(item: Item): Comparator[] {
  const { operator, partial } = item;
  if (lastNumber(partial) === -1) {
    // `*`, `x` or `X`, with any wildcard parts after it
    return [{ kind: ">=", version: makeVersion(0, 0, 0) }];
  }
  const exact =
    partial.parts.length === 3 &&
    partial.parts[0] !== null &&
    partial.parts[1] !== null &&
    partial.parts[2] !== null;
  switch (operator) {
    case ">=":
      return [{ kind: ">=", version: floorOf(partial) }];
    case ">":
      return [{ kind: ">=", version: nextOf(partial) }];
    case "<":
      return [{ kind: "<", version: floorOf(partial) }];
    case "<=":
      return [{ kind: "<", version: nextOf(partial) }];
    case "~":
      return [
        { kind: ">=", version: floorOf(partial) },
        { kind: "<", version: tildeUpper(partial) },
      ];
    case "^":
      return [
        { kind: ">=", version: floorOf(partial) },
        { kind: "<", version: caretUpper(partial) },
      ];
    default: // no operator, or `=`
      if (exact) {
        return [{ kind: "=", version: floorOf(partial) }];
      }
      return [
        { kind: ">=", version: floorOf(partial) },
        { kind: "<", version: nextOf(partial) },
      ];
  }
}

/** Expands a hyphen range `A - B` into its comparators. */
function hyphenSet(from: string, to: string): ComparatorSet | null {
  const low = asPartial(from);
  const high = asPartial(to);
  if (low === null || high === null) {
    return null;
  }
  if (low.parts[0] === null || high.parts[0] === null) {
    return null; // both ends must start with a number
  }
  const set: ComparatorSet = [{ kind: ">=", version: floorOf(low) }];
  if (high.parts.length === 3 && high.parts[2] !== null && high.parts[1] !== null) {
    set.push({ kind: "<=", version: floorOf(high) });
  } else {
    set.push({ kind: "<", version: nextOf(high) });
  }
  return set;
}

/** Parses one `||`-separated set of a range. */
function parseSet(text: string): ComparatorSet {
  const items = text.trim().split(WHITESPACE).filter((item) => item !== "");
  if (items.length === 0) {
    return [{ kind: ">=", version: makeVersion(0, 0, 0) }];
  }
  if (items.length === 3 && items[1] === HYPHEN) {
    const set = hyphenSet(items[0], items[2]);
    if (set === null) {
      throw invalidRange(text);
    }
    return set;
  }
  const set: ComparatorSet = [];
  for (const item of items) {
    const parsed = asItem(item);
    if (parsed === null) {
      throw invalidRange(text);
    }
    set.push(...comparatorsFor(parsed));
  }
  return set;
}

function parseRange(range: unknown): ComparatorSet[] {
  if (typeof range !== "string") {
    throw invalidRange(range);
  }
  return range.split(SET_SEPARATOR).map((set) => parseSet(set));
}

function matchesComparator(comparator: Comparator, version: Version): boolean {
  const order = compareVersions(version, comparator.version);
  switch (comparator.kind) {
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    case ">=":
      return order >= 0;
    default:
      return order === 0;
  }
}

/**
 * A set is satisfied when every comparator passes and, for a version with a
 * prerelease, when one comparator carries a prerelease of the same
 * major.minor.patch.
 */
function setSatisfies(set: ComparatorSet, version: Version): boolean {
  for (const comparator of set) {
    if (!matchesComparator(comparator, version)) {
      return false;
    }
  }
  if (version.prerelease.length === 0) {
    return true;
  }
  return set.some(
    (comparator) =>
      comparator.version.prerelease.length !== 0 &&
      comparator.version.major === version.major &&
      comparator.version.minor === version.minor &&
      comparator.version.patch === version.patch,
  );
}

/* ----------------------------------------------------------------- api */

/**
 * Parses a full semantic version.
 *
 * @throws {SyntaxError} when `version` is not a valid version.
 */
export function parse(version: string): Version {
  return readVersion(version);
}

/**
 * Orders two versions, ignoring build metadata.
 *
 * @returns `-1`, `0` or `1` as `a` is lower than, equal to or higher than `b`.
 * @throws {SyntaxError} when either argument is not a valid version.
 */
export function compare(a: string, b: string): number {
  return compareVersions(readVersion(a), readVersion(b));
}

/**
 * Reports whether `version` falls inside `range`.
 *
 * @throws {SyntaxError} when either argument is not valid.
 */
export function satisfies(version: string, range: string): boolean {
  const target = readVersion(version);
  for (const set of parseRange(range)) {
    if (setSatisfies(set, target)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns the highest of `versions` that falls inside `range`, exactly as it
 * was given, or `null` when none does.
 *
 * @throws {SyntaxError} when the range or any listed version is not valid.
 */
export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const sets = parseRange(range);
  let best: string | null = null;
  let bestVersion: Version | null = null;
  for (const candidate of versions) {
    const parsed = readVersion(candidate);
    if (!sets.some((set) => setSatisfies(set, parsed))) {
      continue;
    }
    if (bestVersion === null || compareVersions(parsed, bestVersion) > 0) {
      best = candidate;
      bestVersion = parsed;
    }
  }
  return best;
}
