```ts
export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

type InternalVersion = {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
};

type ComparatorOp = "<" | "<=" | ">" | ">=" | "=";

type Comparator = {
  op: ComparatorOp;
  version: InternalVersion;
};

type Partial = {
  values: number[];
  prerelease: (string | number)[];
};

const VERSION_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_PART_RE = /^(0|[1-9]\d*)$/;
const DIGITS_RE = /^\d+$/;
const IDENTIFIER_RE = /^[0-9A-Za-z-]+$/;

export function parse(version: string): Version {
  if (typeof version !== "string") {
    throw new SyntaxError("Invalid version");
  }
  const match = VERSION_RE.exec(version);
  if (match === null) {
    throw new SyntaxError(`Invalid version: ${version}`);
  }
  const prerelease: (string | number)[] =
    match[4] === undefined
      ? []
      : match[4].split(".").map((id) => (DIGITS_RE.test(id) ? Number(id) : id));
  const build: string[] = match[5] === undefined ? [] : match[5].split(".");
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
    build,
  };
}

function compareInternal(a: InternalVersion, b: InternalVersion): number {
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
    if (typeof ai === "number" && typeof bi === "number") {
      if (ai !== bi) return ai < bi ? -1 : 1;
    } else if (typeof ai === "number") {
      return -1;
    } else if (typeof bi === "number") {
      return 1;
    } else {
      if (ai !== bi) return (ai as string) < (bi as string) ? -1 : 1;
    }
  }
  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

export function compare(a: string, b: string): number {
  return compareInternal(parse(a), parse(b));
}

function parsePrereleaseString(value: string): (string | number)[] {
  const result: (string | number)[] = [];
  for (const identifier of value.split(".")) {
    if (identifier === "") {
      throw new SyntaxError(`Invalid prerelease: ${value}`);
    }
    if (DIGITS_RE.test(identifier)) {
      if (identifier.length > 1 && identifier[0] === "0") {
        throw new SyntaxError(`Invalid prerelease: ${value}`);
      }
      result.push(Number(identifier));
    } else {
      if (!IDENTIFIER_RE.test(identifier)) {
        throw new SyntaxError(`Invalid prerelease: ${value}`);
      }
      result.push(identifier);
    }
  }
  return result;
}

function parsePartial(input: string): Partial {
  if (input === "") {
    throw new SyntaxError(`Invalid partial: ${input}`);
  }

  let rest = input;
  let buildStr: string | undefined;
  let preStr: string | undefined;

  const plusIdx = rest.indexOf("+");
  if (plusIdx !== -1) {
    if (rest.indexOf("+", plusIdx + 1) !== -1) {
      throw new SyntaxError(`Invalid partial: ${input}`);
    }
    buildStr = rest.slice(plusIdx + 1);
    rest = rest.slice(0, plusIdx);
    if (buildStr === "") {
      throw new SyntaxError(`Invalid partial: ${input}`);
    }
    for (const id of buildStr.split(".")) {
      if (!IDENTIFIER_RE.test(id)) {
        throw new SyntaxError(`Invalid partial: ${input}`);
      }
    }
  }

  const dashIdx = rest.indexOf("-");
  if (dashIdx !== -1) {
    preStr = rest.slice(dashIdx + 1);
    rest = rest.slice(0, dashIdx);
    if (preStr === "") {
      throw new SyntaxError(`Invalid partial: ${input}`);
    }
  }

  if (rest === "") {
    throw new SyntaxError(`Invalid partial: ${input}`);
  }

  const parts = rest.split(".");
  if (parts.length < 1 || parts.length > 3) {
    throw new SyntaxError(`Invalid partial: ${input}`);
  }

  let seenWildcard = false;
  const values: number[] = [];
  for (const part of parts) {
    if (part === "x" || part === "X" || part === "*") {
      seenWildcard = true;
      continue;
    }
    if (seenWildcard) {
      throw new SyntaxError(`Invalid partial: ${input}`);
    }
    if (!NUMERIC_PART_RE.test(part))