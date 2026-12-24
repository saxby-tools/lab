export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;
  constructor(code: FormatErrorCode, position: number) {
    super(`FormatError: ${code} at position ${position}`);
    this.name = "FormatError";
    this.code = code;
    this.position = position;
  }
}

export type FormatArgs = Record<string, string | number>;

// ─── AST ─────────────────────────────────────────────────────────────────

type Node =
  | { type: "text"; value: string }
  | { type: "hash" }
  | { type: "simple"; name: string; pos: number }
  | {
      type: "plural";
      name: string;
      offset: number;
      branches: [string, Node[]][];
      pos: number;
    }
  | { type: "select"; name: string; branches: [string, Node[]][]; pos: number };

interface PluralCtx {
  value: number;
  offset: number;
}

// ─── Character predicates ────────────────────────────────────────────────

function isNameChar(c: string): boolean {
  return (
    (c >= "a" && c <= "z") ||
    (c >= "A" && c <= "Z") ||
    (c >= "0" && c <= "9") ||
    c === "_"
  );
}

function isDigitChar(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isWhitespace(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r";
}

// ─── Parser ──────────────────────────────────────────────────────────────

class Parser {
  private readonly src: string;
  private pos: number;

  constructor(src: string) {
    this.src = src;
    this.pos = 0;
  }

  parse(): Node[] {
    const nodes = this.parsePattern(false);
    if (this.pos < this.src.length) {
      throw new FormatError("SYNTAX", this.pos);
    }
    return nodes;
  }

  private skipWs(): void {
    while (this.pos < this.src.length && isWhitespace(this.src[this.pos])) {
      this.pos++;
    }
  }

  private parseName(): string {
    const start = this.pos;
    while (this.pos < this.src.length && isNameChar(this.src[this.pos])) {
      this.pos++;
    }
    if (this.pos === start) {
      throw new FormatError("SYNTAX", this.pos);
    }
    return this.src.slice(start, this.pos);
  }

  private parsePattern(inPlural: boolean): Node[] {
    const nodes: Node[] = [];
    let text = "";

    while (this.pos < this.src.length) {
      const c = this.src[this.pos];

      if (c === "'") {
        text += this.handleApostrophe();
      } else if (c === "{") {
        if (text) {
          nodes.push({ type: "text", value: text });
          text = "";
        }
        nodes.push(this.parseArgument(inPlural));
      } else if (c === "#" && inPlural) {
        if (text) {
          nodes.push({ type: "text", value: text });
          text = "";
        }
        nodes.push({ type: "hash" });
        this.pos++;
      } else if (c === "}") {
        break;
      } else {
        text += c;
        this.pos++;
      }
    }

    if (text) {
      nodes.push({ type: "text", value: text });
    }
    return nodes;
  }

  private handleApostrophe(): string {
    const next =
      this.pos + 1 < this.src.length ? this.src[this.pos + 1] : "";

    // Rule 1: two apostrophes → one
    if (next === "'") {
      this.pos += 2;
      return "'";
    }

    // Rule 2: quoted text
    if (next === "{" || next === "}" || next === "#") {
      this.pos++; // skip opening '
      let result = "";
      while (this.pos < this.src.length) {
        const c = this.src[this.pos];
        if (c === "'") {
          const nn =
            this.pos + 1 < this.src.length
              ? this.src[this.pos + 1]
              : "";
          if (nn === "'") {
            result += "'";
            this.pos += 2;
          } else {
            this.pos++; // skip closing '
            break;
          }
        } else {
          result += c;
          this.pos++;
        }
      }
      return result;
    }

    // Rule 3: ordinary apostrophe
    this.pos++;
    return "'";
  }

  private parseArgument(inPlural: boolean): Node {
    const open = this.pos;
    this.pos++; // consume '{'

    this.skipWs();
    const name = this.parseName();
    this.skipWs();

    if (this.pos >= this.src.length) {
      throw new FormatError("SYNTAX", this.src.length);
    }

    // Simple argument: {name}
    if (this.src[this.pos] === "}") {
      this.pos++;
      return { type: "simple", name, pos: open };
    }

    // Must be ','
    if (this.src[this.pos] !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++; // consume ','
    this.skipWs();

    // Type word
    const typeStart = this.pos;
    const typeName = this.parseName();
    this.skipWs();

    if (typeName !== "plural" && typeName !== "select") {
      throw new FormatError("SYNTAX", typeStart);
    }

    // Required ',' after type
    if (this.pos >= this.src.length) {
      throw new FormatError("SYNTAX", this.src.length);
    }
    if (this.src[this.pos] !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++; // consume ','
    this.skipWs();

    const branches: [string, Node[]][] = [];
    let hasOther = false;
    let offset = 0;
    const isPlural = typeName === "plural";
    const branchInPlural = isPlural || inPlural;

    // Optional offset:N for plural
    if (isPlural && this.src.startsWith("offset:", this.pos)) {
      this.pos += 7; // consume 'offset:'
      const numStart = this.pos;
      while (this.pos < this.src.length && isDigitChar(this.src[this.pos])) {
        this.pos++;
      }
      if (this.pos === numStart) {
        throw new FormatError("SYNTAX", numStart);
      }
      offset = parseInt(this.src.slice(numStart, this.pos), 10);
      this.skipWs();
    }

    // Parse branches
    while (true) {
      this.skipWs();
      if (this.pos >= this.src.length) {
        throw new FormatError("SYNTAX", this.src.length);
      }
      if (this.src[this.pos] === "}") {
        this.pos++; // consume closing '}'
        break;
      }

      // Parse key
      let key: string;
      if (isPlural && this.src[this.pos] === "=") {
        this.pos++; // consume '='
        const numStart = this.pos;
        while (
          this.pos < this.src.length && isDigitChar(this.src[this.pos])
        ) {
          this.pos++;
        }
        if (this.pos === numStart) {
          throw new FormatError("SYNTAX", numStart);
        }
        key = "=" + this.src.slice(numStart, this.pos);
      } else {
        key = this.parseName();
      }

      this.skipWs();

      if (this.pos >= this.src.length || this.src[this.pos] !== "{") {
        throw new FormatError(
          "SYNTAX",
          this.pos >= this.src.length ? this.src.length : this.pos,
        );
      }
      this.pos++; // consume '{'

      const branch = this.parsePattern(branchInPlural);

      if (this.pos >= this.src.length || this.src[this.pos] !== "}") {
        throw new FormatError("SYNTAX", this.src.length);
      }
      this.pos++; // consume '}'

      // First occurrence of a key wins
      if (!branches.some(([k]) => k === key)) {
        branches.push([key, branch]);
        if (key === "other") {
          hasOther = true;
        }
      }
    }

    if (!hasOther) {
      throw new FormatError("MISSING_OTHER", open);
    }

    if (isPlural) {
      return { type: "plural", name, offset, branches, pos: open };
    }
    return { type: "select", name, branches, pos: open };
  }
}

// ─── Evaluation ──────────────────────────────────────────────────────────

function evaluate(
  nodes: Node[],
  args: FormatArgs,
  ctx: PluralCtx | null,
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        out += node.value;
        break;

      case "hash":
        out += ctx ? String(ctx.value - ctx.offset) : "#";
        break;

      case "simple": {
        if (!Object.hasOwn(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        out += String(args[node.name]);
        break;
      }

      case "plural": {
        if (!Object.hasOwn(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        const val = args[node.name];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new FormatError("BAD_ARG", node.pos);
        }

        let chosen: Node[] | undefined;

        // Step 1: exact =N match (offset does not participate)
        for (const [k, b] of node.branches) {
          if (k[0] === "=" && Number(k.slice(1)) === val) {
            chosen = b;
            break;
          }
        }

        // Step 2: category (one / other)
        if (!chosen) {
          const n = val - node.offset;
          const cat = n === 1 ? "one" : "other";
          chosen = node.branches.find(([k]) => k === cat)?.[1];
          if (!chosen) {
            chosen = node.branches.find(([k]) => k === "other")?.[1];
          }
        }

        if (!chosen) {
          throw new FormatError("MISSING_OTHER", node.pos);
        }

        out += evaluate(chosen, args, { value: val, offset: node.offset });
        break;
      }

      case "select": {
        if (!Object.hasOwn(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        const sv = String(args[node.name]);
        let chosen = node.branches.find(([k]) => k === sv)?.[1];
        if (!chosen) {
          chosen = node.branches.find(([k]) => k === "other")?.[1];
        }
        if (!chosen) {
          throw new FormatError("MISSING_OTHER", node.pos);
        }
        out += evaluate(chosen, args, ctx);
        break;
      }
    }
  }
  return out;
}

// ─── Public API ──────────────────────────────────────────────────────────

export function format(pattern: string, args?: FormatArgs): string {
  const nodes = new Parser(pattern).parse();
  return evaluate(nodes, args ?? {}, null);
}
