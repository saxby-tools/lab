export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

type InternalOp<T> = {
  kind: "keep" | "delete" | "insert";
  item: T;
};

function diffInternal<T>(
  a: readonly T[],
  b: readonly T[],
  equal: (x: T, y: T) => boolean,
): InternalOp<T>[] {
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (
    prefix < n &&
    prefix < m &&
    equal(a[prefix], b[prefix])
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    equal(a[n - 1 - suffix], b[m - 1 - suffix])
  ) {
    suffix++;
  }

  const aMidStart = prefix;
  const aMidEnd = n - suffix;
  const bMidStart = prefix;
  const bMidEnd = m - suffix;
  const nMid = aMidEnd - aMidStart;
  const mMid = bMidEnd - bMidStart;

  const ops: InternalOp<T>[] = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "keep", item: a[i] });
  }

  if (nMid > 0 && mMid > 0) {
    const stride = mMid + 1;
    const dp = new Int32Array((nMid + 1) * stride);

    for (let i = nMid - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = mMid - 1; j >= 0; j--) {
        if (equal(a[aMidStart + i], b[bMidStart + j])) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const del = dp[nextRow + j];
          const ins = dp[row + j + 1];
          dp[row + j] = del >= ins ? del : ins;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < nMid || j < mMid) {
      if (i < nMid && j < mMid && equal(a[aMidStart + i], b[bMidStart + j])) {
        ops.push({ kind: "keep", item: a[aMidStart + i] });
        i++;
        j++;
      } else if (
        j < mMid &&
        (i >= nMid || dp[i * stride + j + 1] > dp[(i + 1) * stride + j])
      ) {
        ops.push({ kind: "insert", item: b[bMidStart + j] });
        j++;
      } else if (i < nMid) {
        ops.push({ kind: "delete", item: a[aMidStart + i] });
        i++;
      } else {
        ops.push({ kind: "insert", item: b[bMidStart + j] });
        j++;
      }
    }
  } else if (nMid > 0) {
    for (let i = 0; i < nMid; i++) {
      ops.push({ kind: "delete", item: a[aMidStart + i] });
    }
  } else if (mMid > 0) {
    for (let j = 0; j < mMid; j++) {
      ops.push({ kind: "insert", item: b[bMidStart + j] });
    }
  }

  for (let i = 0; i < suffix; i++) {
    ops.push({ kind: "keep", item: a[aMidEnd + i] });
  }

  return normalizeRuns(ops);
}

function normalizeRuns<T>(ops: InternalOp<T>[]): InternalOp<T>[] {
  const out: InternalOp<T>[] = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].kind === "keep") {
      out.push(ops[idx]);
      idx++;
    } else {
      let end = idx;
      while (end < ops.length && ops[end].kind !== "keep") {
        end++;
      }
      for (let k = idx; k < end; k++) {
        if (ops[k].kind === "delete") out.push(ops[k]);
      }
      for (let k = idx; k < end; k++) {
        if (ops[k].kind === "insert") out.push(ops[k]);
      }
      idx = end;
    }
  }
  return out;
}

export function diffLines(a: string[], b: string[]): Op[] {
  const internal = diffInternal(a, b, (x, y) => x === y);
  return internal.map((op): Op => ({ kind: op.kind, line: op.item }));
}

interface SplitLine {
  text: string;
  hasNewline: boolean;
}

function splitText(text: string): SplitLine[] {
  if (text === "") return [];
  const lines: SplitLine[] = [];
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
  const context: number;
  if (rawContext === undefined) {
    context = 3;
  } else if (!Number.isInteger(rawContext) || rawContext < 0) {
    throw new RangeError("context must be an integer of 0 or more");
  } else {
    context = rawContext;
  }

  const aLines = splitText(a);
  const bLines = splitText(b);

  const ops = diffInternal(
    aLines,
    bLines,
    (x, y) => x.text === y.text && x.hasNewline === y.hasNewline,
  );

  let hasChange = false;
  for (const op of ops) {
    if (op.kind !== "keep") {
      hasChange = true;
      break;
    }
  }
  if (!hasChange) return "";

  const aPos: number[] = new Array(ops.length + 1);
  const bPos: number[] = new Array(ops.length + 1);
  aPos[0] = 0;
  bPos[0] = 0;
  for (let i = 0; i < ops.length; i++) {
    aPos[i + 1] = aPos[i] + (ops[i].kind === "insert" ? 0 : 1);
    bPos[i + 1] = bPos[i] + (ops[i].kind === "delete" ? 0 : 1);
  }

  const runs: { start: number; end: number }[] = [];
  for (let i = 0; i < ops.length; ) {
    if (ops[i].kind === "keep") {
      i++;
    } else {
      const start = i;
      while (i < ops.length && ops[i].kind !== "keep") i++;
      runs.push({ start, end: i });
    }
  }

  const groups: { firstStart: number; lastEnd: number }[] = [];
  for (let r = 0; r < runs.length; r++) {
    const run = runs[r];
    if (r === 0) {
      groups.push({ firstStart: run.start, lastEnd: run.end });
    } else {
      const prev = runs[r - 1];
      const gap = run.start - prev.end;
      if (gap <= 2 * context) {
        groups[groups.length - 1].lastEnd = run.end;
      } else {
        groups.push({ firstStart: run.start, lastEnd: run.end });
      }
    }
  }

  const out: string[] = [];
  for (const group of groups) {
    const hunkStart = Math.max(0, group.firstStart - context);
    const hunkEnd = Math.min(ops.length, group.lastEnd + context);
    const aCount = aPos[hunkEnd] - aPos[hunkStart];
    const bCount = bPos[hunkEnd] - bPos[hunkStart];
    const aStart = aCount === 0 ? aPos[hunkStart] : aPos[hunkStart] + 1;
    const bStart = bCount === 0 ? bPos[hunkStart] : bPos[hunkStart] + 1;

    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`);

    for (let i = hunkStart; i < hunkEnd; i++) {
      const op = ops[i];
      const prefixChar = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      out.push(prefixChar + op.item.text + "\n");
      if (!op.item.hasNewline) {
        out.push("\\ No newline at end of file\n");
      }
    }
  }
  return out.join("");
}
