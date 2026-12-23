```ts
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

type TextNode = { kind: "text"; value: string };
type HashNode = { kind: "hash" };
type SimpleNode = { kind: "simple"; name: string; position: number };

type PluralBranch =
  | { kind: "name"; name: string; nodes: Node[] }
  | { kind: "exact"; value: number; nodes: Node[] };

type SelectBranch = { name: string; nodes: Node[] };

type PluralNode = {
  kind: "plural";
  name: string;
  position: number;
  offset: number;
  branches: PluralBranch[];
};

type SelectNode = {
  kind: "select";
  name: string;
  position: number;
  branches: SelectBranch[];
};

type Node = TextNode | HashNode | SimpleNode | PluralNode | SelectNode;

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isNameChar(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    isDigit(ch) ||
    ch === "_"
  );
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function hasOwn(args: object, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, name);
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

  private syntaxError(position: number): never {
    throw new FormatError("SYNTAX", position);
  }

  private skipWhitespace(): void {
    while (
      this.pos < this.pattern.length &&
      isWhitespace(this.pattern[this.pos])
    ) {
      this.pos += 1;
    }
  }

  private parseName(): string {
    const start = this.pos;
    while (
      this.pos < this.pattern.length &&
      isNameChar(this.pattern[this.pos])
    ) {
      this.pos += 1;
    }
    return this.pattern.slice(start, this.pos);
  }

  private parseDigits(): number {
    const start = this.pos;
    while (
      this.pos < this.pattern.length &&
      isDigit(this.pattern[this.pos])
    ) {
      this.pos += 1;
    }
    return Number(this.pattern.slice(start, this.pos));
  }

  private parseMessage(inBranch: boolean): Node[] {
    const nodes: Node[] = [];
    let text = "";

    const flushText = (): void => {
      if (text.length > 0) {
        nodes.push({ kind: "text", value: text });
        text = "";
      }
    };

    while (this.pos < this.pattern.length) {
      const ch = this.pattern[this.pos];

      if (ch === "'") {
        if (
          this.pos + 1 < this.pattern.length &&
          this.pattern[this.pos + 1] === "'"
        ) {
          text += "'";
          this.pos += 2;
          continue;
        }

        const next = this.pos + 1 < this.pattern.length
          ? this.pattern[this.pos + 1]
          : "";

        if (next === "{" || next === "}" || next === "#") {
          this.pos += 1; // opening apostrophe
          while (this.pos < this.pattern.length) {
            const quoted = this.pattern[this.pos];
            if (quoted === "'") {
              if (
                this.pos + 1 < this.pattern.length &&
                this.pattern[this.pos + 1] === "'"
              ) {
                text += "'";
                this.pos += 2;
                continue;
              }
              this.pos += 1; // closing apostrophe
              break;
            }
            text += quoted;
            this.pos += 1;
          }
          continue;
        }

        text += "'";
        this.pos += 1;
        continue;
      }

      if (ch === "{") {
        flushText();
        nodes.push(this.parseArgument());
        continue;
      }

      if (ch === "}") {
        if (inBranch) {
          flushText();
          this.pos += 1;
          return nodes;
        }
        this.syntaxError(this.pos);
      }

      if (ch === "#") {
        flushText();
        nodes.push({ kind: "hash" });
        this.pos += 1;
        continue;
      }

      text += ch;
      this.pos += 1;
    }

    if (inBranch) {
      this.syntaxError(this.pattern.length);
    }

    flushText();
    return nodes;
  }

  private parseBranchMessage(): Node[] {
    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      this.syntaxError(this.pattern.length);
    }
    if (this.pattern[this.pos] !== "{") {
      this.syntaxError(this.pos);
    }
    this.pos += 1; // branch opening brace
    return this.parseMessage(true);
  }

  private parseArgument(): Node {
    const position = this.pos;
    this.pos += 1; // opening brace

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      this.syntaxError(this.pattern.length);
    }
    if (!isNameChar(this.pattern[this.pos])) {
      this.syntaxError(this.pos);
    }
    const name = this.parseName();

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      this.syntaxError(this.pattern.length);
    }

    if (this.pattern[this.pos] === "}") {
      this.pos += 1;
      return { kind: "simple", name, position };
    }
    if (this.pattern[this.pos] !== ",") {
      this.syntaxError(this.pos);
    }
    this.pos += 1; // first comma

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      this.syntaxError(this.pattern.length);
    }
    if (!isNameChar(this.pattern[this.pos])) {
      this.syntaxError(this.pos);
    }
    const typeStart = this.pos;
    const typeName = this.parseName();
    if (typeName !== "plural" && typeName !== "select") {
      this.syntaxError(typeStart);
    }

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      this.syntaxError(this.pattern.length);
    }
    if (this.pattern[this.pos] !== ",") {
      this.syntaxError(this.pos);
    }
    this.pos += 1; // second comma

    this.skipWhitespace();

    if (typeName === "plural") {
      let offset = 0;
      if (this.pattern.startsWith("offset:", this.pos)) {
        this.pos += "offset:".length;
        if (this.pos >= this.pattern.length) {
          this.syntaxError(this.pattern.length);
        }
        if (!isDigit(this.pattern[this.pos])) {
          this.syntaxError(this.pos);
        }
        offset = this.parseDigits();
      }

      const branches: PluralBranch[] = [];
      while (true) {
        this.skipWhitespace();
        if (this.pos >= this.pattern.length) {
          this.syntaxError(this.pattern.length);
        }
        if (this.pattern[this.pos] === "}") {
          this.pos += 1;
          break;
        }

        if (this.pattern[this.pos] === "=") {
          this.pos += 1;
          if (this.pos >= this.pattern.length) {
            this.syntaxError(this.pattern.length);
          }
          if (!isDigit(this.pattern[this.pos])) {
            this.syntaxError(this.pos);
          }
          const value = this.parseDigits();
          const nodes = this.parseBranchMessage();
          branches.push({ kind: "exact", value, nodes });
        } else if (isNameChar(this.pattern[this.pos])) {
          const key = this.parseName();
          const nodes = this.parseBranchMessage();
          branches.push({ kind: "name", name: key, nodes });
        } else {
          this.syntaxError(this.pos);
        }
      }

      return { kind: "plural", name, position, offset, branches };
    }

    // select
    const branches: SelectBranch[] = [];
    while (true) {
      this.skipWhitespace();
      if (this.pos >= this.pattern.length) {
        this.syntaxError(this.pattern.length);
      }
      if (this.pattern[this.pos] === "}") {
        this.pos += 1;
        break;
      }
      if (!isNameChar(this.pattern[this.pos])) {
        this.syntaxError(this.pos);
      }
      const key = this.parseName();
      const nodes = this.parseBranchMessage();
      branches.push({ name: key, nodes });
    }

    return { kind: "select", name, position, branches };
  }
}

function validateNodes(nodes: Node[]): void {
  for (const node of nodes) {
    if (node.kind === "plural") {
      const hasOther = node.branches.some(
        (branch) => branch.kind === "name" && branch.name === "other",
      );
      if (!hasOther) {
        throw new FormatError("MISSING_OTHER", node.position);
      }
      for (const branch of node.branches) {
        validateNodes(branch.nodes);
      }
    } else if (node.kind === "select") {
      const hasOther = node.branches.some((branch) => branch.name === "other");
      if (!hasOther) {
        throw new FormatError("MISSING_OTHER", node.position);
      }
      for (const branch of node.branches) {
        validateNodes(branch.nodes);
      }
    }
  }
}

function evaluateNodes(
  nodes: Node[],
  args: FormatArgs,
  pluralStack: number[],
  out: string[],
): void {
  for (const node of nodes) {
    switch (node.kind) {
      case "text": {
        out.push(node.value);
        break;
      }
      case "hash": {
        out.push(
          pluralStack.length > 0
            ? String(pluralStack[pluralStack.length - 1])
            : "#",
        );
        break;
      }
      case "simple": {
        if (!hasOwn(args, node.name)) {
