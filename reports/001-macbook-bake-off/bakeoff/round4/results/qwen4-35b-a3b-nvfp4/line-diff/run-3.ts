/**
 * A line-based diff for a code review tool.
 *
 * `diffLines` finds a shortest edit script between two lists of lines and
 * `unified` prints the difference between two texts in unified format.
 *
 * Both are built on a longest-common-subsequence table computed for the
 * middles of the inputs, after their identical heads and tails have been
 * trimmed away. The table has `(an + 1) * (bn + 1)` `Int32Array` cells, so a
 * few hundred lines on a side costs well under a millisecond.
 */

/** One operation of a diff. */
export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  /**
   * Unchanged lines to show around each change. An integer of 0 or more;
   * defaults to 3.
   */
  context?: number;
}

/** Unchanged lines shown around a change when `context` is not given. */
const DEFAULT_CONTEXT = 3;

/** Printed after a line that is not terminated by a newline. */
const NO_NEWLINE = "\\ No newline at end of file";

/** A line of a text, and whether a newline terminates it. */
interface Line {
  text: string;
  terminated: boolean;
}

/** A single edit of an edit script. */
interface Edit {
  kind: Op["kind"];
  /** Index in `a` for "keep"/"delete", index in `b` for "keep"/"insert". */
  at: number;
}

/** An edit with the text and the positions needed to print it. */
interface Step {
  kind: Op["kind"];
  text: string;
  terminated: boolean;
  /** Number of lines of `a` before this edit. */
  aBefore: number;
  /** Number of lines of `b` before this edit. */
  bBefore: number;
}

/** The shortest list of edits that turns `a` into `b`. */
export function diffLines(a: string[], b: string[]): Op[] {
  const edits = editScript(a, b);
  const ops = new Array<Op>(edits.length);
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (edit.kind === "insert") {
      ops[i] = { kind: "insert", line: b[edit.at] };
    } else if (edit.kind === "delete") {
      ops[i] = { kind: "delete", line: a[edit.at] };
    } else {
      ops[i] = { kind: "keep", line: a[edit.at] };
    }
  }
  return ops;
}

/** The difference between two texts, in unified format. */
export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const context = resolveContext(options);
  const aLines = splitLines(a);
  const bLines = splitLines(b);
  const steps = toSteps(aLines, bLines, editScript(keys(aLines), keys(bLines)));

  let result = "";
  let start = 0;
  while (start < steps.length) {
    if (steps[start].kind === "keep") {
      start++;
      continue;
    }
    // A change run starts at `start`. Runs with at most 2 * context unchanged
    // lines between them share a hunk.
    let last = runEnd(steps, start);
    for (;;) {
      let next = last;
      while (next < steps.length && steps[next].kind === "keep") next++;
      if (next === steps.length || next - last > 2 * context) break;
      last = runEnd(steps, next);
    }
    // The hunk stops short of the next change run: that run is more than
    // 2 * context lines away, so `context` lines cannot reach it.
    const from = start > context ? start - context : 0;
    const to = last + context < steps.length ? last + context : steps.length;
    result += hunk(steps, from, to);
    start = to;
  }
  return result;
}

/** The context to use, or a `RangeError` when it is not usable. */
function resolveContext(options?: UnifiedOptions): number {
  const context = options?.context;
  if (context === undefined) return DEFAULT_CONTEXT;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError(
      `context must be an integer of 0 or more, got ${String(context)}`,
    );
  }
  return context;
}

/**
 * A text cut after each newline. `""` has no lines, `"\n"` has one empty line
 * and the last line of a text that does not end in `"\n"` is not terminated.
 */
function splitLines(text: string): Line[] {
  if (text.length === 0) return [];
  const parts = text.split("\n");
  const terminated = text.charCodeAt(text.length - 1) === 0x0a;
  const count = terminated ? parts.length - 1 : parts.length;
  const lines = new Array<Line>(count);
  for (let i = 0; i < count; i++) {
    lines[i] = { text: parts[i], terminated: terminated || i < count - 1 };
  }
  return lines;
}

/**
 * One string per line, holding everything that makes two lines equal: their
 * text and whether a newline terminates it. The flag goes in front so that the
 * line to key mapping stays one to one for any line text.
 */
function keys(lines: Line[]): string[] {
  const out = new Array<string>(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out[i] = `${line.terminated ? "1" : "0"}\u0000${line.text}`;
  }
  return out;
}

/**
 * A shortest edit script. Each run of changes is emitted with all of its
 * deletions before all of its insertions.
 */
