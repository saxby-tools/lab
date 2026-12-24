/**
 * Semantic versions for a package installer: parsing, ordering and matching of
 * ranges such as `^1.2.0 || >=2.0.0-rc.1 <3`.
 *
 * The module has no dependencies. Every function throws a `SyntaxError` when
 * it is handed a version or a range it cannot understand.
 */

/** A parsed semantic version. */
export interface Version {
  major: number;
  minor: number;
  patch: number;
  /**
   * Prerelease identifiers from left to right. An identifier made only of
   * digits is a number, every other one stays a string. Empty when the
   * version has no prerelease.
   */
  prerelease: (string | number)[];
  /** Build identifiers from left to right, always strings. Empty when absent. */
  build: string[];
}

/* ------------------------------------------------------------------ grammar */

/** `0`, or digits with no leading zero. */
const NUMBER = "(?:0|[1-9]\\d*)";
/** A range wildcard: `x`, `X` or `*`. */
const WILDCARD = "[xX*]";
/**
 * A prerelease identifier: either a number without a leading zero, or a
 * sequence holding at least one letter or dash, so `007` stays invalid.
 */
const IDENTIFIER = `${NUMBER}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*`;
/** One or more identifiers joined by dots. */
const IDENTIFIER_LIST = `${IDENTIFIER}(?:\\.${IDENTIFIER})*`;
/** A build identifier list; leading zeroes are allowed here. */
const BUILD = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";

const VERSION_RE = new RegExp(
  `^(${NUMBER})\\.(${NUMBER})\\.(${NUMBER})` +
    `(?:-(${IDENTIFIER_LIST}))?` +
    `(?:\\+(${BUILD}))?$`,
);
/** The third part of a range partial, which may carry a prerelease and build. */
const PATCH_RE = new RegExp(
  `^(${NUMBER})(?:-(${IDENTIFIER_LIST}))?(?:\\+(${BUILD}))?$`,
);
const NUMBER_RE = new RegExp(`^${NUMBER}$`);
const WILDCARD_RE = new RegExp(`^${WILDCARD}$`);
const WHITESPACE = /\s+/;
const HYPHEN = "-";
/** Two character operators must be tried before the one character ones. */
const ITEM_OPERATORS = ["<=", ">=", "<", ">", "=", "^", "~"] as const;

/* ----------------------------------------------------------------- versions */

/** Parses `MAJOR.MINOR.PATCH`, with optional `-prerelease` and `+build`. */
export function parse(version: string): Version {
  const groups = capture(VERSION_RE, version);
  if (groups === null) {
    throw new SyntaxError(`Invalid version: ${JSON.stringify(version)}`);
  }
  const [major, minor, patch, prerelease, build] = groups;
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prerelease === undefined ? [] : splitIdentifiers(prerelease, true),
    build: build === undefined ? [] : splitIdentifiers(build, false),
  };
}

/**
 * Orders two versions, ignoring build metadata. Returns `-1` when `a` is lower
 * than `b`, `1` when it is higher and `0` when they are equal.
 */
export function compare(a: string, b: string): number {
  return compareVersions(parse(a), parse(b));
}

/* ------------------------------------------------------------------- ranges */

/** Whether `version` falls inside `range`. */
export function satisfies(version: string, range: string): boolean {
  return matchesRange(parseRange(range), parse(version));
}

/**
 * The highest of `versions` that falls inside `range`, returned as the very
 * string that was passed in, or `null` when no version does. When several of
 * the highest compare equal the first one in the list wins.
 */
export function maxSatisfying(
  versions: string[],
  range: string,
): string | null {
  const sets = parseRange(range);
  let best: string | null = null;
  let bestVersion: Version | null = null;
  for (const candidate of versions) {
    const version = parse(candidate);
    if (!matchesRange(sets, version)) continue;
    if (bestVersion === null || compareVersions(version, bestVersion) > 0) {
      best = candidate;
      bestVersion = version;
    }
  }
  return best;
}

/* -------------------------------------------------------------- range model */

type Operator = "<" | "<=" | ">" | ">=" | "=";

/** An operator written on a range item; `""` when the item has none. */
type ItemOperator = Operator | "^" | "~" | "";

/** A single bound: one operator against one full version. */
interface Comparator {
  operator: Operator;
  version: Version;
}

/**
 * A range is one or more sets of comparators. A version matches the range when
 * it passes every comparator of at least one set.
 */
type Range = Comparator[][];

/**
 * A partial: one to three parts, `null` standing for a wildcard. A full
 * partial of three numbers names one version, a shorter one names a band.
 */
interface Partial {
  parts: (number | null)[];
  prerelease: (string | number)[];
}

function parseRange(range: string): Range {
  return range.split("||").map(parseSet);
}

