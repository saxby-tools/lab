/**
 * Line based diff for a code review tool.
 *
 * `diffLines` returns a shortest edit script turning one list of lines into
 * another. `unified` renders two texts as a unified (git style) patch.
 *
 * A line of a text keeps its terminating `"\n"` while it is being diffed, so
 * that plain string equality is the right equality both for `diffLines` and
 * for the hunk rules: `"a\nb"` and `"a\nb\n"` differ in their last line, and
 * `"\r"` stays an ordinary character.
 */

export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  /** Unchanged lines shown around each change. An integer >= 0, default 3. */
  context?: number;
}

const DEFAULT_CONTEXT = 3;
const NEWLINE = "\n";
const NO_NEWLINE_AT_EOF = "\\ No newline at end of file";

/**
 * Cuts `text` into lines after each `"\n"`.
 *
 * Every line keeps its terminating `"\n"`, except the last one when the text
 * does not end in `"\n"` — that missing terminator marks a line without a
 * final newline. `""` has no lines, `"\n"` has one empty line.
 */
function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a /* \n */) {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * A shortest edit script for `a` -> `b`, via a longest common subsequence.
 *
 * Time and space are O(n * m); callers trim the common prefix and suffix
 * first, which makes the usual case cheap. 500 x 500 lines is about 1 MB of
 * table and a few milliseconds.
 */
function lcsDiff(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const ops: Op[] = [];

  if (m === 0) {
    for (let i = 0; i < n; i++) ops.push({ kind: "delete", line: a[i] });
    return ops;
  }
  if (n === 0) {
    for (let j = 0; j < m; j++) ops.push({ kind: "insert", line: b[j] });
    return ops;
  }

  const width = m + 1;
  // table[i * width + j] = length of the LCS of a[i..] and b[j..]
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * width;
    const next = row + width;
    const line = a[i];
    for (let j = m - 1; j >= 0; j--) {
      table[row + j] = line === b[j]
        ? table[next + j + 1] + 1
        : Math.max(table[next + j], table[row + j + 1]);
    }
  }

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "keep", line: a[i] });
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ kind: "delete", line: a[i] });
      i++;
    } else {
      ops.push({ kind: "insert", line: b[j] });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: "delete", line: a[i] });
    i++;
  }
  while (j < m) {
    ops.push({ kind: "insert", line: b[j] });
    j++;
  }
  return ops;
}

/**
 * The operations that turn `a` into `b`, in order, with as few `delete` and
 * `insert` operations as possible. `keep` and `delete` lines read in order are
 * exactly `a`; `keep` and `insert` lines read in order are exactly `b`.
 *
 * Inside a change run every `delete` comes before every `insert`, so an
 * `insert` is never directly followed by a `delete`. Where several shortest
 * scripts exist, which one is chosen is not specified.
 */
export function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const ops: Op[] = [];

  // The common prefix and the common suffix are certainly kept lines. Taking
  // them out cannot lengthen the script (the LCS grows by exactly their
  // length) and it makes the common case cheap.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) suffix++;

  for (let i = 0; i < prefix; i++) ops.push({ kind: "keep", line: a[i] });

  const middle = lcsDiff(
    a.slice(prefix, n - suffix),
    b.slice(prefix, m - suffix),
  );

  let i = 0;
  while (i < middle.length) {
    if (middle[i].kind === "keep") {
      ops.push(middle[i]);
      i++;
      continue;
    }
    const start = i;
    while (i < middle.length && middle[i].kind !== "keep") i++;
    // The run deletes a contiguous block of `a` and inserts a contiguous block
    // of `b`; writing the deletes first leaves both projections untouched.
    for (let j = start; j < i; j++) {
      if (middle[j].kind === "delete") ops.push(middle[j]);
    }
    for (let j = start; j < i; j++) {
      if (middle[j].kind === "insert") ops.push(middle[j]);
    }
  }

  for (let j = n - suffix; j < n; j++) ops.push({ kind: "keep", line: a[j] });

  return ops;
}

/**
 * The difference between two texts in unified format, one line per operation,
 * every line ending in `"\n"`. The result is `""` when the texts diff to no
 * change at all.
 *
 * @throws RangeError if `options.context` is given and is not an integer >= 0.
 */
export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const requested = options?.context;
  const context = requested === undefined ? DEFAULT_CONTEXT : requested;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError(
      `unified: context must be an integer >= 0, got ${String(context)}`,
    );
  }

  const ops = diffLines(splitLines(a), splitLines(b));
  const count = ops.length;

  let edits = 0;
  for (let i = 0; i < count; i++) if (ops[i].kind !== "keep") edits++;
  if (edits === 0) return "";

  // aBefore[i] / bBefore[i]: lines of `a` / of `b` used by the first i ops.
  const aBefore = new Int32Array(count + 1);
  const bBefore = new Int32Array(count + 1);
  for (let i = 0; i < count; i++) {
    const kind = ops[i].kind;
    aBefore[i + 1] = aBefore[i] + (kind === "insert" ? 0 : 1);
    bBefore[i + 1] = bBefore[i] + (kind === "delete" ? 0 : 1);
  }

  const mergeGap = 2 * context;
  const out: string[] = [];
  let i = 0;

  while (i < count) {
    if (ops[i].kind === "keep") {
      i++;
      continue;
    }

    // [runStart, runEnd) is the change run this hunk starts with.
    const runStart = i;
    let runEnd = i;
    while (runEnd < count && ops[runEnd].kind !== "keep") runEnd++;

    // Pull in the runs that are close enough to share this hunk.
    i = runEnd;
    for (;;) {
      let j = i;
      let keeps = 0;
      while (j < count && ops[j].kind === "keep") {
        j++;
        keeps++;
      }
      if (j >= count || keeps > mergeGap) break;
      while (j < count && ops[j].kind !== "keep") j++;
      i = j;
    }

    // Up to `context` unchanged lines before and after the runs.
    let from = runStart;
    let shown = 0;
    while (from > 0 && shown < context && ops[from - 1].kind === "keep") {
      from--;
      shown++;
    }
    let to = i;
    shown = 0;
    while (to < count && shown < context && ops[to].kind === "keep") {
      to++;
      shown++;
    }

    const aCount = aBefore[to] - aBefore[from];
    const bCount = bBefore[to] - bBefore[from];
    const aStart = aCount > 0 ? aBefore[from] + 1 : aBefore[from];
    const bStart = bCount > 0 ? bBefore[from] + 1 : bBefore[from];
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);

    for (let k = from; k < to; k++) {
      const op = ops[k];
      const ends = op.line.endsWith(NEWLINE);
      const marker = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      out.push(marker + (ends ? op.line.slice(0, -1) : op.line));
      if (!ends) out.push(NO_NEWLINE_AT_EOF);
    }
  }

  return out.length === 0 ? "" : out.join(NEWLINE) + NEWLINE;
}
