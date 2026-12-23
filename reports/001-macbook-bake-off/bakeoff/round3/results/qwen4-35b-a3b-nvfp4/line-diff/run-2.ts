/**
 * Line diff for a code review tool.
 *
 * - `diffLines` returns a shortest edit script between two lists of lines.
 * - `unified` renders the difference of two texts in unified diff format.
 */

export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  /** Unchanged lines shown around each change. Defaults to 3. */
  context?: number;
}

type Kind = "keep" | "delete" | "insert";

/**
 * One operation of an edit script, referring to the source lines by index.
 * `ai` is -1 for inserts (they consume nothing of `a`), `bi` is -1 for
 * deletes.
 */
interface Step {
  kind: Kind;
  ai: number;
  bi: number;
}

interface TextLine {
  text: string;
  /** True when the line is terminated by "\n". */
  nl: boolean;
}

const NO_INDEX = -1;
const DEFAULT_CONTEXT = 3;
const NO_NEWLINE_NOTE = "\\ No newline at end of file";

/**
 * Shortest list of operations turning `a` into `b`.
 *
 * The inputs are not modified. Where a run of changes has no unchanged line
 * among its operations, every delete is emitted before every insert.
 */
export function diffLines(a: string[], b: string[]): Op[] {
  const steps = diffIndices(a, b, sameString);
  const ops: Op[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.kind === "insert") {
      ops.push({ kind: "insert", line: b[step.bi] });
    } else if (step.kind === "delete") {
      ops.push({ kind: "delete", line: a[step.ai] });
    } else {
      ops.push({ kind: "keep", line: a[step.ai] });
    }
  }
  return ops;
}

/**
 * Unified diff of two texts. Returns "" when the texts have the same lines.
 *
 * @throws {RangeError} when `options.context` is not an integer of 0 or more.
 */
export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const context = options?.context === undefined ? DEFAULT_CONTEXT : options.context;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError(
      `context must be an integer of 0 or more, got ${String(context)}`,
    );
  }

  const linesA = splitLines(a);
  const linesB = splitLines(b);
  const steps = diffIndices(linesA, linesB, sameTextLine);

  let changed = false;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].kind !== "keep") {
      changed = true;
      break;
    }
  }
  if (!changed) return "";

  // Number of lines of each text consumed by the steps before step i.
  const aBefore = new Int32Array(steps.length + 1);
  const bBefore = new Int32Array(steps.length + 1);
  for (let i = 0; i < steps.length; i++) {
    const kind = steps[i].kind;
    aBefore[i + 1] = aBefore[i] + (kind === "insert" ? 0 : 1);
    bBefore[i + 1] = bBefore[i] + (kind === "keep" || kind === "insert" ? 1 : 0);
  }

  const out: string[] = [];
  for (const run of changeRuns(steps)) {
    // One or more change runs plus `context` unchanged lines on each side.
    const firstRun = run[0];
    const lastRun = run[1];
    const start = Math.max(0, firstRun - context);
    const end = Math.min(steps.length, lastRun + 1 + context);

    let aCount = 0;
    let bCount = 0;
    for (let i = start; i < end; i++) {
      const kind = steps[i].kind;
      if (kind !== "insert") aCount++;
      if (kind !== "delete") bCount++;
    }
    // With no line of that text in the hunk, the start is the number of that
    // text's lines before the hunk.
    const aStart = aCount > 0 ? aBefore[start] + 1 : aBefore[start];
    const bStart = bCount > 0 ? bBefore[start] + 1 : bBefore[start];

    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (let i = start; i < end; i++) {
      const step = steps[i];
      const line = step.kind === "insert" ? linesB[step.bi] : linesA[step.ai];
      const mark = step.kind === "keep" ? " " : step.kind === "delete" ? "-" : "+";
      out.push(mark + line.text);
      if (!line.nl) out.push(NO_NEWLINE_NOTE);
    }
  }

  return out.length === 0 ? "" : out.join("\n") + "\n";
}

/* ------------------------------------------------------------------ *
 * Edit script
 * ------------------------------------------------------------------ */

function sameString(x: string, y: string): boolean {
  return x === y;
}

function sameTextLine(x: TextLine, y: TextLine): boolean {
  return x.text === y.text && x.nl === y.nl;
}

/**
 * Shortest edit script between two sequences, compared with `eq`.
 *
 * The maximal common prefix and suffix are kept as they are, then a dynamic
 * program finds a longest common subsequence of what is left. Finally the
 * runs of changes are reordered so that no insert precedes a delete.
 */
