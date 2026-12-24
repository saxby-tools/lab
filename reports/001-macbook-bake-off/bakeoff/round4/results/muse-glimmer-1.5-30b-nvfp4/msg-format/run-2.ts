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

type BranchKey =
  | { type: "name"; value: string }
  | { type: "exact"; value: number };

interface Branch {
  key: BranchKey;
  nodes: Node[];
}

type TextNode = { kind: "text"; value: string };
type HashNode = { kind: "hash" };
type SimpleNode = { kind: "simple"; name: string; position: number };
type PluralNode = {
  kind: "plural";
  name: string;
  position: number;
  offset: number;
  branches: Branch[];
};
type SelectNode = {
  kind: "select";
  name: string;
  position: number;
  branches: Branch[];
};

type Node = TextNode | HashNode | SimpleNode | PluralNode | SelectNode;

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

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

class Parser {
  private pos = 0;
  private readonly pattern: string;
  private readonly length: number;

  constructor(pattern: string) {
    this.pattern = pattern;
    this.length = pattern.length;
  }

  parse(): Node[] {
    return this.parseSequence(false);
  }

  private skipWs(): void {
    while (this.pos < this.length && isWhitespace(this.pattern[this.pos])) {
      this.pos++;
    }
  }

  private parseName(): string {
    const start = this.pos;
    while (this.pos < this.length && isNameChar(this.pattern[this.pos])) {
      this.pos++;
    }
    return this.pattern.slice(start, this.pos);
  }

  private expectChar(ch: string): void {
    if (this.pos >= this.length) {
      throw new FormatError("SYNTAX", this.length);
    }
    if (this.pattern[this.pos] !== ch) {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++;
  }

  private parseSequence(inBranch: boolean): Node[] {
    const nodes: Node[] = [];
    let text = "";

    const flushText = (): void => {
      if (text.length > 0) {
        nodes.push({ kind: "text", value: text });
        text = "";
      }
    };

    while (this.pos < this.length) {
      const ch = this.pattern[this.pos];

      if (ch === "'") {
        // Rule 1: '' -> '
        if (
          this.pos + 1 < this.length &&
          this.pattern[this.pos + 1] === "'"
        ) {
          text += "'";
          this.pos += 2;
          continue;
        }
        // Rule 2: ' followed by {, } or # starts quoted text.
        if (
          this.pos + 1 < this.length &&
          (this.pattern[this.pos + 1] === "{" ||
            this.pattern[this.pos + 1] === "}" ||
            this.pattern[this.pos + 1] === "#")
        ) {
          this.pos++; // opening apostrophe
          while (this.pos < this.length) {
            const qch = this.pattern[this.pos];
            if (qch === "'") {
              if (
                this.pos + 1 < this.length &&
                this.pattern[this.pos + 1] === "'"
              ) {
                text += "'";
                this.pos += 2;
                continue;
              }
              this.pos++; // closing apostrophe
              break;
            }
            text += qch;
            this.pos++;
          }
          continue;
        }
        // Rule 3: ordinary apostrophe.
        text += "'";
        this.pos++;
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
          this.pos++;
          return nodes;
        }
        throw new FormatError("SYNTAX", this.pos);
      }

      if (ch === "#") {
        flushText();
        nodes.push({ kind: "hash" });
        this.pos++;
        continue;
      }

      text += ch;
      this.pos++;
    }

    if (inBranch) {
      throw new FormatError("SYNTAX", this.length);
    }
    flushText();
    return nodes;
  }

