/**
 * Line diff for a code review tool.
 *
 * `diffLines` returns a shortest list of edits that turns one list of lines
 * into another. `unified` renders the difference between two texts in unified
 * format, the format written by `diff -u` and read by `patch`.
 */

/** One step of an edit script. */
export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

/** Options for {@linkcode unified}. */
export interface UnifiedOptions {
  /**
   * How many unchanged lines to show around each change. Must be an integer of
   * 0 or more. Defaults to 3.
   */
  context?: number;
}

/** Context used when `options.context` is not given. */
const DEFAULT_CONTEXT = 3;

/** Note written after a line that has no final newline. */
const NO_NEWLINE = "\\ No newline at end of file";

/** A step of an edit script over items of any kind. */
interface Step<T> {
  kind: "keep" | "delete" | "insert";
  item: T;
}

/** A line of a text, together with whether it ended in "\n". */
interface TextLine {
  text: string;
  finalNewline: boolean;
}

/** Test that decides whether two items are the same. */
type Equals<T> = (x: T, y: T) => boolean;

const equalString: Equals<string> = (x, y) => x === y;

const equalLine: Equals<TextLine> = (x, y) =>
  x.text === y.text && x.finalNewline === y.finalNewline;

/** Returns a shortest edit script turning `a` into `b`. */
export function diffLines(a: string[], b: string[]): Op[] {
  const steps = diff(a, b, equalString);
  const ops: Op[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.kind === "keep") {
      ops.push({ kind: "keep", line: step.item });
    } else if (step.kind === "delete") {
      ops.push({ kind: "delete", line: step.item });
    } else {
      ops.push({ kind: "insert", line: step.item });
    }
  }
  return ops;
}

/** Returns the unified diff of the texts `a` and `b`, or "" if they match. */
export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const context = options?.context ?? DEFAULT_CONTEXT;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError(
      `context must be an integer of 0 or more, got ${String(context)}`,
    );
  }
  return hunks(diff(splitLines(a), splitLines(b), equalLine), context);
}

/**
 * Shortest edit script for `a` and `b`, with every change run written as its
 * deletes followed by its inserts. The shared prefix and suffix are taken out
 * first, which makes the usual case cheap.
 */
function diff<T>(a: readonly T[], b: readonly T[], eq: Equals<T>): Step<T>[] {
  const steps: Step<T>[] = [];
  const n = a.length;
  const m = b.length;

  // Lines both texts start with.
  let head = 0;
  const shared = Math.min(n, m);
  while (head < shared && eq(a[head], b[head])) head++;
  for (let i = 0; i < head; i++) steps.push({ kind: "keep", item: a[i] });

  // Lines both texts end with, never overlapping the lines above.
  let tail = 0;
  const tailMax = Math.min(n - head, m - head);
  while (tail < tailMax && eq(a[n - 1 - tail], b[m - 1 - tail])) tail++;
  const aMidEnd = n - tail;
  const bMidEnd = m - tail;

  // Everything that differs sits between those two.
  editRange(a, b, head, aMidEnd, head, bMidEnd, eq, steps);

  for (let i = aMidEnd; i < n; i++) steps.push({ kind: "keep", item: a[i] });

  return grouped(steps);
}

/**
 * Appends the edit script for `a[aLo..aHi)` and `b[bLo..bHi)` to `steps`.
 *
 * This is the Hirschberg divide and conquer refinement of the longest
 * common subsequence dynamic program: it keeps only two rows of the table at
 * a time, so it uses linear space, and it still spends O(aHi-aLo times
 * bHi-bLo) time in total.
 */
function editRange<T>(
  a: readonly T[],
  b: readonly T[],
  aLo: number,
  aHi: number,
  bLo: number,
  bHi: number,
  eq: Equals<T>,
  steps: Step<T>[],
): void {
  const n = aHi - aLo;
  const m = bHi - bLo;
  if (n === 0) {
    for (let j = bLo; j < bHi; j++) steps.push({ kind: "insert", item: b[j] });
    return;
  }
  if (m === 0) {
    for (let i = aLo; i < aHi; i++) steps.push({ kind: "delete", item: a[i] });
    return;
  }
  if (n === 1) {
    // A single line: either keep the first copy of it, or drop it entirely.
    let j = bLo;
    while (j < bHi && !eq(a[aLo], b[j])) j++;
    if (j === bHi) {
      steps.push({ kind: "delete", item: a[aLo] });
      for (let k = bLo; k < bHi; k++) {
        steps.push({ kind: "insert", item: b[k] });
      }
    } else {
      for (let k = bLo; k < j; k++) {
        steps.push({ kind: "insert", item: b[k] });
      }
      steps.push({ kind: "keep", item: a[aLo] });
      for (let k = j + 1; k < bHi; k++) {
        steps.push({ kind: "insert", item: b[k] });
      }
    }
    return;
  }

  // Split a in half and find where the longest common subsequence crosses the
  // split, so that the two halves can be edited independently.
  const mid = aLo + (n >> 1);
  const top = row(a, aLo, mid, b, bLo, bHi, false, false, eq);
  const bottom = row(a, mid, aHi, b, bLo, bHi, true, true, eq);
  let best = -1;
  let bestJ = 0;
  for (let j = 0; j <= m; j++) {
    const total = top[j] + bottom[m - j];
    if (total > best) {
      best = total;
      bestJ = j;
    }
  }
  editRange(a, b, aLo, mid, bLo, bLo + bestJ, eq, steps);
  editRange(a, b, mid, aHi, bLo + bestJ, bHi, eq, steps);
}

