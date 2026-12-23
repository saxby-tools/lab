export interface Version {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string[];
}

function validateNumber(s: string) {
  if (!/^\d+$/.test(s)) throw new SyntaxError(`Invalid number: ${s}`);
  if (s.length > 1 && s[0] === '0') throw new SyntaxError(`Leading zero not allowed: ${s}`);
  return parseInt(s, 10);
}

export function parse(version: string): Version {
  const match = version.match(/^([0-9.]+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/);
  if (!match) throw new SyntaxError(`Invalid version: ${version}`);

  const [full, verPart, prePart, buildPart] = match;
  const parts = verPart.split('.');
  if (parts.length !== 3) throw new SyntaxError(`Version must have 3 parts: ${version}`);

  const major = validateNumber(parts[0]);
  const minor = validateNumber(parts[1]);
  const patch = validateNumber(parts[2]);

  const parseId = (id: string, isPre: boolean) => {
    if (/^\d+$/.test(id)) {
      if (isPre) {
        if (id.length > 1 && id[0] === '0') throw new SyntaxError(`Leading zero in numeric prerelease: ${id}`);
        return parseInt(id, 10);
      }
    }
    return id;
  };

  const prerelease: (string | number)[] = prePart
    ? prePart.split('.').map((id) => {
      if (id === '') throw new SyntaxError(`Empty identifier in prerelease: ${version}`);
      return parseId(id, true);
    })
    : [];

  const build: string[] = buildPart
    ? buildPart.split('.').map((id) => {
        if (id === '') throw new SyntaxError(`Empty identifier in build: ${version}`);
        return id;
      })
    : [];

  return { major, minor, patch, prerelease, build };
}

export function compare(aStr: string, bStr: string): number {
  const a = parse(aStr);
  const b = parse(bStr);

  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  if (a.prerelease.length === 0 && b.prerelease.length > 0) return 1;
  if (a.prerelease.length > 0 && b.prerelease.length === 0) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    const aiType = typeof ai;
    const biType = typeof bi;

    if (aiType === 'number' && biType === 'number') {
      if (ai !== bi) return ai > bi ? 1 : -1;
    } else if (aiType === 'string' && biType === 'string') {
      if (ai !== bi) return ai > bi ? 1 : -1;
    } else {
      // Number is lower than string
      return aiType === 'number' ? -1 : 1;
    }
  }

  if (a.prerelease.length !== b.prerelease.length) {
    return a.prerelease.length > b.prerelease.length ? 1 : -1;
  }

  return 0;
}

interface PartialVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  numParts: number;
}

function parsePartial(p: string): PartialVersion {
  const match = p.match(/^([0-9A-Za-z.*X ]+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/);
  if (!match) throw new SyntaxError(`Invalid partial: ${p}`);
  const [full, verPart, prePart] = match;

  const parts = verPart.split('.');
  if (parts.length > 3) throw new SyntaxError(`Too many parts: ${p}`);

  const processed: (number | string)[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === 'x' || part === 'X' || part === '*') {
      processed.push('*');
      // After a wildcard only wildcards may follow
      for (let j = i + 1; j < parts.length; j++) {
        if (parts[j] !== 'x' && parts[j] !== 'X' && parts[j] !== '*') {
          throw new SyntaxError(`Wildcards must be at the end: ${p}`);
        }
      }
      break;
    } else {
      processed.push(validateNumber(part));
    }
  }

  const major = (processed[0] as number) || 0;
  const minor = (processed[1] as number) || 0;
  const patch = (processed[2] as number) || 0;

  // Only 3-number partials can have prereleases
  if (parts.length === 3 && !processed.includes('*') && prePart) {
    const pre = prePart.split('.').map(id => {
      if (id === '') throw new SyntaxError(`Empty identifier: ${p}`);
      return /^\d+$/.test(id) ? (id.length > 1 && id[0] === '0' ? (() => { throw new SyntaxError(); })() : parseInt(id, 10)) : id;
    });
    return { major, minor, patch, prerelease: pre, numParts: 3 };
  } else if (parts.length === 3 && !processed.includes('*') && !prePart) {
    return { major, minor, patch, prerelease: [], numParts: 3 };
  } else if (parts.length === 3 && processed.includes('*')) {
    return { major, minor, patch, prerelease: [], numParts: 3 };
  } else {
    if (prePart) throw new SyntaxError(`Prerelease only allowed on full versions: ${p}`);
    return { major, minor, patch, prerelease: [], numParts: parts.length };
  }
}

function getFloor(p: PartialVersion): Version {
  return { major: p.major, minor: p.minor, patch: p.patch, prerelease: p.prerelease, build: [] };
}

function getNext(p: PartialVersion): Version {
  const floor = getFloor(p);
  if (p.numParts === 1) {
    floor.major++;
    floor.minor = 0;
    floor.patch = 0;
  } else if (p.numParts === 2) {
    floor.minor++;
    floor.patch = 0;
  } else {
    floor.patch++;
  }
  floor.prerelease = [];
  return floor;
}

type Comparator = { op: string; version: Version };

