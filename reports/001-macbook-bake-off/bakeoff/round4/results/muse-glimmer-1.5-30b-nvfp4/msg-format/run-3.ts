export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;

  constructor(code: FormatErrorCode, position: number) {
    super(`${code} at position ${position}`);
    this.name = "FormatError";
    this.code = code;
    this.position = position;
    Object.setPrototypeOf(this, FormatError.prototype);
  }
}

export type FormatArgs = Record<string, string | number>;

interface Branch {
  isExact: boolean;
  nameKey: string;
  exactValue: number;
  nodes: Node[];
}

type Node =
  | { kind: "text"; value: string }
  | { kind: "pound" }
  | { kind: "simple"; name: string; position: number }
  | { kind: "plural"; name: string; position: number; offset: number; branches: Branch[] }
  | { kind: "select"; name: string; position: number; branches: Branch[] };

function isNameChar(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_"
  );
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

class Parser {
  private readonly pattern: string;
  private pos = 0;

  constructor(pattern: string) {
    this.pattern = pattern;
  }

  parse(): Node[] {
    return this.parseMessage(false);
  }

  private skipWs(): void {
    while (this.pos < this.pattern.length && isWhitespace(this.pattern[this.pos])) {
      this.pos++;
    }
  }

  private parseName(): string {
    if (this.pos >= this.pattern.length || !isNameChar(this.pattern[this.pos])) {
      throw new FormatError("SYNTAX", this.pos);
    }
    const start = this.pos;
    while (this.pos < this.pattern.length && isNameChar(this.pattern[this.pos])) {
      this.pos++;
    }
    return this.pattern.slice(start, this.pos);
  }

  private parseDigits(): number {
    const start = this.pos;
    while (this.pos < this.pattern.length && isDigit(this.pattern[this.pos])) {
      this.pos++;
    }
    return Number(this.pattern.slice(start, this.pos));
  }

  private parseMessage(inBranch: boolean): Node[] {
    const nodes: Node[] = [];
    let text = "";
    const flush = (): void => {
      if (text.length > 0) {
        nodes.push({ kind: "text", value: text });
        text = "";
      }
    };

    while (this.pos < this.pattern.length) {
      const ch = this.pattern[this.pos];

      if (ch === "}") {
        if (!inBranch) {
          throw new FormatError("SYNTAX", this.pos);
        }
        this.pos++;
        flush();
        return nodes;
      }

      if (ch === "{") {
        flush();
        nodes.push(this.parseArgument());
        continue;
      }

      if (ch === "#") {
        flush();
        nodes.push({ kind: "pound" });
        this.pos++;
        continue;
      }

      if (ch === "'") {
        if (this.pos + 1 < this.pattern.length && this.pattern[this.pos + 1] === "'") {
          text += "'";
          this.pos += 2;
          continue;
        }
        const next = this.pos + 1 < this.pattern.length ? this.pattern[this.pos + 1] : "";
        if (next === "{" || next === "}" || next === "#") {
          this.pos++;
          while (this.pos < this.pattern.length) {
            const quoted = this.pattern[this.pos];
            if (quoted === "'") {
              if (this.pos + 1 < this.pattern.length && this.pattern[this.pos + 1] === "'") {
                text += "'";
                this.pos += 2;
                continue;
              }
              this.pos++;
              break;
            }
            text += quoted;
            this.pos++;
          }
          continue;
        }
        text += "'";
        this.pos++;
        continue;
      }

      text += ch;
      this.pos++;
    }

    if (inBranch) {
      throw new FormatError("SYNTAX", this.pattern.length);
    }
    flush();
    return nodes;
  }

