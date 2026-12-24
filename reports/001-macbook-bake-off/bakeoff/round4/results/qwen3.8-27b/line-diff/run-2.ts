export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

export function diffLines(a: string[], b: string[]): Op[] {
  const n = a.length;
  const m = b.length;

  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map((line): Op => ({ kind: "insert", line }));
  if (m === 0) return a.map((line): Op => ({ kind: "delete", line }));

  // LCS dynamic programming table
  const cols = m + 1;
  const dp: number[][] = new Array(n + 1);
  dp[0] = new Array(cols).fill(0);
  for (let i = 1; i <= n; i++) {
    dp[i] = new Array(cols).fill(0);
  }

  for (let i = 1; i <= n; i++) {
    const ai = a[i - 1];
    const row = dp[i];
    const prev = dp[i - 1];
    for (let j = 1; j <= m; j++) {
      if (ai === b[j - 1]) {
        row[j] = prev[j - 1] + 1;
      } else {
        const up = prev[j];
        const left = row[j - 1];
        row[j] = up >= left ? up : left;
      }
    }
  }

  // Backtrack to produce raw operations
  const raw: Op[] = [];
  let pi = n,
    pj = m;
  while (pi > 0 && pj > 0) {
    if (a[pi - 1] === b[pj - 1]) {
      raw.push({ kind: "keep", line: a[pi - 1] });
      pi--;
      pj--;
    } else if (dp[pi - 1][pj] >= dp[pi][pj - 1]) {
      raw.push({ kind: "delete", line: a[pi - 1] });
      pi--;
    } else {
      raw.push({ kind: "insert", line: b[pj - 1] });
      pj--;
    }
  }
  while (pi > 0) {
    raw.push({ kind: "delete", line: a[pi - 1] });
    pi--;
  }
  while (pj > 0) {
    raw.push({ kind: "insert", line: b[pj - 1] });
    pj--;
  }

  raw.reverse();

  // Within each maximal run of non-keep ops, move all deletes before all inserts
  const result: Op[] = [];
  let p = 0;
  while (p < raw.length) {
    if (raw[p].kind === "keep") {
      result.push(raw[p]);
      p++;
    } else {
      const dels: Op[] = [];
      const inss: Op[] = [];
      while (p < raw.length && raw[p].kind !== "keep") {
        if (raw[p].kind === "delete") dels.push(raw[p]);
        else inss.push(raw[p]);
        p++;
      }
      for (let k = 0; k < dels.length; k++) result.push(dels[k]);
      for (let k = 0; k < inss.length; k++) result.push(inss[k]);
    }
  }

  return result;
}

export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const rawCtx = options?.context;
  const ctx: number = rawCtx === undefined ? 3 : rawCtx as number;
  if (!Number.isInteger(ctx) || ctx < 0) {
    throw new RangeError("context must be a non-negative integer");
  }

  // Split texts into lines
  const la = splitLines(a);
  const lb = splitLines(b);

  // Convert each line to a comparable string (content + "\n" if it has a final newline)
  const sa: string[] = new Array(la.length);
  for (let i = 0; i < la.length; i++) {
    sa[i] = la[i].nl ? la[i].text + "\n" : la[i].text;
  }
  const sb: string[] = new Array(lb.length);
  for (let i = 0; i < lb.length; i++) {
    sb[i] = lb[i].nl ? lb[i].text + "\n" : lb[i].text;
  }

  const ops = diffLines(sa, sb);

  // No changes at all → empty string
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== "keep") break;
    if (i === ops.length - 1) return "";
  }

  // Identify change runs (maximal contiguous non-keep sequences)
  const runs: { s: number; e: number }[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].kind !== "keep") {
      const s = i;
      while (i < ops.length && ops[i].kind !== "keep") i++;
      runs.push({ s, e: i - 1 });
    } else {
      i++;
    }
  }

  // Group change runs into hunks: two adjacent runs merge when
  // the keeps between them ≤ 2 * context
  const hunks: { s: number; e: number }[] = [];
  let cs = runs[0].s,
    ce = runs[0].e;
  for (let r = 1; r < runs.length; r++) {
    const gap = runs[r].s - runs[r - 1].e - 1;
    if (gap <= 2 * ctx) {
      ce = runs[r].e;
    } else {
      hunks.push({ s: cs, e: ce });
      cs = runs[r].s;
      ce = runs[r].e;
    }
  }
  hunks.push({ s: cs, e: ce });

  // Precompute how many a-lines / b-lines are consumed before each op index
  const aBefore: number[] = new Array(ops.length + 1);
  const bBefore: number[] = new Array(ops.length + 1);
  aBefore[0] = 0;
  bBefore[0] = 0;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    aBefore[k + 1] = aBefore[k] + (op.kind === "insert" ? 0 : 1);
    bBefore[k + 1] = bBefore[k] + (op.kind === "delete" ? 0 : 1);
  }

  // Build output
  const out: string[] = [];

  for (const hunk of hunks) {
    // Extend the hunk with context lines on each side
    let start = hunk.s;
    let end = hunk.e;

    let back = ctx;
    while (start > 0 && back > 0 && ops[start - 1].kind === "keep") {
      start--;
      back--;
    }
    let fwd = ctx;
    while (end + 1 < ops.length && fwd > 0 && ops[end + 1].kind === "keep") {
      end++;
      fwd--;
    }

    // Count a-lines and b-lines in the hunk
    let ac = 0,
      bc = 0;
    for (let k = start; k <= end; k++) {
      const op = ops[k];
      if (op.kind !== "insert") ac++;
      if (op.kind !== "delete") bc++;
    }

    const aStart = ac > 0 ? aBefore[start] + 1 : aBefore[start];
    const bStart = bc > 0 ? bBefore[start] + 1 : bBefore[start];

    out.push(`@@ -${aStart},${ac} +${bStart},${bc} @@\n`);

    for (let k = start; k <= end; k++) {
      const op = ops[k];
      const prefix = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      out.push(prefix + op.line);
      if (!op.line.endsWith("\n")) {
        out.push("\n\\ No newline at end of file\n");
      }
    }
  }

  return out.join("");
}

// ─── helpers ────────────────────────────────────────────────────────────

interface LineInfo {
  text: string;
  nl: boolean; // true when the line carries a trailing "\n"
}

function splitLines(text: string): LineInfo[] {
  if (text === "") return [];

  const endsNL = text.endsWith("\n");
  const parts = text.split("\n");

  if (endsNL) {
    // Every part except the trailing "" is a line with a newline
    const result: LineInfo[] = new Array(parts.length - 1);
    for (let i = 0; i < parts.length - 1; i++) {
      result[i] = { text: parts[i], nl: true };
    }
    return result;
  }

  // All parts but the last have a newline; the last does not
  const result: LineInfo[] = new Array(parts.length);
  for (let i = 0; i < parts.length - 1; i++) {
    result[i] = { text: parts[i], nl: true };
  }
  result[parts.length - 1] = { text: parts[parts.length - 1], nl: false };
  return result;
}