function diffIndices<T>(
  a: readonly T[],
  b: readonly T[],
  eq: (x: T, y: T) => boolean,
): Step[] {
  const steps: Step[] = [];
  const n = a.length;
  const m = b.length;

  let pre = 0;
  while (pre < n && pre < m && eq(a[pre], b[pre])) {
    steps.push({ kind: "keep", ai: pre, bi: pre });
    pre++;
  }

  let suffixA = n;
  let suffixB = m;
  while (suffixA > pre && suffixB > pre && eq(a[suffixA - 1], b[suffixB - 1])) {
    suffixA--;
    suffixB--;
  }

  appendChanged(steps, a, b, eq, pre, suffixA, suffixB);

  // Both suffixes have the same length, so they stay aligned index by index.
  for (let i = 0; i < n - suffixA; i++) {
    steps.push({ kind: "keep", ai: suffixA + i, bi: suffixB + i });
  }

  return withDeletesFirst(steps);
}

/** Emits the edit script of a[pre..suffixA) and b[pre..suffixB). */
function appendChanged<T>(
  out: Step[],
  a: readonly T[],
  b: readonly T[],
  eq: (x: T, y: T) => boolean,
  pre: number,
  suffixA: number,
  suffixB: number,
): void {
  const na = suffixA - pre;
  const nb = suffixB - pre;

  if (nb === 0) {
    for (let i = 0; i < na; i++) {
      out.push({ kind: "delete", ai: pre + i, bi: NO_INDEX });
    }
    return;
  }
  if (na === 0) {
    for (let j = 0; j < nb; j++) {
      out.push({ kind: "insert", ai: NO_INDEX, bi: pre + j });
    }
    return;
  }

  // lcs[i * width + j] is the length of the longest common subsequence of
  // a[pre + i..suffixA) and b[pre + j..suffixB).
  const width = nb + 1;
  const lcs = new Int32Array((na + 1) * width);
  for (let i = na - 1; i >= 0; i--) {
    const row = i * width;
    const below = row + width;
    const ai = a[pre + i];
    for (let j = nb - 1; j >= 0; j--) {
      lcs[row + j] = eq(ai, b[pre + j])
        ? lcs[below + j + 1] + 1
        : Math.max(lcs[below + j], lcs[row + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < na && j < nb) {
    if (eq(a[pre + i], b[pre + j])) {
      // Equal heads are always part of some longest common subsequence.
      out.push({ kind: "keep", ai: pre + i, bi: pre + j });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      out.push({ kind: "delete", ai: pre + i, bi: NO_INDEX });
      i++;
    } else {
      out.push({ kind: "insert", ai: NO_INDEX, bi: pre + j });
      j++;
    }
  }
  while (i < na) {
    out.push({ kind: "delete", ai: pre + i, bi: NO_INDEX });
    i++;
  }
  while (j < nb) {
    out.push({ kind: "insert", ai: NO_INDEX, bi: pre + j });
    j++;
  }
}

/**
 * Reorders every run of changes so that its deletes come before its inserts.
 * The script stays an equally short one: the reads of `a` and of `b` are
 * untouched, only their grouping into one line changes.
 */
function withDeletesFirst(steps: Step[]): Step[] {
  const out: Step[] = [];
  let i = 0;
  while (i < steps.length) {
    if (steps[i].kind === "keep") {
      out.push(steps[i]);
      i++;
      continue;
    }
    let end = i;
    while (end < steps.length && steps[end].kind !== "keep") end++;
    for (let k = i; k < end; k++) {
      if (steps[k].kind === "delete") out.push(steps[k]);
    }
    for (let k = i; k < end; k++) {
      if (steps[k].kind === "insert") out.push(steps[k]);
    }
    i = end;
  }
  return out;
}

/**
 * Inclusive [first, last] indices of the maximal runs of changed steps,
 * grouped into hunks: runs separated by `2 * context + 1` or more unchanged
 * lines start a new hunk.
 */
function changeRuns(steps: Step[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].kind === "keep") continue;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[1] === i - 1) {
      last[1] = i;
    } else {
      runs.push([i, i]);
    }
  }
  return runs;
}

/* ------------------------------------------------------------------ *
 * Texts and lines
 * ------------------------------------------------------------------ */

/**
 * Cuts a text into lines after each "\n". A text that does not end in "\n"
 * has a last line without a final newline; "" has no lines at all.
 */
function splitLines(text: string): TextLine[] {
  if (text.length === 0) return [];
  const parts = text.split("\n");
  const last = parts.length - 1;
  const lines: TextLine[] = [];
  for (let i = 0; i < last; i++) {
    lines.push({ text: parts[i], nl: true });
  }
  if (parts[last] !== "") {
    lines.push({ text: parts[last], nl: false });
  }
  return lines;
}
