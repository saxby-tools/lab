export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

/**
 * Computes the shortest edit distance using Dynamic Programming (LCS).
 * Time Complexity: O(N * M), Space Complexity: O(N * M)
 */
export function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));

  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      if (i === 0 || j === 0) {
        dp[i * (m + 1) + j] = 0;
      } else if (a[i - 1] === b[j - 1]) {
        dp[i * (m + 1) + j] = dp[(i - 1) * (m + 1) + (j - 1)] + 1;
      } else {
        dp[i * (m + 1) + j] = Math.max(
          dp[(i - 1) * (m + 1) + j],
          dp[i * (m + 1) + (j - 1)],
        );
      }
    }
  }

  const path: Op[] = [];
  let i = n;
  let j = m;

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      path.push({ kind: "keep", line: a[i - 1] });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i * (m + 1) + (j - 1)] >= dp[(i - 1) * (m + 1) + j])) {
      path.push({ kind: "insert", line: b[j - 1] });
      j--;
    } else {
      path.push({ kind: "delete", line: a[i - 1] });
      i--;
    }
  }

  path.reverse();

  // Post-process to ensure deletions come before insertions in each change run.
  const result: Op[] = [];
  for (let k = 0; k < path.length; k++) {
    if (path[k].kind === "keep") {
      result.push(path[k]);
    } else {
      const block: Op[] = [];
      while (k < path.length && path[k].kind !== "keep") {
        block.push(path[k]);
        k++;
      }
      k--; // Adjust for outer loop increment
      const deletes = block.filter((op) => op.kind === "delete");
      const inserts = block.filter((op) => op.kind === "insert");
      result.push(...deletes, ...inserts);
    }
  }

  return result;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    const index = text.indexOf("\n", start);
    if (index === -1) {
      lines.push(text.substring(start));
      break;
    }
    lines.push(text.substring(start, index + 1));
    start = index + 1;
  }
  return lines;
}

export function unified(a: string, b: string, options?: UnifiedOptions): string {
  const context = options?.context ?? 3;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError("context must be a non-negative integer");
  }

  const aLines = splitLines(a);
  const bLines = splitLines(b);
  const ops = diffLines(aLines, bLines);

  // Identify change runs (contiguous blocks of deletes/inserts)
  const changeRuns: { start: number; end: number }[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== "keep") {
      const start = i;
      while (i < ops.length && ops[i].kind !== "keep") {
        i++;
      }
      changeRuns.push({ start, end: i - 1 });
    }
  }

  if (changeRuns.length === 0) {
    return "";
  }

  // Group change runs into hunks based on context distance
  const hunks: { start: number; end: number }[] = [];
  let currentHunkStart = changeRuns[0].start;
  let currentHunkEnd = changeRuns[0].end;

  for (let i = 1; i < changeRuns.length; i++) {
    const run = changeRuns[i];
    const gap = run.start - currentHunkEnd - 1;
    if (gap <= 2 * context) {
      currentHunkEnd = run.end;
    } else {
      hunks.push({ start: currentHunkStart, end: currentHunkEnd });
      currentHunkStart = run.start;
      currentHunkEnd = run.end;
    }
  }
  hunks.push({ start: currentHunkStart, end: currentHunkEnd });

  // Expand hunks to include context and format output
  let output = "";
  for (const hunk of hunks) {
    // Expand
    let start = hunk.start;
    let end = hunk.end;
    let pre = 0;
    while (start > 0 && pre < context) {
      start--;
      pre++;
    }
    let post = 0;
    while (end < ops.length - 1 && post < context) {
      end++;
      post++;
    }

    // Calculate header counts
    let aBefore = 0;
    let aCount = 0;
    let bBefore = 0;
    let bCount = 0;

    for (let i = 0; i < start; i++) {
      if (ops[i].kind !== "insert") aBefore++;
      if (ops[i].kind !== "delete") bBefore++;
    }
    for (let i = start; i <= end; i++) {
      if (ops[i].kind !== "insert") aCount++;
      if (ops[i].kind !== "delete") bCount++;
    }

    const aStartPrint = aCount === 0 ? aBefore : aBefore + 1;
    const bStartPrint = bCount === 0 ? bBefore : bBefore + 1;

    output += `@@ -${aStartPrint},${aCount} +${bStartPrint},${bCount} @@\n`;

    for (let i = start; i <= end; i++) {
      const op = ops[i];
      const prefix = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      output += `${prefix}${op.line}${op.line.endsWith("\n") ? "" : "\n"}`;
      if (!op.line.endsWith("\n")) {
        output += `\ No newline at end of file\n`;
      } else {
        // ensure every line in output ends with \n, but the splitLines 
        // already kept \n in the string. We just need to ensure the prefix 
        // line actually had a newline.
        // The prompt says "Every line of the result... ends with \n".
        // Since the Op.line already ends with \n (except for the last line of file),
        // the result of `${prefix}${op.line}` already ends with \n.
        // If op.line was "foo\n", output is " foo\n". Correct.
      }
    }
  }

  return output;
}

