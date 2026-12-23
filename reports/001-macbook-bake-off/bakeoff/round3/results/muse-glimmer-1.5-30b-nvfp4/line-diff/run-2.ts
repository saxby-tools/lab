export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

type InternalOp<T> =
  | { kind: "keep"; item: T }
  | { kind: "delete"; item: T }
  | { kind: "insert"; item: T };

function diffInternal<T>(
  a: readonly T[],
  b: readonly T[],
  equal: (x: T, y: T) => boolean,
): InternalOp<T>[] {
  let prefix = 0;
  while (
    prefix < a.length &&
    prefix < b.length &&
    equal(a[prefix], b[prefix])
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    equal(a[a.length - 1 - suffix], b[b.length - 1 - suffix])
  ) {
    suffix++;
  }

  const aMidLength = a.length - prefix - suffix;
  const bMidLength = b.length - prefix - suffix;

  const middle: InternalOp<T>[] = [];

  if (aMidLength === 0) {
    for (let j = 0; j < bMidLength; j++) {
      middle.push({ kind: "insert", item: b[prefix + j] });
    }
  } else if (bMidLength === 0) {
    for (let i = 0; i < aMidLength; i++) {
      middle.push({ kind: "delete", item: a[prefix + i] });
    }
  } else {
    const n = aMidLength;
    const m = bMidLength;
    const width = m + 1;
    const dp = new Int32Array((n + 1) * width);

    for (let i = n - 1; i >= 0; i--) {
      const aValue = a[prefix + i];
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = m - 1; j >= 0; j--) {
        if (equal(aValue, b[prefix + j])) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (equal(a[prefix + i], b[prefix + j])) {
        middle.push({ kind: "keep", item: a[prefix + i] });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        middle.push({ kind: "delete", item: a[prefix + i] });
        i++;
      } else {
        middle.push({ kind: "insert", item: b[prefix + j] });
        j++;
      }
    }
    while (i < n) {
      middle.push({ kind: "delete", item: a[prefix + i] });
      i++;
    }
    while (j < m) {
      middle.push({ kind: "insert", item: b[prefix + j] });
      j++;
    }
  }

  const all: InternalOp<T>[] = [];
  for (let k = 0; k < prefix; k++) {
    all.push({ kind: "keep", item: a[k] });
  }
  for (const op of middle) {
    all.push(op);
  }
  for (let k = 0; k < suffix; k++) {
    all.push({ kind: "keep", item: a[a.length - suffix + k] });
  }

  // Ensure every change run lists all deletes before all inserts.
  const result: InternalOp<T>[] = [];
  let idx = 0;
  while (idx < all.length) {
    if (all[idx].kind === "keep") {
      result.push(all[idx]);
      idx++;
    } else {
      let end = idx;
      while (end < all.length && all[end].kind !== "keep") {
        end++;
      }
      for (let k = idx; k < end; k++) {
        if (all[k].kind === "delete") result.push(all[k]);
      }
      for (let k = idx; k < end; k++) {
        if (all[k].kind === "insert") result.push(all[k]);
      }
      idx = end;
    }
  }
  return result;
}

export function diffLines(a: string[], b: string[]): Op[] {
  const internal = diffInternal(a, b, (x, y) => x === y);
  const result: Op[] = [];
  for (const op of internal) {
    if (op.kind === "keep") {
      result.push({ kind: "keep", line: op.item });
    } else if (op.kind === "delete") {
      result.push({ kind: "delete", line: op.item });
    } else {
      result.push({ kind: "insert", line: op.item });
    }
  }
  return result;
}

interface LineInfo {
  text: string;
  hasNewline: boolean;
}

function splitText(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let start = 0;
  while (start < text.length) {
    const idx = text.indexOf("\n", start);
    if (idx === -1) {
      lines.push({ text: text.slice(start), hasNewline: false });
      break;
    }
    lines.push({ text: text.slice(start, idx), hasNewline: true });
    start = idx + 1;
  }
  return lines;
}

export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const rawContext = options?.context;
  const context = rawContext === undefined ? 3 : rawContext;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError("context must be a non-negative integer");
  }

  const aLines = splitText(a);
  const bLines = splitText(b);

  const diff = diffInternal(
    aLines,
    bLines,
    (x, y) => x.text === y.text && x.hasNewline === y.hasNewline,
  );

  interface Run {
    start: number;
    end: number;
  }

  const runs: Run[] = [];
  let r = 0;
  while (r < diff.length) {
    if (diff[r].kind !== "keep") {
      const start = r;
      while (r < diff.length && diff[r].kind !== "keep") {
        r++;
      }
      runs.push({ start, end: r });
    } else {
      r++;
    }
  }

  if (runs.length === 0) {
    return "";
  }

  const groups: Run[][] = [];
  let current: Run[] = [runs[0]!];
  for (let k = 1; k < runs.length; k++) {
    const gap = runs[k].start - runs[k - 1].end;
    if (gap <= 2 * context) {
      current.push(runs[k]);
    } else {
      groups.push(current);
      current = [runs[k]];
    }
  }
  groups.push(current);

  const prefA = new Int32Array(diff.length + 1);
  const prefB = new Int32Array(diff.length + 1);
  for (let i = 0; i < diff.length; i++) {
    prefA[i + 1] = prefA[i] + (diff[i].kind !== "insert" ? 1 : 0);
    prefB[i + 1] = prefB[i] + (diff[i].kind !== "delete" ? 1 : 0);
  }

  const out: string[] = [];
  for (const group of groups) {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const hunkStart = Math.max(0, first.start - context);
    const hunkEnd = Math.min(diff.length, last.end + context);

    const aBefore = prefA[hunkStart];
    const bBefore = prefB[hunkStart];
    const aCount = prefA[hunkEnd] - aBefore;
    const bCount = prefB[hunkEnd] - bBefore;
    const aStart = aCount === 0 ? aBefore : aBefore + 1;
    const bStart = bCount === 0 ? bBefore : bBefore + 1;

    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`);
    for (let i = hunkStart; i < hunkEnd; i++) {
      const op = diff[i];
      const prefixChar = op.kind === "keep"
        ? " "
        : op.kind === "delete"
        ? "-"
        : "+";
      out.push(prefixChar + op.item.text + "\n");
      if (!op.item.hasNewline) {
        out.push("\\ No newline at end of file\n");
      }
    }
  }
  return out.join("");
}
