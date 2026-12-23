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
  }
}

export type FormatArgs = Record<string, string | number>;

type Branch = {
  key: string;
  numericKey: number | null;
  nodes: Node[];
};

type Node =
  | { kind: "text"; value: string }
  | { kind: "pound" }
  | { kind: "simple"; name: string; position: number }
  | {
    kind: "plural";
    name: string;
    position: number;
    offset: number;
    branches: Branch[];
  }
  | { kind: "select"; name: string; position: number; branches: Branch[] };

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isNameChar(ch: string): boolean {
  return (
    (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_"
  );
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

class Parser {
  private pattern: string;
  private pos: number;

  constructor(pattern: string) {
    this.pattern = pattern;
    this.pos = 0;
  }

  parseTop(): Node[] {
    return this.parseSequence(false);
  }

  private syntaxError(position: number): never {
    throw new FormatError("SYNTAX", position);
  }

  private skipWhitespace(): void {
    while (
      this.pos < this.pattern.length &&
      isWhitespace(this.pattern[this.pos])
    ) {
      this.pos++;
    }
  }

  private parseName(): string {
    const start = this.pos;
    while (
      this.pos < this.pattern.length &&
      isNameChar(this.pattern[this.pos])
    ) {
      this.pos++;
    }
    return this.pattern.slice(start, this.pos);
  }

  private parseSequence(inBranch: boolean): Node[] {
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
        if (inBranch) {
          flush();
          this.pos++;
          return nodes;
        }
        this.syntaxError(this.pos);
      } else if (ch === "{") {
        flush();
        nodes.push(this.parseArgument());
      } else if (ch === "'") {
        if (
          this.pos + 1 < this.pattern.length &&
          this.pattern[this.pos + 1] === "'"
        ) {
          text += "'";
          this.pos += 2;
        } else if (
          this.pos + 1 < this.pattern.length &&
          (this.pattern[this.pos + 1] === "{" ||
            this.pattern[this.pos + 1] === "}" ||
            this.pattern[this.pos + 1] === "#")
        ) {
          this.pos++; // opening apostrophe, not printed
          while (this.pos < this.pattern.length) {
            const c = this.pattern[this.pos];
            if (c === "'") {
              if (
                this.pos + 1 < this.pattern.length &&
                this.pattern[this.pos + 1] === "'"
              ) {
                text += "'";
                this.pos += 2;
              } else {
                this.pos++; // closing apostrophe, not printed
                break;
              }
            } else {
              text += c;
              this.pos++;
            }
          }
        } else {
          text += "'";
          this.pos++;
        }
      } else if (ch === "#") {
        flush();
        nodes.push({ kind: "pound" });
        this.pos++;
      } else {
        text += ch;
        this.pos++;
      }
    }

    if (inBranch) {
      this.syntaxError(this.pattern.length);
    }
    flush();
    return nodes;
  }

  private parseArgument(): Node {
    const start = this.pos;
    this.pos++; // '{'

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
      this.pos++;
      return { kind: "simple", name, position: start };
    }
    if (this.pattern[this.pos] !== ",") {
      this.syntaxError(this.pos);
    }
    this.pos++; // ','

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      this.syntaxError(this.pattern.length);
    }
    if (!isNameChar(this.pattern[this.pos])) {
      this.syntaxError(this.pos);
    }
    const typeStart = this.pos;
    const typeWord = this.parseName();
    if (typeWord !== "plural" && typeWord !== "select") {
      this.syntaxError(typeStart);
    }

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      this.syntaxError(this.pattern.length);
    }
    if (this.pattern[this.pos] !== ",") {
      this.syntaxError(this.pos);
    }
    this.pos++; // ','

    if (typeWord === "select") {
      const branches = this.parseBranches("select");
      if (
        !branches.some((b) => b.numericKey === null && b.key === "other")
      ) {
        throw new FormatError("MISSING_OTHER", start);
      }
      return { kind: "select", name, position: start, branches };
    }

    // plural
    let offset = 0;
    this.skipWhitespace();
    if (this.pattern.startsWith("offset:", this.pos)) {
      this.pos += "offset:".length;
      if (this.pos >= this.pattern.length) {
        this.syntaxError(this.pattern.length);
      }
      if (!isDigit(this.pattern[this.pos])) {
        this.syntaxError(this.pos);
      }
      const digitStart = this.pos;
      while (
        this.pos < this.pattern.length && isDigit(this.pattern[this.pos])
      ) {
        this.pos++;
      }
      offset = Number(this.pattern.slice(digitStart, this.pos));
    }

    const branches = this.parseBranches("plural");
    if (
      !branches.some((b) => b.numericKey === null && b.key === "other")
    ) {
      throw new FormatError("MISSING_OTHER", start);
    }
    return { kind: "plural", name, position: start, offset, branches };
  }

  private parseBranches(kind: "plural" | "select"): Branch[] {
    const branches: Branch[] = [];

    for (;;) {
      this.skipWhitespace();
      if (this.pos >= this.pattern.length) {
        this.syntaxError(this.pattern.length);
      }
      if (this.pattern[this.pos] === "}") {
        this.pos++;
        break;
      }

      let key: string;
      let numericKey: number | null = null;

      if (kind === "plural" && this.pattern[this.pos] === "=") {
        this.pos++; // '='
        if (this.pos >= this.pattern.length) {
          this.syntaxError(this.pattern.length);
        }
        if (!isDigit(this.pattern[this.pos])) {
          this.syntaxError(this.pos);
        }
        const digitStart = this.pos;
        while (
          this.pos < this.pattern.length && isDigit(this.pattern[this.pos])
        ) {
          this.pos++;
        }
        const digits = this.pattern.slice(digitStart, this.pos);
        numericKey = Number(digits);
        key = `=${digits}`;
      } else if (isNameChar(this.pattern[this.pos])) {
        key = this.parseName();
      } else {
        this.syntaxError(this.pos);
      }

      this.skipWhitespace();
      if (this.pos >= this.pattern.length) {
        this.syntaxError(this.pattern.length);
      }
      if (this.pattern[this.pos] !== "{") {
        this.syntaxError(this.pos);
      }
      this.pos++; // '{' opening branch

      const nodes = this.parseSequence(true);
      branches.push({ key, numericKey, nodes });
    }

    return branches;
  }
}