  private parseArgument(): Node {
    const start = this.pos;
    this.pos++; // '{'
    this.skipWs();

    if (this.pos >= this.length) {
      throw new FormatError("SYNTAX", this.length);
    }
    if (!isNameChar(this.pattern[this.pos])) {
      throw new FormatError("SYNTAX", this.pos);
    }
    const name = this.parseName();

    this.skipWs();
    if (this.pos >= this.length) {
      throw new FormatError("SYNTAX", this.length);
    }
    if (this.pattern[this.pos] === "}") {
      this.pos++;
      return { kind: "simple", name, position: start };
    }
    if (this.pattern[this.pos] !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++; // first ','

    this.skipWs();
    if (this.pos >= this.length) {
      throw new FormatError("SYNTAX", this.length);
    }
    if (!isNameChar(this.pattern[this.pos])) {
      throw new FormatError("SYNTAX", this.pos);
    }
    const typeStart = this.pos;
    const typeName = this.parseName();
    if (typeName !== "plural" && typeName !== "select") {
      throw new FormatError("SYNTAX", typeStart);
    }

    this.skipWs();
    if (this.pos >= this.length) {
      throw new FormatError("SYNTAX", this.length);
    }
    if (this.pattern[this.pos] !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++; // second ','

    if (typeName === "select") {
      return this.parseSelect(start, name);
    }
    return this.parsePlural(start, name);
  }

  private parseSelect(start: number, name: string): Node {
    const branches: Branch[] = [];

    while (true) {
      this.skipWs();
      if (this.pos >= this.length) {
        throw new FormatError("SYNTAX", this.length);
      }
      if (this.pattern[this.pos] === "}") {
        this.pos++;
        break;
      }
      if (!isNameChar(this.pattern[this.pos])) {
        throw new FormatError("SYNTAX", this.pos);
      }
      const key = this.parseName();

      this.skipWs();
      if (this.pos >= this.length) {
        throw new FormatError("SYNTAX", this.length);
      }
      if (this.pattern[this.pos] !== "{") {
        throw new FormatError("SYNTAX", this.pos);
      }
      this.pos++; // branch '{'
      const branchNodes = this.parseSequence(true);
      branches.push({ key: { type: "name", value: key }, nodes: branchNodes });
    }

    if (
      !branches.some(
        (b) => b.key.type === "name" && b.key.value === "other",
      )
    ) {
      throw new FormatError("MISSING_OTHER", start);
    }
    return { kind: "select", name, position: start, branches };
  }

  private parsePlural(start: number, name: string): Node {
    let offset = 0;

    this.skipWs();
    if (this.pattern.startsWith("offset:", this.pos)) {
      this.pos += "offset:".length;
      if (this.pos >= this.length) {
        throw new FormatError("SYNTAX", this.length);
      }
      if (!isDigit(this.pattern[this.pos])) {
        throw new FormatError("SYNTAX", this.pos);
      }
      const digitsStart = this.pos;
      while (this.pos < this.length && isDigit(this.pattern[this.pos])) {
        this.pos++;
      }
      offset = Number(this.pattern.slice(digitsStart, this.pos));
    }

    const branches: Branch[] = [];

    while (true) {
      this.skipWs();
      if (this.pos >= this.length) {
        throw new FormatError("SYNTAX", this.length);
      }
      if (this.pattern[this.pos] === "}") {
        this.pos++;
        break;
      }

      let key: BranchKey;
      if (this.pattern[this.pos] === "=") {
        this.pos++; // '='
        if (this.pos >= this.length) {
          throw new FormatError("SYNTAX", this.length);
        }
        if (!isDigit(this.pattern[this.pos])) {
          throw new FormatError("SYNTAX", this.pos);
        }
        const digitsStart = this.pos;
        while (this.pos < this.length && isDigit(this.pattern[this.pos])) {
          this.pos++;
        }
        key = { type: "exact", value: Number(this.pattern.slice(digitsStart, this.pos)) };
      } else if (isNameChar(this.pattern[this.pos])) {
        key = { type: "name", value: this.parseName() };
      } else {
        throw new FormatError("SYNTAX", this.pos);
      }

      this.skipWs();
      if (this.pos >= this.length) {
        throw new FormatError("SYNTAX", this.length);
      }
      if (this.pattern[this.pos] !== "{") {
        throw new FormatError("SYNTAX", this.pos);
      }
      this.pos++; // branch '{'
      const branchNodes = this.parseSequence(true);
      branches.push({ key, nodes: branchNodes });
    }

    if (
      !branches.some(
        (b) => b.key.type === "name" && b.key.value === "other",
      )
    ) {
      throw new FormatError("MISSING_OTHER", start);
    }
    return { kind: "plural", name, position: start, offset, branches };
  }
}

function evaluateNodes(
  nodes: Node[],
  args: FormatArgs,
  pluralStack: { value: number; offset: number }[],
): string {
  let result = "";

  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        result += node.value;
        break;

      case "hash":
        if (pluralStack.length > 0) {
          const top = pluralStack[pluralStack.length - 1];
          result += String(top.value - top.offset);
        } else {
          result += "#";
        }
        break;

      case "simple": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        result += String(args[node.name]);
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
          if (branch.key.type === "exact" && branch.key.value === value) {
            chosen = branch;
            break;
          }
        }

        if (!chosen) {
          const n = value - node.offset;
          const category = n === 1 ? "one" : "other";
          chosen = node.branches.find(
            (b) => b.key.type === "name" && b.key.value === category,
          );
          if (!chosen && category === "one") {
            chosen = node.branches.find(
              (b) => b.key.type === "name" && b.key.value === "other",
            );
          }
        }

        if (!chosen) {
          // Unreachable: MISSING_OTHER was checked during parsing.
          throw new FormatError("MISSING_OTHER", node.position);
        }

        pluralStack.push({ value, offset: node.offset });
        try {
          result += evaluateNodes(chosen.nodes, args, pluralStack);
        } finally {
          pluralStack.pop();
        }
        break;
      }

      case "select": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        const stringValue = String(args[node.name]);
        let chosen = node.branches.find(
          (b) => b.key.type === "name" && b.key.value === stringValue,
        );
        if (!chosen) {
          chosen = node.branches.find(
            (b) => b.key.type === "name" && b.key.value === "other",
          );
        }
        if (!chosen) {
          // Unreachable: MISSING_OTHER was checked during parsing.
          throw new FormatError("MISSING_OTHER", node.position);
        }
        result += evaluateNodes(chosen.nodes, args, pluralStack);
        break;
      }
    }
  }

  return result;
}

export function format(pattern: string, args?: FormatArgs): string {
  const parser = new Parser(pattern);
  const nodes = parser.parse();
  const effectiveArgs: FormatArgs = args ?? {};
  return evaluateNodes(nodes, effectiveArgs, []);
}
