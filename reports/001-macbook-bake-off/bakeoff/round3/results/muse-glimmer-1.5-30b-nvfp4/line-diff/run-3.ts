export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

interface SplitLine {
  text: string;
  hasNewline: boolean;
}

interface EnrichedOp {
  kind: Op["kind"];
  text: string;
  hasNewline: boolean;
}

function computeDiff(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;

  const dp: number[][] = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    dp[i] = new Array(m + 1);
    dp[i][0] = i;
  }
  for (let j = 0; j <= m; j++) {
    dp[0][j] = j;
  }

  for (let i = 1; i <= n; i++) {
    const row = dp[i];
    const prevRow = dp[i - 1];
    const aLine = a[i - 1];
    for (let j = 1; j <= m; j++) {
      if (aLine === b[j - 1]) {
        row[j] = prevRow[j - 1];
      } else {
        const del = prevRow[j];
        const ins = row[j - 1];
        row[j] = 1 + (del < ins ? del : ins);
      }
    }
  }

  const reversed: Op[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (
      i > 0 && j > 0 && a[i - 1] === b[j - 1] &&
      dp[i][j] === dp[i - 1][j - 1]
    ) {
      reversed.push({ kind: "keep", line: a[i - 1] });
      i--;
      j--;
    } else if (i > 0 && (j === 0 || dp[i - 1][j] <= dp[i][j - 1])) {
      reversed.push({ kind: "delete", line: a[i - 1] });
      i--;
    } else if (j > 0) {
      reversed.push({ kind: "insert", line: b[j - 1] });
      j--;
    } else {
      break;
    }
  }
  reversed.reverse();

  // Normalize each change run so that all deletes precede all inserts.
  // Reordering within a run preserves the a- and b-segments consumed.
  const result: Op[] = [];
  let index = 0;
  while (index < reversed.length) {
    if (reversed[index].kind === "keep") {
      result.push(reversed[index]);
      index++;
    } else {
      const deletes: Op[] = [];
      const inserts: Op[] = [];
      while (index < reversed.length && reversed[index].kind !== "keep") {
        if (reversed[index].kind === "delete") {
          deletes.push(reversed[index]);
        } else {
          inserts.push(reversed[index]);
        }
        index++;
      }
      result.push(...deletes, ...inserts);
    }
  }
  return result;
}

export function diffLines(a: string[], b: string[]): Op[] {
  return computeDiff(a, b);
}

function splitText(text: string): SplitLine[] {
  const lines: SplitLine[] = [];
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
  const rawContext = options?.context;
  const context = rawContext === undefined ? 3 : rawContext;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError("context must be an integer of 0 or more");
  }

  const aLines = splitText(a);
  const bLines = splitText(b);

  // Encode (text, hasNewline) as a single string so that a line lacking a
  // final newline differs from the same text with one. The flag is the
  // last character and the separator the second-to-last, so this encoding
  // is unambiguous even if the text contains those characters.
  const aKeys = aLines.map(
    (line) => line.text + "\0" + (line.hasNewline ? "1" : "0"),
  );
  const bKeys = bLines.map(
    (line) => line.text + "\0" + (line.hasNewline ? "1" : "0"),
  );

  const keyOps = computeDiff(aKeys, bKeys);
  if (!keyOps.some((op) => op.kind !== "keep")) {
    return "";
  }

  const ops: EnrichedOp[] = [];
  let aIndex = 0;
  let bIndex = 0;
  for (const op of keyOps) {
    if (op.kind === "keep") {
      const line = aLines[aIndex];
      ops.push({ kind: op.kind, text: line.text, hasNewline: line.hasNewline });
      aIndex++;
      bIndex++;
    } else if (op.kind === "delete") {
      const line = aLines[aIndex];
      ops.push({ kind: op.kind, text: line.text, hasNewline: line.hasNewline });
      aIndex++;
    } else {
      const line = bLines[bIndex];
      ops.push({ kind: op.kind, text: line.text, hasNewline: line.hasNewline });
      bIndex++;
    }
  }

  // Change runs: maximal runs of non-keep operations.
  const runs: { start: number; end: number }[] = [];
  for (let idx = 0; idx < ops.length;) {
    if (ops[idx].kind === "keep") {
      idx++;
    } else {
      const start = idx;
      while (idx < ops.length && ops[idx].kind !== "keep") {
        idx++;
      }
      runs.push({ start, end: idx });
    }
  }

  // Group runs into hunks.
  const groups: { firstStart: number; lastEnd: number }[] = [];
  for (const run of runs) {
    const previous = groups[groups.length - 1];
    if (previous !== undefined && run.start - previous.lastEnd <= 2 * context) {
      previous.lastEnd = run.end;
    } else {
      groups.push({ firstStart: run.start, lastEnd: run.end });
    }
  }

  const aBefore: number[] = new Array(ops.length + 1);
  const bBefore: number[] = new Array(ops.length + 1);
  aBefore[0] = 0;
  bBefore[0] = 0;
  for (let idx = 0; idx < ops.length; idx++) {
    aBefore[idx + 1] = aBefore[idx] + (ops[idx].kind !== "insert" ? 1 : 0);
    bBefore[idx + 1] = bBefore[idx] + (ops[idx].kind !== "delete" ? 1 : 0);
  }

  const parts: string[] = [];
  for (const group of groups) {
    let hunkStart = group.firstStart;
    let shown = 0;
    while (
      hunkStart > 0 && shown < context &&
      ops[hunkStart - 1].kind === "keep"
    ) {
      hunkStart--;
      shown++;
    }
    let hunkEnd = group.lastEnd;
    shown = 0;
    while (
      hunkEnd < ops.length && shown < context &&
      ops[hunkEnd].kind === "keep"
    ) {
      hunkEnd++;
      shown++;
    }

    const aCount = aBefore[hunkEnd] - aBefore[hunkStart];
    const bCount = bBefore[hunkEnd] - bBefore[hunkStart];
    const aStart = aCount === 0 ? aBefore[hunkStart] : aBefore[hunkStart] + 1;
    const bStart = bCount === 0 ? bBefore[hunkStart] : bBefore[hunkStart] + 1;

    parts.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@\n`);
    for (let idx = hunkStart; idx < hunkEnd; idx++) {
      const op = ops[idx];
      const prefix = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      parts.push(prefix + op.text + "\n");
      if (!op.hasNewline) {
        parts.push("\\ No newline at end of file\n");
      }
    }
  }

  return parts.join("");
}
