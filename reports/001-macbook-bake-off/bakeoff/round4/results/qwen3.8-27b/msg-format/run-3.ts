export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;
  constructor(code: FormatErrorCode, position: number) {
    super();
    this.code = code;
    this.position = position;
    this.name = "FormatError";
  }
}

export type FormatArgs = Record<string, string | number>;

// ── Internal AST ─────────────────────────────────────────────────────────────

type Part =
  | { kind: "lit"; text: string }
  | { kind: "hash" };

type PNode =
  | { kind: "text"; parts: Part[] }
  | { kind: "simple"; name: string; pos: number }
  | { kind: "plural"; name: string; offset: number; branches: Br[]; pos: number }
  | { kind: "select"; name: string; branches: Br[]; pos: number };

interface Br {
  key: string;
  exact: boolean;
  nodes: PNode[];
}

// ── Character helpers ────────────────────────────────────────────────────────

function isNameChar(c: string): boolean {
  return (
    (c >= "a" && c <= "z") ||
    (c >= "A" && c <= "Z") ||
    (c >= "0" && c <= "9") ||
    c === "_"
  );
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isWs(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r";
}

function skipWs(s: string, p: number): number {
  while (p < s.length && isWs(s[p])) p++;
  return p;
}

function readName(s: string, p: number): string {
  const start = p;
  while (p < s.length && isNameChar(s[p])) p++;
  return s.slice(start, p);
}

function readDigits(s: string, p: number): string {
  const start = p;
  while (p < s.length && isDigit(s[p])) p++;
  return s.slice(start, p);
}

// ── Parser ───────────────────────────────────────────────────────────────────

function parsePattern(
  s: string,
  start: number,
  stopAtClose: boolean,
): { nodes: PNode[]; end: number } {
  const nodes: PNode[] = [];
  const parts: Part[] = [];
  let buf = "";
  let i = start;

  function flush(): void {
    if (buf.length > 0) {
      parts.push({ kind: "lit", text: buf });
      buf = "";
    }
    if (parts.length > 0) {
      nodes.push({ kind: "text", parts: parts.slice() });
      parts.length = 0;
    }
  }

  while (i < s.length) {
    const c = s[i];

    if (c === "'") {
      // Pair of apostrophes → one literal apostrophe
      if (i + 1 < s.length && s[i + 1] === "'") {
        buf += "'";
        i += 2;
      }
      // Apostrophe before { } # starts quoted text
      else if (
        i + 1 < s.length &&
        (s[i + 1] === "{" || s[i + 1] === "}" || s[i + 1] === "#")
      ) {
        i++; // skip the opening apostrophe
        while (i < s.length) {
          if (s[i] === "'") {
            if (i + 1 < s.length && s[i + 1] === "'") {
              buf += "'";
              i += 2;
            } else {
              i++; // skip closing apostrophe
              break;
            }
          } else {
            buf += s[i];
            i++;
          }
        }
      }
      // Ordinary apostrophe
      else {
        buf += "'";
        i++;
      }
    } else if (c === "{") {
      flush();
      const r = parseArg(s, i);
      nodes.push(r.node);
      i = r.pos;
    } else if (c === "}") {
      if (stopAtClose) {
        flush();
        return { nodes, end: i };
      }
      throw new FormatError("SYNTAX", i);
    } else if (c === "#") {
      if (buf.length > 0) {
        parts.push({ kind: "lit", text: buf });
        buf = "";
      }
      parts.push({ kind: "hash" });
      i++;
    } else {
      buf += c;
      i++;
    }
  }

  flush();
  return { nodes, end: i };
}

function parseArg(s: string, pos: number): { node: PNode; pos: number } {
  const argPos = pos;
  pos++; // consume '{'

  // --- name ---
  if (pos >= s.length || !isNameChar(s[pos])) {
    throw new FormatError("SYNTAX", pos);
  }
  const name = readName(s, pos);
  pos += name.length;
  pos = skipWs(s, pos);

  if (pos >= s.length) {
    throw new FormatError("SYNTAX", pos);
  }

  // --- simple argument ---
  if (s[pos] === "}") {
    pos++;
    return { node: { kind: "simple", name, pos: argPos }, pos };
  }

  // --- must be ',' ---
  if (s[pos] !== ",") {
    throw new FormatError("SYNTAX", pos);
  }
  pos++;
  pos = skipWs(s, pos);

  // --- type word ---
  if (pos >= s.length || !isNameChar(s[pos])) {
    throw new FormatError("SYNTAX", pos);
  }
  const typeStart = pos;
  const typeWord = readName(s, pos);
  pos += typeWord.length;

  if (typeWord !== "plural" && typeWord !== "select") {
    throw new FormatError("SYNTAX", typeStart);
  }

  pos = skipWs(s, pos);
  if (pos >= s.length || s[pos] !== ",") {
    throw new FormatError("SYNTAX", pos);
  }
  pos++;
  pos = skipWs(s, pos);

  // --- optional offset (plural only) ---
  let offset = 0;
  if (typeWord === "plural" && s.startsWith("offset:", pos)) {
    pos += 7;
    if (pos >= s.length || !isDigit(s[pos])) {
      throw new FormatError("SYNTAX", pos);
    }
    const num = readDigits(s, pos);
    pos += num.length;
    offset = parseInt(num, 10);
    pos = skipWs(s, pos);
  }

  // --- branches ---
  const branches: Br[] = [];

  for (;;) {
    pos = skipWs(s, pos);
    if (pos >= s.length) {
      throw new FormatError("SYNTAX", pos);
    }
    if (s[pos] === "}") {
      pos++;
      break;
    }

    // branch key
    let key: string;
    let exact = false;
    if (typeWord === "plural" && s[pos] === "=") {
      pos++;
      if (pos >= s.length || !isDigit(s[pos])) {
        throw new FormatError("SYNTAX", pos);
      }
      key = readDigits(s, pos);
      pos += key.length;
      exact = true;
    } else {
      if (!isNameChar(s[pos])) {
        throw new FormatError("SYNTAX", pos);
      }
      key = readName(s, pos);
      pos += key.length;
    }

    pos = skipWs(s, pos);
    if (pos >= s.length || s[pos] !== "{") {
      throw new FormatError("SYNTAX", pos);
    }
    pos++; // consume '{'

    const { nodes: branchNodes, end } = parsePattern(s, pos, true);
    if (end >= s.length) {
      throw new FormatError("SYNTAX", end);
    }
    pos = end + 1; // consume '}'

    branches.push({ key, exact, nodes: branchNodes });
  }

  // --- MISSING_OTHER check ---
  if (!branches.some((b) => !b.exact && b.key === "other")) {
    throw new FormatError("MISSING_OTHER", argPos);
  }

  if (typeWord === "plural") {
    return { node: { kind: "plural", name, offset, branches, pos: argPos }, pos };
  }
  return { node: { kind: "select", name, branches, pos: argPos }, pos };
}

// ── Evaluator ────────────────────────────────────────────────────────────────

function evaluate(
  nodes: PNode[],
  args: FormatArgs,
  hashVal: string | null,
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text": {
        for (const p of node.parts) {
          if (p.kind === "hash") {
            out += hashVal !== null ? hashVal : "#";
          } else {
            out += p.text;
          }
        }
        break;
      }

      case "simple": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        out += String(args[node.name]);
        break;
      }

      case "plural": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        const val = args[node.name];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new FormatError("BAD_ARG", node.pos);
        }

        let chosen: Br | undefined;

        // Step 1: exact match (=N)
        for (const b of node.branches) {
          if (b.exact && Number(b.key) === val) {
            chosen = b;
            break;
          }
        }

        // Step 2: category (one / other)
        if (!chosen) {
          const n = val - node.offset;
          if (n === 1) {
            for (const b of node.branches) {
              if (!b.exact && b.key === "one") {
                chosen = b;
                break;
              }
            }
          }
          if (!chosen) {
            for (const b of node.branches) {
              if (!b.exact && b.key === "other") {
                chosen = b;
                break;
              }
            }
          }
        }

        out += evaluate(chosen!.nodes, args, String(val - node.offset));
        break;
      }

      case "select": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        const val = String(args[node.name]);

        let chosen: Br | undefined;
        for (const b of node.branches) {
          if (b.key === val) {
            chosen = b;
            break;
          }
        }
        if (!chosen) {
          for (const b of node.branches) {
            if (b.key === "other") {
              chosen = b;
              break;
            }
          }
        }

        out += evaluate(chosen!.nodes, args, hashVal);
        break;
      }
    }
  }
  return out;
}

// ── Entry point ──────────────────────────────────────────────────────────────

export function format(pattern: string, args?: FormatArgs): string {
  const a = args ?? {};
  // Phase 1: full parse (catches SYNTAX and MISSING_OTHER in every branch)
  const { nodes } = parsePattern(pattern, 0, false);
  // Phase 2: evaluate chosen branches left-to-right (catches MISSING_ARG / BAD_ARG)
  return evaluate(nodes, a, null);
}
