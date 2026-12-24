export type Op =
  | { kind: "keep"; line: string }
  | { kind: "delete"; line: string }
  | { kind: "insert"; line: string };

export interface UnifiedOptions {
  context?: number;
}

// ── internal helpers ──────────────────────────────────────────────────

interface TextLine {
  text: string;
  hasNewline: boolean;
}

function parseText(text: string): TextLine[] {
  if (text === "") return [];
  const parts = text.split("\n");
  const lines: TextLine[] = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) {
    lines.push({ text: parts[i], hasNewline: true });
  }
  if (!text.endsWith("\n")) {
    lines.push({ text: parts[last], hasNewline: false });
  }
  return lines;
}

type RawOp<T> = { kind: "keep" | "delete" | "insert"; val: T };

function lcsDiff<T>(
  a: T[],
  b: T[],
  eq: (x: T, y: T) => boolean,
): RawOp<T>[] {
  const n = a.length;
  const m = b.length;

  // ── DP table: dp[i][j] = LCS length of a[0..i), b[0..j) ──
  const dp: number[][] = [];
  for (let i = 0; i <= n; i++) {
    dp.push(new Array(m + 1).fill(0));
  }
  for (let i = 1; i <= n; i++) {
    const ai = a[i - 1];
    const dpi = dp[i];
    const dpim = dp[i - 1];
    for (let j = 1; j <= m; j++) {
      if (eq(ai, b[j - 1])) {
        dpi[j] = dpim[j - 1] + 1;
      } else {
        dpi[j] = dpim[j] >= dpi[j - 1] ? dpim[j] : dpi[j - 1];
      }
    }
  }

  // ── Backtrack ──
  const raw: RawOp<T>[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && eq(a[i - 1], b[j - 1]) && dp[i][j] === dp[i - 1][j - 1] + 1) {
      raw.push({ kind: "keep", val: a[i - 1] });
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i][j] === dp[i][j - 1])) {
      raw.push({ kind: "insert", val: b[j - 1] });
      j--;
    } else {
      raw.push({ kind: "delete", val: a[i - 1] });
      i--;
    }
  }
  raw.reverse();

  // ── Post-process: within each maximal non-keep run, deletes before inserts ──
  const result: RawOp<T>[] = [];
  let idx = 0;
  while (idx < raw.length) {
    if (raw[idx].kind === "keep") {
      result.push(raw[idx]);
      idx++;
    } else {
      const dels: T[] = [];
      const inss: T[] = [];
      while (idx < raw.length && raw[idx].kind !== "keep") {
        if (raw[idx].kind === "delete") {
          dels.push(raw[idx].val);
        } else {
          inss.push(raw[idx].val);
        }
        idx++;
      }
      for (let k = 0; k < dels.length; k++) {
        result.push({ kind: "delete", val: dels[k] });
      }
      for (let k = 0; k < inss.length; k++) {
        result.push({ kind: "insert", val: inss[k] });
      }
    }
  }
  return result;
}

// ── public API ────────────────────────────────────────────────────────

export function diffLines(a: string[], b: string[]): Op[] {
  const raw = lcsDiff(a, b, (x, y) => x === y);
  const result: Op[] = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const op = raw[i];
    if (op.kind === "keep") {
      result[i] = { kind: "keep", line: op.val };
    } else if (op.kind === "delete") {
      result[i] = { kind: "delete", line: op.val };
    } else {
      result[i] = { kind: "insert", line: op.val };
    }
  }
  return result;
}

export function unified(
  a: string,
  b: string,
  options?: UnifiedOptions,
): string {
  const context = options?.context ?? 3;
  if (!Number.isInteger(context) || context < 0) {
    throw new RangeError("context must be a non-negative integer");
  }

  const linesA = parseText(a);
  const linesB = parseText(b);

  const ops = lcsDiff(linesA, linesB, (x, y) => x.text === y.text && x.hasNewline === y.hasNewline);

  // No changes → empty string
  let hasChanges = false;
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== "keep") {
      hasChanges = true;
      break;
    }
  }
  if (!hasChanges) return "";

  // ── Find change runs (maximal non-keep sequences) ──
  const runs: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== "keep") {
      const start = i;
      while (i < ops.length && ops[i].kind !== "keep") i++;
      runs.push({ start, end: i });
    }
  }

  // ── Group change runs into hunks ──
  const hunks: Array<{ start: number; end: number }> = [];
  let hStart = runs[0].start;
  let hEnd = runs[0].end;
  for (let k = 1; k < runs.length; k++) {
    const gap = runs[k].start - runs[k - 1].end;
    if (gap <= 2 * context) {
      hEnd = runs[k].end;
    } else {
      hunks.push({ start: hStart, end: hEnd });
      hStart = runs[k].start;
      hEnd = runs[k].end;
    }
  }
  hunks.push({ start: hStart, end: hEnd });

  // ── Pad each hunk with context ──
  for (const h of hunks) {
    h.start = Math.max(0, h.start - context);
    h.end = Math.min(ops.length, h.end + context);
  }

  // ── Precompute cumulative a/b line counts at each op boundary ──
  const aCums = new Array(ops.length + 1);
  const bCums = new Array(ops.length + 1);
  aCums[0] = 0;
  bCums[0] = 0;
  for (let i = 0; i < ops.length; i++) {
    const kind = ops[i].kind;
    aCums[i + 1] = aCums[i] + (kind === "keep" || kind === "delete" ? 1 : 0);
    bCums[i + 1] = bCums[i] + (kind === "keep" || kind === "insert" ? 1 : 0);
  }

  // ── Format hunks ──
  const out: string[] = [];

  for (const h of hunks) {
    const aB = aCums[h.start];
    const bB = bCums[h.start];
    const aC = aCums[h.end] - aB;
    const bC = bCums[h.end] - bB;

    const aStart = aC > 0 ? aB + 1 : aB;
    const bStart = bC > 0 ? bB + 1 : bB;

    out.push(`@@ -${aStart},${aC} +${bStart},${bC} @@`);

    for (let i = h.start; i < h.end; i++) {
      const op = ops[i];
      const prefix = op.kind === "keep" ? " " : op.kind === "delete" ? "-" : "+";
      out.push(prefix + op.val.text);
      if (!op.val.hasNewline) {
        out.push("\\ No newline at end of file");
      }
    }
  }

  // Every line (including the last) ends with "\n"
  let result = "";
  for (let i = 0; i < out.length; i++) {
    result += out[i] + "\n";
  }
  return result;
}