function parseSet(set: string): Comparator[] {
  const text = set.trim();
  // An empty set — "", a blank, or the gap around "||" — allows everything
  // that has no prerelease.
  if (text === "") return anyComparators();

  const items = text.split(WHITESPACE);
  if (items.length === 3 && items[1] === HYPHEN) {
    const [low, , high] = items;
    return hyphenRange(low, high);
  }

  const comparators: Comparator[] = [];
  for (const item of items) {
    if (item === HYPHEN) {
      throw new SyntaxError(
        `Invalid version range ${JSON.stringify(set)}: "-" is only allowed ` +
          "between two versions, as in \"a - b\"",
      );
    }
    comparators.push(...itemComparators(item));
  }
  return comparators;
}

/** `A - B`: from the floor of `A` up to `B`, whichever way `B` is written. */
function hyphenRange(low: string, high: string): Comparator[] {
  const lower = hyphenEndpoint(low);
  const upper = hyphenEndpoint(high);
  return [
    bound(">=", floorOf(lower)),
    isFull(upper) ? bound("<=", floorOf(upper)) : bound("<", nextOf(upper)),
  ];
}

/** A hyphen endpoint is a partial with no operator that starts with a number. */
function hyphenEndpoint(text: string): Partial {
  const partial = parsePartial(text);
  if (partial.parts[0] === null) {
    throw new SyntaxError(
      `Invalid version range ${JSON.stringify(text)}: a hyphen range ` +
        "endpoint has to start with a number",
    );
  }
  return partial;
}

/** The comparators one range item stands for. */
function itemComparators(item: string): Comparator[] {
  const { operator, rest } = splitOperator(item);
  const partial = parsePartial(rest);

  if (operator !== "" && partial.parts[0] === null) {
    throw new SyntaxError(
      `Invalid version range item ${JSON.stringify(item)}: a wildcard ` +
        "cannot be used with an operator",
    );
  }
  // `*`, `x` or `X`, with wildcards after it at most.
  if (partial.parts.every((part) => part === null)) return anyComparators();

  const full = isFull(partial);
  const floor = floorOf(partial);
  const next = nextOf(partial);

  if (operator === "~") {
    return [bound(">=", floor), bound("<", tildeUpper(partial))];
  }
  if (operator === "^") {
    return [bound(">=", floor), bound("<", caretUpper(partial))];
  }
  if (full) {
    // Three numbers name a single version.
    switch (operator) {
      case "<":
        return [bound("<", floor)];
      case "<=":
        return [bound("<=", floor)];
      case ">":
        return [bound(">", floor)];
      case ">=":
        return [bound(">=", floor)];
      default:
        // "=" and a bare partial.
        return [bound("=", floor)];
    }
  }
  // Fewer than three numbers stand for a band of versions.
  switch (operator) {
    case "<":
      return [bound("<", floor)];
    case "<=":
      return [bound("<", next)];
    case ">":
      return [bound(">=", next)];
    default:
      // ">=", "=" and a bare partial.
      return [bound(">=", floor), bound("<", next)];
  }
}

/** Splits the operator off the front of a range item, if there is one. */
function splitOperator(item: string): { operator: ItemOperator; rest: string } {
  for (const operator of ITEM_OPERATORS) {
    if (item.startsWith(operator)) {
      return { operator, rest: item.slice(operator.length) };
    }
  }
  return { operator: "", rest: item };
}

/* --------------------------------------------------------------- partials */

/**
 * Parses the partial of a range item. At most three parts are looked for; the
 * text after the second dot is kept whole so that the dots of a prerelease do
 * not look like part separators.
 */
function parsePartial(text: string): Partial {
  const slots = splitSlots(text);
  const parts: (number | null)[] = [];
  let prerelease: (string | number)[] = [];
  let wildcard = false;

  for (const [index, slot] of slots.entries()) {
    const last = index === slots.length - 1;
    const patch = last ? capture(PATCH_RE, slot) : null;
    if (patch !== null) {
      if (wildcard) throw invalidRange(text);
      parts.push(Number(patch[0]));
      prerelease = patch[1] === undefined ? [] : splitIdentifiers(patch[1], true);
      continue;
    }
    if (WILDCARD_RE.test(slot)) {
      parts.push(null);
      wildcard = true;
      continue;
    }
    if (wildcard || !NUMBER_RE.test(slot)) throw invalidRange(text);
    parts.push(Number(slot));
  }

  return { parts, prerelease };
}

function splitSlots(text: string): string[] {
  const slots: string[] = [];
  let rest = text;
  for (let count = 0; count < 2; count++) {
    const dot = rest.indexOf(".");
    if (dot === -1) break;
    slots.push(rest.slice(0, dot));
    rest = rest.slice(dot + 1);
  }
  slots.push(rest);
  return slots;
}

/** Whether a partial gives all three numbers, so it names one version. */
function isFull(partial: Partial): boolean {
  return partial.parts.length === 3 &&
    partial.parts.every((part) => part !== null);
}

