export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

type ParsedLine = {
  text: string;
  hasNewline: boolean;
};

type CoreOp<T> = {
  kind: "keep" | "delete" | "insert";
  value: T;
};

function diffCore<T>(
  a: readonly T[],
  b: readonly T[],
  equal: (x: T, y: T) => boolean,
): CoreOp<T>[] {
  const n = a.length;
  const m = b.length;

  if (n === 0) {
    return b.map((value) => ({ kind: "insert" as const, value }));
  }
  if (m === 0) {
    return a.map((value) => ({ kind: "delete" as const, value }));
  }

  // dp[i][j] is the LCS length of the suffixes a[i:] and b[j:].
  const stride = m + 1;
  const dp = new Int32Array((n + 1) * stride);

  for (let i = n - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    const ai = a[i];
    for (let j = m - 1; j >= 0; j--) {
      if (equal(ai, b[j])) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const deleteValue = dp[nextRow + j];
        const insertValue = dp[row + j + 1];
        dp[row + j] = deleteValue >= insertValue ? deleteValue : insertValue;
      }
    }
  }

  const ops: CoreOp<T>[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (equal(a[i], b[j])) {
      ops.push({ kind: "keep", value: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      ops.push({ kind: "delete", value: a[i] });
      i++;
    } else {
      ops.push({ kind: "insert", value: b[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: "delete", value: a[i] });
    i++;
  }
  while (j < m) {
    ops.push({ kind: "insert", value: b[j] });
    j++;
  }

  // Normalize each change run so all deletes precede all inserts.
  // Swapping adjacent inserts/deletes does not change which lines of
  // `a` or `b` are consumed, nor the number of edits.
  const normalized: CoreOp<T>[] = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].kind === "keep") {
      normalized.push(ops[k]);
      k++;
    } else {
      let end = k + 1;
      while (end < ops.length && ops[end].kind !== "keep") {
        end++;
      }
      for (let t = k; t < end; t++) {
        if (ops[t].kind === "delete") normalized.push(ops[t]);
      }
      for (let t = k; t < end; t++) {
        if (ops[t].kind === "insert") normalized.push(ops[t]);
      }
      k = end;
    }
  }
  return normalized;
}

export function diffLines(a: string[], b: string[]): Op[] {
  return diffCore(a, b, (x, y) => x === y).map((op) => ({
    kind: op.kind,
    line: op.value,
  }));
}

function splitLines(text: string): ParsedLine[] {
  const lines: ParsedLine[] = [];
  let start = 0;
  while (start < text.length) {
    const newlineIndex = text.indexOf("\n", start);
    if (newlineIndex === -1) {
      lines.push({ text: text.slice(start), hasNewline: false });
      break;
    }
    lines.push({ text: text.slice(start, newlineIndex), hasNewline: true });
    start = newlineIndex + 1;
  }
  return lines;
}

export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  let context = 3;
  const providedContext = options?.context;
  if (providedContext !== undefined) {
    context = providedContext;
  }
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError("context must be a non-negative integer");
  }

  const aLines = splitLines(a);
  const bLines = splitLines(b);
  const ops = diffCore(
    aLines,
    bLines,
    (x, y) => x.text === y.text && x.hasNewline === y.hasNewline,
  );

  const runs: { start: number; end: number }[] = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index].kind === "keep") {
      index++;
    } else {
      const start = index;
      while (index < ops.length && ops[index].kind !== "keep") {
        index++;
      }
      runs.push({ start, end: index });
    }
  }
  if (runs.length === 0) {
    return "";
  }

  const hunks: { firstRun: number; lastRun: number }[] = [];
  let firstRun = 0;
  for (let r = 1; r < runs.length; r++) {
    if (runs[r].start - runs[r - 1].end > 2 * context) {
      hunks.push({ firstRun, lastRun: r - 1 });
      firstRun = r;
    }
  }
  hunks.push({ firstRun, lastRun: runs.length - 1 });

  const aBefore = new Array<number>(ops.length + 1);
  const bBefore = new Array<number>(ops.length + 1);
  aBefore[0] = 0;
  bBefore[0] = 0;
  for (let idx = 0; idx < ops.length; idx++) {
    aBefore[idx + 1] = aBefore[idx] + (ops[idx].kind === "insert" ? 0 : 1);
    bBefore[idx + 1] = bBefore[idx] + (ops[idx].kind === "delete" ? 0 : 1);
  }

  const out: string[] = [];
  for (const hunk of hunks) {
    const start = Math.max(0, runs[hunk.firstRun].start - context);
    const end = Math.min(ops.length, runs[hunk.lastRun].end + context);
    const aCount = aBefore[end] - aBefore[start];
    const bCount = bBefore[end] - bBefore[start];
    const aStart = aCount === 0 ? aBefore[start] : aBefore[start] + 1;
    const bStart = bCount === 0 ? bBefore[start] : bBefore[start] + 1;

    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`);
    for (let idx = start; idx < end; idx++) {
      const op = ops[idx];
      const prefix = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      out.push(prefix + op.value.text + "\n");
      if (!op.value.hasNewline) {
        out.push("\\ No newline at end of file\n");
      }
    }
  }
  return out.join("");
}
