export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

interface Line {
  text: string;
  newline: boolean;
}

/* ---- core LCS diff ---- */

function diffOps<T>(
  a: readonly T[],
  b: readonly T[],
  eq: (x: T, y: T) => boolean,
): Array<{ kind: "keep" | "delete" | "insert"; line: T }> {
  const n = a.length;
  const m = b.length;
  const stride = m + 1;
  const dp = new Int32Array((n + 1) * stride);

  for (let i = 1; i <= n; i++) {
    const row = i * stride;
    const prev = (i - 1) * stride;
    const aEl = a[i - 1];
    for (let j = 1; j <= m; j++) {
      if (eq(aEl, b[j - 1])) {
        dp[row + j] = dp[prev + j - 1] + 1;
      } else {
        const up = dp[prev + j];
        const left = dp[row + j - 1];
        dp[row + j] = up >= left ? up : left;
      }
    }
  }

  // Back-track, preferring delete on ties so that in any gap
  // (consecutive deletes + inserts with no keep between them)
  // every delete appears before every insert.
  const ops: Array<{ kind: "keep" | "delete" | "insert"; line: T }> = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (
      i > 0 &&
      j > 0 &&
      eq(a[i - 1], b[j - 1]) &&
      dp[i * stride + j] === dp[(i - 1) * stride + j - 1] + 1
    ) {
      ops.push({ kind: "keep", line: a[i - 1] });
      i--;
      j--;
    } else if (i > 0 && (j === 0 || dp[(i - 1) * stride + j] >= dp[i * stride + j - 1])) {
      ops.push({ kind: "delete", line: a[i - 1] });
      i--;
    } else {
      ops.push({ kind: "insert", line: b[j - 1] });
      j--;
    }
  }

  ops.reverse();
  return ops;
}

export function diffLines(a: string[], b: string[]): Op[] {
  return diffOps(a, b, (x, y) => x === y) as unknown as Op[];
}

/* ---- line parsing for unified ---- */

function parseLines(text: string): Line[] {
  if (text === "") return [];
  const parts = text.split("\n");
  const result: Line[] = [];
  if (text.endsWith("\n")) {
    // trailing empty element from split is not a line
    for (let i = 0; i < parts.length - 1; i++) {
      result.push({ text: parts[i], newline: true });
    }
  } else {
    // all but the last line have a final newline
    for (let i = 0; i < parts.length - 1; i++) {
      result.push({ text: parts[i], newline: true });
    }
    result.push({ text: parts[parts.length - 1], newline: false });
  }
  return result;
}

/* ---- unified diff ---- */

export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const raw = options?.context;
  const context: number = raw === undefined ? 3 : raw;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError("context must be a non-negative integer");
  }

  const linesA = parseLines(a);
  const linesB = parseLines(b);

  const ops = diffOps(linesA, linesB, (x, y) =>
    x.text === y.text && x.newline === y.newline,
  );

  // No changes at all → empty result
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].kind !== "keep") break;
    if (k === ops.length - 1) return "";
  }

  // Collect maximal change runs (contiguous non-keep ops)
  interface Run {
    start: number;
    end: number;
  }
  const runs: Run[] = [];
  for (let k = 0; k < ops.length; ) {
    if (ops[k].kind !== "keep") {
      let end = k;
      while (end + 1 < ops.length && ops[end + 1].kind !== "keep") end++;
      runs.push({ start: k, end });
      k = end + 1;
    } else {
      k++;
    }
  }

  // Merge runs separated by ≤ 2·context keep lines
  const merged: Run[] = [];
  for (const r of runs) {
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && r.start - prev.end - 1 <= 2 * context) {
      prev.end = r.end;
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }

  // Prefix sums: aCount[k] = number of a-lines in ops[0..k-1]
  const aCum = new Int32Array(ops.length + 1);
  const bCum = new Int32Array(ops.length + 1);
  for (let k = 0; k < ops.length; k++) {
    aCum[k + 1] = aCum[k] + (ops[k].kind !== "insert" ? 1 : 0);
    bCum[k + 1] = bCum[k] + (ops[k].kind !== "delete" ? 1 : 0);
  }

  // Emit hunks
  const out: string[] = [];

  for (const run of merged) {
    const hStart = Math.max(0, run.start - context);
    const hEnd = Math.min(ops.length - 1, run.end + context);

    const aBefore = aCum[hStart];
    const bBefore = bCum[hStart];
    const aHunk = aCum[hEnd + 1] - aBefore;
    const bHunk = bCum[hEnd + 1] - bBefore;

    const aStart = aHunk > 0 ? aBefore + 1 : aBefore;
    const bStart = bHunk > 0 ? bBefore + 1 : bBefore;

    out.push(`@@ -${aStart},${aHunk} +${bStart},${bHunk} @@\n`);

    for (let k = hStart; k <= hEnd; k++) {
      const op = ops[k];
      const prefix = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      const line = op.line as Line;
      out.push(prefix + line.text + "\n");
      if (!line.newline) {
        out.push("\\ No newline at end of file\n");
      }
    }
  }

  return out.join("");
}