type PluralContext = {
  value: number;
  offset: number;
};

function evaluateNodes(
  nodes: Node[],
  args: FormatArgs,
  pluralStack: PluralContext[],
): string {
  let out = "";

  for (const node of nodes) {
    switch (node.kind) {
      case "text": {
        out += node.value;
        break;
      }
      case "pound": {
        if (pluralStack.length === 0) {
          out += "#";
        } else {
          const top = pluralStack[pluralStack.length - 1];
          out += String(top.value - top.offset);
        }
        break;
      }
      case "simple": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        out += String(args[node.name]);
        break;
      }
      case "plural": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        const raw = args[node.name];
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
          throw new FormatError("BAD_ARG", node.position);
        }

        let chosen: Branch | undefined;
        for (const branch of node.branches) {
          if (branch.numericKey !== null && branch.numericKey === raw) {
            chosen = branch;
            break;
          }
        }

        if (chosen === undefined) {
          const n = raw - node.offset;
          const category = n === 1 ? "one" : "other";
          chosen = node.branches.find(
            (b) => b.numericKey === null && b.key === category,
          );
          if (chosen === undefined && category === "one") {
            chosen = node.branches.find(
              (b) => b.numericKey === null && b.key === "other",
            );
          }
        }

        if (chosen !== undefined) {
          pluralStack.push({ value: raw, offset: node.offset });
          try {
            out += evaluateNodes(chosen.nodes, args, pluralStack);
          } finally {
            pluralStack.pop();
          }
        }
        break;
      }
      case "select": {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.position);
        }
        const valueStr = String(args[node.name]);
        let chosen = node.branches.find(
          (b) => b.numericKey === null && b.key === valueStr,
        );
        if (chosen === undefined) {
          chosen = node.branches.find(
            (b) => b.numericKey === null && b.key === "other",
          );
        }
        if (chosen !== undefined