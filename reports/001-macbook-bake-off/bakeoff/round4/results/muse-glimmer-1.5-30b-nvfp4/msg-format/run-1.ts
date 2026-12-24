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
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type FormatArgs = Record<string, string | number>;

type PluralKey =
  | { kind: "exact"; value: number }
  | { kind: "name"; name: string };

type PluralBranch = { key: PluralKey; nodes: Node[] };
type SelectBranch = { name: string; nodes: Node[] };

type Node =
  | { kind: "text"; value: string }
  | { kind: "pound" }
  | { kind: "simple"; name: string; position: number }
  | {
    kind: "plural";
    name: string;
    position: number;
    offset: number;
    branches: PluralBranch[];
  }
  | {
    kind: "select";
    name: string;
    position: number;
    branches: SelectBranch[];
  };

type PluralContext = { value: number; offset: number };

function isNameChar(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") ||
    (ch >= "a" && ch <= "z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_";
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

class Parser {
  private pos = 0;

  constructor(private readonly pattern: string) {}

  parse(): Node[] {
    return this.parsePattern(false);
  }

  private skipWhitespace(): void {
    while (
      this.pos < this.pattern.length && isWhitespace(this.pattern[this.pos])
    ) {
      this.pos++;
    }
  }

  private parsePattern(inBranch: boolean): Node[] {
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
          // Quoted text.
          this.pos++; // opening apostrophe
          while (this.pos < this.pattern.length) {
            const quoted = this.pattern[this.pos];
            if (quoted === "'") {
              if (
                this.pos + 1 < this.pattern.length &&
                this.pattern[this.pos + 1] === "'"
              ) {
                text += "'";
                this.pos += 2;
              } else {
                this.pos++; // closing apostrophe
                break;
              }
            } else {
              text += quoted;
              this.pos++;
            }
          }
        } else {
          text += "'";
          this.pos++;
        }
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
    this.pos++; // '{'

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      throw new FormatError("SYNTAX", this.pattern.length);
    }
    if (!isNameChar(this.pattern[this.pos])) {
      throw new FormatError("SYNTAX", this.pos);
    }
    const nameStart = this.pos;
    while (
      this.pos < this.pattern.length && isNameChar(this.pattern[this.pos])
    ) {
      this.pos++;
    }
    const name = this.pattern.slice(nameStart, this.pos);

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      throw new FormatError("SYNTAX", this.pattern.length);
    }
    if (this.pattern[this.pos] === "}") {
      this.pos++;
      return { kind: "simple", name, position: start };
    }
    if (this.pattern[this.pos] !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++; // ','

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      throw new FormatError("SYNTAX", this.pattern.length);
    }
    if (!isNameChar(this.pattern[this.pos])) {
      throw new FormatError("SYNTAX", this.pos);
    }
    const typeStart = this.pos;
    while (
      this.pos < this.pattern.length && isNameChar(this.pattern[this.pos])
    ) {
      this.pos++;
    }
    const typeName = this.pattern.slice(typeStart, this.pos);
    if (typeName !== "plural" && typeName !== "select") {
      throw new FormatError("SYNTAX", typeStart);
    }

    this.skipWhitespace();
    if (this.pos >= this.pattern.length) {
      throw new FormatError("SYNTAX", this.pattern.length);
    }
    if (this.pattern[this.pos] !== ",") {
      throw new FormatError("SYNTAX", this.pos);
    }
    this.pos++; // ','

    if (typeName === "plural") {
      return this.parsePlural(start, name);
    }
    return this.parseSelect(start, name);
  }

  private parsePlural(start: number, name: string): Node {
    let offset = 0;

    this.skipWhitespace();
    if (this.pattern.startsWith("offset:", this.pos)) {
      this.pos += 7; // "offset:"
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      if (!isDigit(this.pattern[this.pos])) {
        throw new FormatError("SYNTAX", this.pos);
      }
      const digitsStart = this.pos;
      while (
        this.pos < this.pattern.length && isDigit(this.pattern[this.pos])
      ) {
        this.pos++;
      }
      offset = Number(this.pattern.slice(digitsStart, this.pos));
    }

    const branches: PluralBranch[] = [];

    while (true) {
      this.skipWhitespace();
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      if (this.pattern[this.pos] === "}") {
        this.pos++;
        break;
      }

      let key: PluralKey;
      if (this.pattern[this.pos] === "=") {
        this.pos++;
        if (this.pos >= this.pattern.length) {
          throw new FormatError("SYNTAX", this.pattern.length);
        }
        if (!isDigit(this.pattern[this.pos])) {
          throw new FormatError("SYNTAX", this.pos);
        }
        const digitsStart = this.pos;
        while (
          this.pos < this.pattern.length && isDigit(this.pattern[this.pos])
        ) {
          this.pos++;
        }
        key = {
          kind: "exact",
          value: Number(this.pattern.slice(digitsStart, this.pos)),
        };
      } else if (isNameChar(this.pattern[this.pos])) {
        const keyStart = this.pos;
        while (
          this.pos < this.pattern.length && isNameChar(this.pattern[this.pos])
        ) {
          this.pos++;
        }
        key = { kind: "name", name: this.pattern.slice(keyStart, this.pos) };
      } else {
        throw new FormatError("SYNTAX", this.pos);
      }

      this.skipWhitespace();
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      if (this.pattern[this.pos] !== "{") {
        throw new FormatError("SYNTAX", this.pos);
      }
      this.pos++; // branch '{'
      const branchNodes = this.parsePattern(true);
      branches.push({ key, nodes: branchNodes });
    }

    const hasOther = branches.some(
      (branch) => branch.key.kind === "name" && branch.key.name === "other",
    );
    if (!hasOther) {
      throw new FormatError("MISSING_OTHER", start);
    }

    return { kind: "plural", name, position: start, offset, branches };
  }

  private parseSelect(start: number, name: string): Node {
    const branches: SelectBranch[] = [];

    while (true) {
      this.skipWhitespace();
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      if (this.pattern[this.pos] === "}") {
        this.pos++;
        break;
      }
      if (!isNameChar(this.pattern[this.pos])) {
        throw new FormatError("SYNTAX", this.pos);
      }
      const keyStart = this.pos;
      while (
        this.pos < this.pattern.length && isNameChar(this.pattern[this.pos])
      ) {
        this.pos++;
      }
      const keyName = this.pattern.slice(keyStart, this.pos);

      this.skipWhitespace();
      if (this.pos >= this.pattern.length) {
        throw new FormatError("SYNTAX", this.pattern.length);
      }
      if (this.pattern[this.pos] !== "{") {
        throw new FormatError("SYNTAX", this.pos);
      }
      this.pos++; // branch '{'
      const branchNodes = this.parsePattern(true);
      branches.push({ name: keyName, nodes: branchNodes });
    }

    const hasOther = branches.some((branch) => branch.name === "other");
    if (!hasOther) {
      throw new FormatError("MISSING_OTHER", start);
    }

    return { kind: "select", name, position: start, branches };
  }
}