/**
 * Last row of the table of longest common subsequence lengths for the a range
 * against the b range, counted from the front, or from the back when `revA`
 * and `revB` are set.
 *
 * Forward: `result[j]` is the length of the longest common subsequence of the
 * whole a range and of `b[bLo..bLo+j)`.
 * Reversed: `result[j]` is the length of the longest common subsequence of the
 * last j lines of the a range and of the last j lines of the b range.
 */
function row<T>(
  a: readonly T[],
  aLo: number,
  aHi: number,
  b: readonly T[],
  bLo: number,
  bHi: number,
  revA: boolean,
  revB: boolean,
  eq: Equals<T>,
): Int32Array {
  const m = bHi - bLo;
  let prev = new Int32Array(m + 1);
  let cur = new Int32Array(m + 1);
  for (let i = 1; i <= aHi - aLo; i++) {
    const x = a[revA ? aHi - i : aLo + i - 1];
    for (let j = 1; j <= m; j++) {
      const y = b[revB ? bHi - j : bLo + j - 1];
      if (eq(x, y)) {
        cur[j] = prev[j - 1] + 1;
      } else {
        const up = prev[j];
        const left = cur[j - 1];
        cur[j] = up > left ? up : left;
      }
    }
    const swap = prev;
    prev = cur;
    cur = swap;
  }
  return prev;
}

/**
 * Same steps, but every stretch of changes is written as its deletes followed
 * by its inserts. Both sides keep their own order, so the result still turns
 * `a` into `b` with the same number of edits.
 */
function grouped<T>(steps: Step<T>[]): Step<T>[] {
  const out: Step<T>[] = [];
  let deletes: Step<T>[] = [];
  let inserts: Step<T>[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.kind === "keep") {
      for (let k = 0; k < deletes.length; k++) out.push(deletes[k]);
      for (let k = 0; k < inserts.length; k++) out.push(inserts[k]);
      if (deletes.length !== 0 || inserts.length !== 0) {
        deletes = [];
        inserts = [];
      }
      out.push(step);
    } else if (step.kind === "delete") {
      deletes.push(step);
    } else {
      inserts.push(step);
    }
  }
  for (let k = 0; k < deletes.length; k++) out.push(deletes[k]);
  for (let k = 0; k < inserts.length; k++) out.push(inserts[k]);
  return out;
}

/** Cuts a text after each "\n"; "" has no lines at all. */
function splitLines(text: string): TextLine[] {
  if (text.length === 0) return [];
  const parts = text.split("\n");
  let last = parts.length - 1;
  const ends = parts[last] === "";
  if (ends) last--; // The trailing "" is not a line.
  const lines: TextLine[] = new Array(last + 1);
  for (let i = 0; i <= last; i++) {
    lines[i] = { text: parts[i], finalNewline: i < last || ends };
  }
  return lines;
}

/** Writes the hunks of a diff, one right after the other. */
function hunks(steps: readonly Step<TextLine>[], context: number): string {
  // Change runs: maximal stretches of steps with no keep among them.
  const from: number[] = [];
  const to: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].kind === "keep") continue;
    let end = i;
    while (end < steps.length && steps[end].kind !== "keep") end++;
    from.push(i);
    to.push(end);
    i = end;
  }
  if (from.length === 0) return "";

  // Lines of a and of b that come before each step.
  const aBefore = new Int32Array(steps.length + 1);
  const bBefore = new Int32Array(steps.length + 1);
  for (let i = 0; i < steps.length; i++) {
    aBefore[i + 1] = aBefore[i] + (steps[i].kind === "insert" ? 0 : 1);
    bBefore[i + 1] = bBefore[i] + (steps[i].kind === "delete" ? 0 : 1);
  }

  const parts: string[] = [];
  const merge = 2 * context;
  let first = 0;
  while (first < from.length) {
    // Runs closer than that share a hunk.
    let last = first;
    while (last + 1 < from.length && from[last + 1] - to[last] - 1 <= merge) {
      last++;
    }
    const start = Math.max(0, from[first] - context);
    const end = Math.min(steps.length, to[last] + context);

    let aCount = 0;
    let bCount = 0;
    for (let i = start; i < end; i++) {
      if (steps[i].kind !== "insert") aCount++;
      if (steps[i].kind !== "delete") bCount++;
    }
    let aStart = aBefore[start];
    if (aCount !== 0) {
      let i = start;
      while (steps[i].kind === "insert") i++;
      aStart = aBefore[i] + 1;
    }
    let bStart = bBefore[start];
    if (bCount !== 0) {
      let i = start;
      while (steps[i].kind === "delete") i++;
      bStart = bBefore[i] + 1;
    }

    parts.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`);
    for (let i = start; i < end; i++) {
      const step = steps[i];
      const mark =
        step.kind === "keep" ? " " : step.kind === "delete" ? "-" : "+";
      parts.push(mark, step.item.text, "\n");
      if (!step.item.finalNewline) parts.push(NO_NEWLINE, "\n");
    }

    first = last + 1;
  }
  return parts.join("");
}
