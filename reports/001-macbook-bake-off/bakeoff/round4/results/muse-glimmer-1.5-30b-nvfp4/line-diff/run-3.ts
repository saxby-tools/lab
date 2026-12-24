export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

type OpKind = "keep" | "delete" | "insert";

interface InternalOp<T> {
  kind: OpKind;
  item: T;
}

interface ParsedLine {
  text: string;
  hasNewline: boolean;
}

interface ChangeRun {
  start: number;
  end: number;
}

interface HunkRange {
  first: ChangeRun;
  last: ChangeRun;
}

function diffCore<T>(
  a: readonly T[],
  b: readonly T[],
  equal: (x: T, y: T) => boolean,
): InternalOp<T>[] {
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  while (prefix < n && prefix < m && equal(a[prefix], b[prefix])) {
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

  const aMid = a.slice(prefix, n - suffix);
  const bMid = b.slice(prefix, m - suffix);
  const aMidLen = aMid.length;
  const bMidLen = bMid.length;

  const ops: InternalOp<T>[] = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "keep", item: a[i] });
  }

  if (aMidLen === 0) {
    for (const item of bMid) {
      ops.push({ kind: "insert", item });
    }
  } else if (bMidLen === 0) {
    for (const item of aMid) {
      ops.push({ kind: "delete", item });
    }
  } else {
    const width = bMidLen + 1;
    const dp = new Uint32Array((aMidLen + 1) * width);

    for (let i = aMidLen - 1; i >= 0; i--) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      const ai = aMid[i];
      for (let j = bMidLen - 1; j >= 0; j--) {
        if (equal(ai, bMid[j])) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const fromDelete = dp[nextRowOffset + j];
          const fromInsert = dp[rowOffset + j + 1];
          dp[rowOffset + j] = fromDelete >= fromInsert ? fromDelete : fromInsert;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < aMidLen && j < bMidLen) {
      if (equal(aMid[i], bMid[j])) {
        ops.push({ kind: "keep", item: aMid[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        ops.push({ kind: "delete", item: aMid[i] });
        i++;
      } else {
        ops.push({ kind: "insert", item: bMid[j] });
        j++;
      }
    }
    while (i < aMidLen) {
      ops.push({ kind: "delete", item: aMid[i] });
      i++;
    }
    while (j < bMidLen) {
      ops.push({ kind: "insert", item: bMid[j] });
      j++;
    }
  }

  for (let k = 0; k < suffix; k++) {
    ops.push({ kind: "keep", item: a[n - suffix + k] });
  }

  // Reorder each change run so that all deletes precede all inserts.
  // This preserves the projections onto a and b and the edit count.
  const normalized: InternalOp<T>[] = [];
  let pendingDeletes: InternalOp<T>[] = [];
  let pendingInserts: InternalOp<T>[] = [];
  for (const op of ops) {
    if (op.kind === "keep") {
      for (const pending of pendingDeletes) normalized.push(pending);
      for (const pending of pendingInserts) normalized.push(pending);
      pendingDeletes = [];
      pendingInserts = [];
      normalized.push(op);
    } else if (op.kind === "delete") {
      pendingDeletes.push(op);
    } else {
      pendingInserts.push(op);
    }
  }
  for (const pending of pendingDeletes) normalized.push(pending);
  for (const pending of pendingInserts) normalized.push(pending);
  return normalized;
}

export function diffLines(a: string[], b: string[]): Op[] {
  const core = diffCore(a, b, (x, y) => x === y);
  return core.map((op): Op => {
    if (op.kind === "keep") return { kind: "keep", line: op.item };
    if (op.kind === "delete") return { kind: "delete", line: op.item };
    return { kind: "insert", line: op.item };
  });
}

function parseText(text: string): ParsedLine[] {
  if (text === "") return [];
  const parts = text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  if (endsWithNewline) parts.pop();
  return parts.map((part, index) => ({
    text: part,
    hasNewline: endsWithNewline || index < parts.length - 1,
  }));
}

export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const rawContext = options?.context;
  const context = rawContext === undefined ? 3 : rawContext;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError("context must be an integer of 0 or more");
  }

  const aLines = parseText(a);
  const bLines = parseText(b);
  const core = diffCore(
    aLines,
    bLines,
    (x, y) => x.text === y.text && x.hasNewline === y.hasNewline,
  );

  const runs: ChangeRun[] = [];
  let index = 0;
  while (index < core.length) {
    if (core[index].kind === "keep") {
      index++;
    } else {
      const start = index;
      while (index < core.length && core[index].kind !== "keep") {
        index++;
      }
      runs.push({ start, end: index });
    }
  }
  if (runs.length === 0) return "";

  const groups: HunkRange[] = [];
  let first = runs[0];
  let last = runs[0];
  for (let i = 1; i < runs.length; i++) {
    const run = runs[i];
    const gap = run.start - last.end;
    if (gap <= 2 * context) {
      last = run;
    } else {
      groups.push({ first, last });
      first = run;
      last = run;
    }
  }
  groups.push({ first, last });

  const aPos: number[] = new Array<number>(core.length + 1);
  const bPos: number[] = new Array<number>(core.length + 1);
  aPos[0] = 0;
  bPos[0] = 0;
  for (let i = 0; i < core.length; i++) {
    aPos[i + 1] = aPos[i] + (core[i].kind === "insert" ? 0 : 1);
    bPos[i + 1] = bPos[i] + (core[i].kind === "delete" ? 0 : 1);
  }

  const parts: string[] = [];
  for (const group of groups) {
    const hunkStart = Math.max(0, group.first.start - context);
    const hunkEnd = Math.min(core.length, group.last.end + context);
    let aCount = 0;
    let bCount = 0;
    for (let i = hunkStart; i < hunkEnd; i++) {
      if (core[i].kind !== "insert") aCount++;
      if (core[i].kind !== "delete") bCount++;
    }
    const aBefore = aPos[hunkStart];
    const bBefore = bPos[hunkStart];
    const aStart = aCount === 0 ? aBefore : aBefore + 1;
    const bStart = bCount === 0 ? bBefore : bBefore + 1;
    parts.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`);
    for (let i = hunkStart; i < hunkEnd; i++) {
      const op = core[i];
      const prefix = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      parts.push(prefix + op.item.text + "\n");
      if (!op.item.hasNewline) {
        parts.push("\\ No newline at end of file\n");
      }
    }
  }
  return parts.join("");
}