function evaluateNodes(
  nodes: readonly Node[],
  args: FormatArgs,
  pluralStack: PluralContext[],
): string {
  let result = "";

  for (const node of nodes) {
    switch (node.kind) {
      case "text": {
        result += node.value;
        break;
      }
      case "pound": {
        if (pluralStack.length > 0) {
          const top = pluralStack[pluralStack.length - 1];
          result += String(top.value - top.offset);
        } else {
          result += "#";
        }
        break;
      }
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

        let chosen: PluralBranch | undefined;
        for (const branch of node.branches) {
          if (branch.key.kind === "exact" && branch.key.value === value) {
            chosen = branch;
            break;
          }
        }
        if (chosen === undefined) {
          const n = value - node.offset;
          const category = n === 1 ? "one" : "other";
          chosen = node.branches.find(
            (branch) =>
              branch.key.kind === "name" && branch.key.name === category,
          );
          if (chosen === undefined && category === "one") {
            chosen = node.branches.find(
              (branch) =>
                branch.key.kind === "name" && branch.key.name === "other",
            );
          }
        }
        if (chosen !== undefined) {
          pluralStack.push({ value, offset: node.offset });
          try {
            result += evaluateNodes(chosen.nodes, args, pluralStack);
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
        const stringValue = String(args[node.name]);
        let chosen = node.branches.find((branch) => branch.name === stringValue);
        if (chosen === undefined) {
          chosen = node.branches.find((branch) => branch.name === "other");
        }
        if (chosen !== undefined) {
          result += evaluateNodes(chosen.nodes, args, pluralStack);
        }
        break;
      }
    }
  }

  return result;
}

export function format(pattern: string, args?: FormatArgs): string {
  const ast = new Parser(pattern).parse();
  const effectiveArgs: FormatArgs = args ?? {};
  return evaluateNodes(ast, effectiveArgs, []);
}