/** The partial with every wildcard set to `0`, keeping its prerelease. */
function floorOf(partial: Partial): Version {
  return versionOf(filled(partial), isFull(partial) ? partial.prerelease : []);
}

/** The first version above the band a partial covers. */
function nextOf(partial: Partial): Version {
  const numbers = filled(partial);
  const index = lastGiven(partial);
  if (index !== -1) numbers[index] += 1;
  return versionOf(numbers);
}

/** The upper bound of `~`: the minor when one was given, else the major. */
function tildeUpper(partial: Partial): Version {
  const numbers = filled(partial);
  const index = partial.parts.length > 1 && partial.parts[1] !== null ? 1 : 0;
  numbers[index] += 1;
  return versionOf(numbers);
}

/**
 * The upper bound of `^`: raise the leftmost given number that is not zero and
 * zero everything after it. When every given number is zero the last given one
 * is raised instead.
 */
function caretUpper(partial: Partial): Version {
  const numbers = filled(partial);
  let nonzero = -1;
  let last = -1;
  for (const [index, part] of partial.parts.entries()) {
    if (part === null) continue;
    last = index;
    if (nonzero === -1 && part !== 0) nonzero = index;
  }
  const index = nonzero === -1 ? last : nonzero;
  if (index !== -1) numbers[index] += 1;
  return versionOf(numbers);
}

/** The index of the last part that is a number, or `-1` when there is none. */
function lastGiven(partial: Partial): number {
  let index = -1;
  for (const [position, part] of partial.parts.entries()) {
    if (part !== null) index = position;
  }
  return index;
}

/** The parts of a partial as numbers, wildcards as zeroes. */
function filled(partial: Partial): number[] {
  return partial.parts.map((part) => part ?? 0);
}

/* ---------------------------------------------------------------- matching */

/** Which side of a comparator a version has to fall on. */
const PASSES: Record<Operator, (order: number) => boolean> = {
  "<": (order) => order < 0,
  "<=": (order) => order <= 0,
  ">": (order) => order > 0,
  ">=": (order) => order >= 0,
  "=": (order) => order === 0,
};

function matchesRange(range: Range, version: Version): boolean {
  return range.some((set) => matchesSet(set, version));
}

function matchesSet(set: Comparator[], version: Version): boolean {
  const passes = set.every((comparator) =>
    PASSES[comparator.operator](compareVersions(version, comparator.version))
  );
  if (!passes) return false;
  if (version.prerelease.length === 0) return true;
  // A prerelease only counts for a set that talks about that very version.
  return set.some((comparator) =>
    comparator.version.prerelease.length > 0 &&
    comparator.version.major === version.major &&
    comparator.version.minor === version.minor &&
    comparator.version.patch === version.patch
  );
}

/* ---------------------------------------------------------------- ordering */

function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePrerelease(a.prerelease, b.prerelease);
}

function comparePrerelease(
  a: (string | number)[],
  b: (string | number)[],
): number {
  // Without a prerelease a version is higher than one with.
  if (a.length === 0) return b.length === 0 ? 0 : 1;
  if (b.length === 0) return -1;

  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index++) {
    const order = compareIdentifiers(a[index], b[index]);
    if (order !== 0) return order;
  }
  // Everything shared is equal, so the shorter list is the lower one.
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

function compareIdentifiers(a: string | number, b: string | number): number {
  if (typeof a === "number" && typeof b === "number") {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  // A number is always lower than a string.
  if (typeof a === "number") return -1;
  if (typeof b === "number") return 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/* ---------------------------------------------------------------- helpers */

function versionOf(
  numbers: number[],
  prerelease: (string | number)[] = [],
): Version {
  return {
    major: numbers[0] ?? 0,
    minor: numbers[1] ?? 0,
    patch: numbers[2] ?? 0,
    prerelease,
    build: [],
  };
}

function bound(operator: Operator, version: Version): Comparator {
  return { operator, version };
}

/** The comparators standing for "every version without a prerelease". */
function anyComparators(): Comparator[] {
  return [bound(">=", versionOf([0, 0, 0]))];
}

/** The capture groups of `pattern` against `input`, or `null` when it fails. */
function capture(
  pattern: RegExp,
  input: string,
): (string | undefined)[] | null {
  const match: (string | undefined)[] | null = pattern.exec(input);
  return match === null ? null : match.slice(1);
}

/** Splits a dot separated identifier list; numeric ones become numbers. */
function splitIdentifiers(
  text: string,
  numeric: boolean,
): (string | number)[] {
  return text.split(".").map((identifier) =>
    numeric && NUMBER_RE.test(identifier) ? Number(identifier) : identifier
  );
}

function invalidRange(text: string): SyntaxError {
  return new SyntaxError(`Invalid version range: ${JSON.stringify(text)}`);
}