  private parseArgument(): Node {
    const start = this.pos;
    this.pos++;
    this.skipWs();
    const name = this.parseName();
    this.skipWs();

    if (this.pos >= this.pattern.length) {
      throw new FormatError("SYNTAX", this.pattern.length);
    }
    const ch = this.pattern[this.pos];
    if (ch === "}") {
      this.pos++;
      return { kind: "simple", name, position: start };
    }
    if (ch !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++;
    this.skipWs();

    const typeStart = this.pos;
    const type = this.parseName();
    if (type !== "plural" && type !== "select") {
      throw new FormatError("SYNTAX", typeStart);
    }

    this.skipWs();
    if (this.pos >= this.pattern.length) {
      throw new FormatError("SYNTAX", this.pattern.length);
    }
    if (this.pattern[this.pos] !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++;

    if (type === "select") {
      const branches = this.parseSelectBranches();
      if (!branches.some((b) => !b.isExact && b.nameKey === "other")) {
        throw new FormatError("MISSING_OTHER", start);
      }
      return { kind: "select", name, position: start, branches };
    }

    const { offset, branches } = this.parsePluralBranches();
    if (!branches.some((b) => !b.isExact && b.nameKey === "other")) {
      throw new FormatError("MISSING_OTHER", start);
    }
    return { kind: "plural", name, position: start, offset, branches };
  }

  private parseSelectBranches(): Branch[] {
    const branches: Branch[] = [];
    while (true) {
      this.skipWs();
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      const ch = this.pattern[this.pos];
      if (ch === "}") {
        this.pos++;
        return branches;
      }
      if (!isNameChar(ch)) {
        throw new FormatError("SYNTAX", this.pos);
      }
      const key = this.parseName();
      this.skipWs();
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      if (this.pattern[this.pos] !== "{") {
        throw new FormatError("SYNTAX", this.pos);
      }
      this.pos++;
      const nodes = this.parseMessage(true);
      branches.push({ isExact: false, nameKey: key, exactValue: 0, nodes });
    }
  }

  private parsePluralBranches(): { offset: number; branches: Branch[] } {
    let offset = 0;
    this.skipWs();
    if (this.pattern.startsWith("offset:", this.pos)) {
      this.pos += "offset:".length;
      if (this.pos >= this.pattern.length || !isDigit(this.pattern[this.pos])) {
        throw new FormatError("SYNTAX", this.pos);
      }
      offset = this.parseDigits();
    }

    const branches: Branch[] = [];
    while (true) {
      this.skipWs();
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      const ch = this.pattern[this.pos];
      if (ch === "}") {
        this.pos++;
        return { offset, branches };
      }
      if (ch === "=") {
        this.pos++;
        if (this.pos >= this.pattern.length || !isDigit(this.pattern[this.pos])) {
          throw new FormatError("SYNTAX", this.pos);
        }
        const exactValue = this.parseDigits();
        this.skipWs();
        if (this.pos >= this.pattern.length) {
          throw new FormatError("SYNTAX", this.pattern.length);
        }
        if (this.pattern[this.pos] !== "{") {
          throw new FormatError("SYNTAX", this.pos);
        }
        this.pos++;
        const nodes = this.parseMessage(true);
        branches.push({ isExact: true, nameKey: "", exactValue, nodes });
        continue;
      }
      if (isNameChar(ch)) {
        const key = this.parseName();
        this.skipWs();
        if (this.pos >= this.pattern.length) {
          throw new FormatError("SYNTAX", this.pattern.length);
        }
        if (this.pattern[this.pos] !== "{") {
          throw new FormatError("SYNTAX", this.pos);
        }
        this.pos++;
        const nodes = this.parseMessage(true);
        branches.push({ isExact: false, nameKey: key, exactValue: 0, nodes });
        continue;
      }
      throw new FormatError("SYNTAX", this.pos);
    }
  }
}

interface PluralContext {
  value: number;
  offset: number;
}

function evaluateNodes(
  nodes: Node[],
  args: FormatArgs,
  pluralStack: PluralContext[],
): string {
  const parts: string[] = [];

  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        parts.push(node.value);
        break;

      case "pound": {
        if (pluralStack.length > 0) {
          const ctx = pluralStack[pluralStack.length - 1];
          parts.push(String(ctx.value - ctx.offset));
        } else {
          parts.push("#");
        }
        break;
      }

      case "simple": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        parts.push(String(args[node.name]));
        break;
      }

      case "select": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        const value = String(args[node.name]);
        let chosen = node.branches.find((b) => !b.isExact && b.nameKey === value);
        if (!chosen) {
          chosen = node.branches.find((b) => !b.isExact && b.nameKey === "other");
        }
        if (chosen) {
          parts.push(evaluateNodes(chosen.nodes, args, pluralStack));
        }
        break;
      }

      case "plural": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        const value = args[node.name];
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new FormatError("BAD_ARG", node.position);
        }

        let chosen: Branch | undefined;
        for (const branch of node.branches) {
          if (branch.isExact && branch.exactValue === value) {
            chosen = branch;
            break;
          }
        }
        if (!chosen) {
          const category = value - node.offset === 1 ? "one" : "other";
          chosen = node.branches.find((b) => !b.isExact && b.nameKey === category);
          if (!chosen && category === "one") {
            chosen = node.branches.find((b) => !b.isExact && b.nameKey === "other");
          }
        }
        if (chosen) {
          pluralStack.push({ value, offset: node.offset });
          try {
            parts.push(evaluateNodes(chosen.nodes, args, pluralStack));
          } finally {
            pluralStack.pop();
          }
        }
        break;
      }
    }
  }

  return parts.join("");
}

export function format(pattern: string, args: FormatArgs = {}): string {
  const nodes = new Parser(pattern).parse();
  return evaluateNodes(nodes, args, []);
}