function editScript(a: string[], b: string[]): Edit[] {
  const n = a.length;
  const m = b.length;
  const edits: Edit[] = [];

  // Equal head and tail lines are kept; only the middles are diffed. The tail
  // never reaches into the head.
  const shared = Math.min(n, m);
  let head = 0;
  while (head < shared && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < shared - head && a[n - 1 - tail] === b[m - 1 - tail]) tail++;

  for (let i = 0; i < head; i++) edits.push({ kind: "keep", at: i });

  const an = n - head - tail;
  const bn = m - head - tail;
  if (an > 0 && bn > 0) {
    const middle = middle(a, b, head, an, bn);
    for (const edit of middle) edits.push(edit);
  } else {
    for (let i = 0; i < an; i++) edits.push({ kind: "delete", at: head + i });
    for (let j = 0; j < bn; j++) edits.push({ kind: "insert", at: head + j });
  }

  for (let k = 0; k < tail; k++) edits.push({ kind: "keep", at: n - tail + k });
  return edits;
}

/**
 * The edits of `a[offset..offset + an)` against `b[offset..offset + bn)`,
 * whose first and last lines differ.
 */
function middle(
  a: string[],
  b: string[],
  offset: number,
  an: number,
  bn: number,
): Edit[] {
  const width = bn + 1;
  // longest[i * width + j] is the length of the longest common subsequence of
  // a[offset + i..] and b[offset + j..].
  const longest = new Int32Array((an + 1) * width);
  for (let i = an - 1; i >= 0; i--) {
    const left = a[offset + i];
    const row = i * width;
    const below = row + width;
    for (let j = bn - 1; j >= 0; j--) {
      longest[row + j] = left === b[offset + j]
        ? longest[below + j + 1] + 1
        : Math.max(longest[below + j], longest[row + j + 1]);
    }
  }

  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  let aAt = 0; // first line of a in the middle not yet accounted for
  let bAt = 0;
  while (i < an && j < bn) {
    if (a[offset + i] === b[offset + j]) {
      // Everything before a match is one run of changes, deletions first.
      for (; aAt < i; aAt++) edits.push({ kind: "delete", at: offset + aAt });
      for (; bAt < j; bAt++) edits.push({ kind: "insert", at: offset + bAt });
      edits.push({ kind: "keep", at: offset + i });
      aAt = i + 1;
      bAt = j + 1;
      i++;
      j++;
    } else if (longest[(i + 1) * width + j] >= longest[i * width + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  for (; aAt < an; aAt++) edits.push({ kind: "delete", at: offset + aAt });
  for (; bAt < bn; bAt++) edits.push({ kind: "insert", at: offset + bAt });
  return edits;
}

/** The edits as steps that know their text and their positions. */
function toSteps(aLines: Line[], bLines: Line[], edits: Edit[]): Step[] {
  const steps: Step[] = [];
  let a = 0;
  let b = 0;
  for (const edit of edits) {
    if (edit.kind === "insert") {
      const line = bLines[edit.at];
      steps.push({
        kind: "insert",
        text: line.text,
        terminated: line.terminated,
        aBefore: a,
        bBefore: b,
      });
      b++;
    } else {
      const line = aLines[edit.at];
      steps.push({
        kind: edit.kind,
        text: line.text,
        terminated: line.terminated,
        aBefore: a,
        bBefore: b,
      });
      a++;
      if (edit.kind === "keep") b++;
    }
  }
  return steps;
}

/** The index just past the run of changes that starts at `from`. */
function runEnd(steps: Step[], from: number): number {
  let end = from;
  while (end < steps.length && steps[end].kind !== "keep") end++;
  return end;
}

/** One hunk: its header, then one line per step of `steps[from..to)`. */
function hunk(steps: Step[], from: number, to: number): string {
  let aCount = 0;
  let bCount = 0;
  let body = "";
  for (let i = from; i < to; i++) {
    const step = steps[i];
    switch (step.kind) {
      case "keep":
        aCount++;
        bCount++;
        body += ` ${step.text}\n`;
        break;
      case "delete":
        aCount++;
        body += `-${step.text}\n`;
        break;
      default:
        bCount++;
        body += `+${step.text}\n`;
        break;
    }
    if (!step.terminated) body += `${NO_NEWLINE}\n`;
  }
  const first = steps[from];
  const aStart = aCount > 0 ? first.aBefore + 1 : first.aBefore;
  const bStart = bCount > 0 ? first.bBefore + 1 : first.bBefore;
  return `@@ -${aStart},${aCount} +${bStart},${bCount} @@\n${body}`;
}