function resolveItem(item: string): Comparator[] {
  const ops = ['>=', '<=', '>', '<', '=', '^', '~'];
  let op = '';
  let partialStr = item;

  for (const o of ops) {
    if (item.startsWith(o)) {
      op = o;
      partialStr = item.slice(o.length);
      break;
    }
  }

  if (partialStr === '*' || partialStr === 'x' || partialStr === 'X') {
    if (op !== '' && op !== '=' && op !== '^' && op !== '~') throw new SyntaxError(`Invalid op with wildcard: ${item}`);
    return [{ op: '>=', version: { major: 0, minor: 0, patch: 0, prerelease: [], build: [] } }];
  }

  if (op !== '' && (partialStr.startsWith('*') || partialStr.startsWith('x') || partialStr.startsWith('X'))) {
    throw new SyntaxError(`Operator before wildcard starting partial: ${item}`);
  }

  const p = parsePartial(partialStr);
  const floor = getFloor(p);
  const next = getNext(p);

  switch (op) {
    case '=': return [{ op: '=', version: floor }];
    case '>':
      return p.numParts === 3 ? [{ op: '>', version: floor }] : [{ op: '>=', version: next }];
    case '>=': return [{ op: '>=', version: floor }];
    case '<':
      return p.numParts === 3 ? [{ op: '<', version: floor }] : [{ op: '<', version: floor }];
    case '<=':
      return p.numParts === 3 ? [{ op: '<=', version: floor }] : [{ op: '<', version: next }];
    case '~': {
      const lower = floor;
      let upper: Version;
      if (p.numParts >= 2) {
        upper = { major: p.major, minor: p.minor + 1, patch: 0, prerelease: [], build: [] };
      } else {
        upper = { major: p.major + 1, minor: 0, patch: 0, prerelease: [], build: [] };
      }
      return [{ op: '>=', version: lower }, { op: '<', version: upper }];
    }
    case '^': {
      const lower = floor;
      let upper: Version = { major: 0, minor: 0, patch: 0, prerelease: [], build: [] };
      const vals = [p.major, p.minor, p.patch].slice(0, p.numParts);
      const firstNonZero = vals.findIndex(v => v !== 0);
      if (firstNonZero !== -1) {
        const copy = [...vals];
        copy[firstNonZero]++;
        upper.major = copy[0] || 0;
        upper.minor = copy[1] || 0;
        upper.patch = copy[2] || 0;
      } else {
        const copy = [...vals];
        copy[vals.length - 1]++;
        upper.major = copy[0] || 0;
        upper.minor = copy[1] || 0;
        upper.patch = copy[2] || 0;
      }
      return [{ op: '>=', version: lower }, { op: '<', version: upper }];
    }
    case '': {
      if (p.numParts === 3 && !partialStr.includes('*')) return [{ op: '=', version: floor }];
      return [{ op: '>=', version: floor }, { op: '<', version: next }];
    }
  }
}

function compareVersions(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  if (a.prerelease.length === 0 && b.prerelease.length > 0) return 1;
  if (a.prerelease.length > 0 && b.prerelease.length === 0) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i], bi = b.prerelease[i];
    if (typeof ai === 'number' && typeof bi === 'number') {
      if (ai !== bi) return ai > bi ? 1 : -1;
    } else if (typeof ai === 'string' && typeof bi === 'string') {
      if (ai !== bi) return ai > bi ? 1 : -1;
    } else {
      return typeof ai === 'number' ? -1 : 1;
    }
  }
  return a.prerelease.length === b.prerelease.length ? 0 : (a.prerelease.length > b.prerelease.length ? 1 : -1);
}

export function satisfies(versionStr: string, range: string): boolean {
  const v = parse(versionStr);
  const sets = range.split('||');

  for (const setStr of sets) {
    const trimmed = setStr.trim();
    if (!trimmed) {
      if (v.prerelease.length === 0) return true;
      continue;
    }

    const items = trimmed.split(/\s+/);
    if (items.length === 3 && items[1] === '-') {
      const pA = parsePartial(items[0]);
      const pB = parsePartial(items[2]);
      const lower = getFloor(pA);
      const upper = pB.numParts === 3 ? getFloor(pB) : getNext(pB);
      const opUpper = pB.numParts === 3 ? '<=' : '<';

      const satisfiesLower = compareVersions(v, lower) >= 0;
      const satisfiesUpper = compareVersions(v, upper) <= (opUpper === '<=' ? 0 : -1);
      if (satisfiesLower && satisfiesUpper) {
        if (v.prerelease.length === 0) return true;
        if ((lower.major === v.major && lower.minor === v.minor && lower.patch === v.patch && lower.prerelease.length > 0) ||
            (upper.major === v.major && upper.minor === v.minor && upper.patch === v.patch && upper.prerelease.length > 0)) {
          return true;
        }
      }
      continue;
    }

    let allPassed = true;
    let hasPrereleaseMatch = false;

    for (const item of items) {
      const comps = resolveItem(item);
      for (const { op, version: cv } of comps) {
        const cmp = compareVersions(v, cv);
        const pass = (op === '=' && cmp === 0) || (op === '>=' && cmp >= 0) || (op === '>' && cmp > 0) || (op === '<=' && cmp <= 0) || (op === '<' && cmp < 0);
        if (!pass) { allPassed = false; break; }
        if (cv.prerelease.length > 0 && cv.major === v.major && cv.minor === v.minor && cv.patch === v.patch) {
          hasPrereleaseMatch = true;
        }
      }
      if (!allPassed) break;
    }

    if (allPassed) {
      if (v.prerelease.length === 0) return true;
      if (hasPrereleaseMatch) return true;
    }
  }
  return false;
}

export function maxSatisfying(versions: string[], range: string): string | null {
  let best: string | null = null;
  for (const vStr of versions) {
    if (!satisfies(vStr, range)) continue;
    if (best === null || compare(vStr, best) > 0) {
      best = vStr;
    }
  }
  return best;
}

