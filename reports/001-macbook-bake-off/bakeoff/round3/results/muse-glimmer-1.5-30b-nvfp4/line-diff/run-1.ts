export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

type DiffOp<T> = {
  kind: "keep" | "delete" | "insert";
  line: T;
};

function diffGeneric<T>(
  a: readonly T[],
  b: readonly T[],
  equal: (x: T, y: T) => boolean,
): DiffOp<T>[] {
  // Trim a common prefix and suffix. Matching equal first or last lines
  // can always be part of a shortest diff, and trimming keeps the DP
  // table as small as possible.
  let startA = 0;
  let startB = 0;
  while (
    startA < a.length &&
    startB < b.length &&
    equal(a[startA], b[startB])
  ) {
    startA++;
    startB++;
  }

  let endA = a.length;
  let endB = b.length;
  while (
    endA > startA &&
    endB > startB &&
    equal(a[endA - 1], b[endB - 1])
  ) {
    endA--;
    endB--;
  }

  const n = endA - startA;
  const m = endB - startB;

  // dp[i][j] is the LCS length of the remaining suffixes
  // a[startA + i .. endA) and b[startB + j .. endB).
  const dp: number[][] = new Array<number[]>(n + 1);
  for (let i = 0; i <= n; i++) {
    dp[i] = new Array<number>(m + 1).fill(0);
  }

  for (let i = n - 1; i >= 0; i--) {
    const aValue = a[startA + i];
    const dpRow = dp[i];
    const dpNext = dp[i + 1];
    for (let j = m - 1; j >= 0; j--) {
      if (equal(aValue, b[startB + j])) {
        dpRow[j] = dpNext[j + 1] + 1;
      } else {
        dpRow[j] = dpNext[j] >= dpRow[j + 1] ? dpNext[j] : dpRow[j + 1];
      }
    }
  }

  const ops: DiffOp<T>[] = [];

  for (let k = 0; k < startA; k++) {
    ops.push({ kind: "keep", line: a[k] });
  }

  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && equal(a[startA + i], b[startB + j])) {
      ops.push({ kind: "keep", line: a[startA + i] });
      i++;
      j++;
    } else if (j < m && (i >= n || dp[i][j + 1] > dp[i + 1][j])) {
      ops.push({ kind: "insert", line: b[startB + j] });
      j++;
    } else {
      // Preferring delete unless an insert is strictly better preserves
      // optimality and guarantees that an insert is never directly
      // followed by a delete.
      ops.push({ kind: "delete", line: a[startA + i] });
      i++;
    }
  }

  for (let k = endA; k < a.length; k++) {
    ops.push({ kind: "keep", line: a[k] });
  }

  return ops;
}

export function diffLines(a: string[], b: string[]): Op[] {
  return diffGeneric(a, b, (x, y) => x === y) as unknown as Op[];
}

interface ParsedLine {
  text: string;
  hasNewline: boolean;
}

function parseText(text: string): ParsedLine[] {
  if (text === "") {
    return [];
  }

  const parts = text.split("\n");
  const lines: ParsedLine[] = [];

  if (text.endsWith("\n")) {
    // The final split element is the empty string after the last newline
    // and does not represent another line.
    for (let i = 0; i < parts.length - 1; i++) {
      lines.push({ text: parts[i], hasNewline: true });
    }
  } else {
    for (let i = 0; i < parts.length; i++) {
      lines.push({ text: parts[i], hasNewline: i < parts.length - 1 });
    }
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

  if (
    typeof context !== "number" ||
    !Number.isInteger(context) ||
    context < 0
  ) {
    throw new RangeError("context must be a non-negative integer");
  }

  const aLines = parseText(a);
  const bLines = parseText(b);

  const ops = diffGeneric(
    aLines,
    bLines,
    (x, y) => x.text === y.text && x.hasNewline === y.hasNewline,
  );

  if (!ops.some((op) => op.kind !== "keep")) {
    return "";
  }

  // Prefix counts of lines consumed from each input.
  const prefA: number[] = new Array<number>(ops.length + 1).fill(0);
  const prefB: number[] = new Array<number>(ops.length + 1).fill(0);
  for (let i = 0; i < ops.length; i++) {
    prefA[i + 1] =
      prefA[i] + (ops[i].kind === "keep" || ops[i].kind === "delete" ? 1 : 0);
    prefB[i + 1] =
      prefB[i] + (ops[i].kind === "keep" || ops[i].kind === "insert" ? 1 : 0);
  }

  interface ChangeRun {
    start: number;
    end: number; // exclusive
  }

  const runs: ChangeRun[] = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index].kind === "keep") {
      index++;
      continue;
    }
    const start = index;
    while (index < ops.length && ops[index].kind !== "keep") {
      index++;
    }
    runs.push({ start, end: index });
  }

  interface HunkGroup {
    firstRun: number;
    lastRun: number;
  }

  const groups: HunkGroup[] = [];
  for (let r = 0; r < runs.length; r++) {
    if (r === 0) {
      groups.push({ firstRun: 0, lastRun: 0 });
      continue;
    }
    const gap = runs[r].start - runs[r - 1].end;
    if (gap <= 2 * context) {
      groups[groups.length - 1].lastRun = r;
    } else {
      groups.push({ firstRun: r, lastRun: r });
    }
  }

  const out: string[] = [];

  for (const group of groups) {
    const hunkStart = Math.max(0, runs[group.firstRun].start - context);
    const hunkEnd = Math.min(
      ops.length,
      runs[group.lastRun].end + context,
    );

    const aCount = prefA[hunkEnd] - prefA[hunkStart];
    const bCount = prefB[hunkEnd] - prefB[hunkStart];
    const aStart = aCount === 0 ? prefA[hunkStart] : prefA[hunkStart] + 1;
    const bStart = bCount === 0 ? prefB[hunkStart] : prefB[hunkStart] + 1;

    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`);

    for (let k = hunkStart; k < hunkEnd; k++) {
      const op = ops[k];
      const prefix = op.kind === "keep"
        ? " "
        : op.kind === "delete"
        ? "-"
        : "+";
      out.push(prefix + op.line.text + "\n");
      if (!op.line.hasNewline) {
        out.push("\\ No newline at end of file\n");
      }
    }
  }

  return out.join("");
}
