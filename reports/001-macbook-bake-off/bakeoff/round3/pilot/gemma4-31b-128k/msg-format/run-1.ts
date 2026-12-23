export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;
  constructor(code: FormatErrorCode, position: number) {
    super(`${code} error at position ${position}`);
    this.code = code;
    this.position = position;
  }
}

export type FormatArgs = Record<string, string | number>;

type Node =
  | { type: "text"; value: string }
  | { type: "hash" }
  | { type: "simple"; name: string; pos: number }
  | { type: "select"; name: string; pos: number; branches: Map<string, Node[]> }
  | { type: "plural"; name: string; pos: number; offset: number; branches: Map<string, Node[]> };

function format(pattern: string, args: FormatArgs = {}): string {
  let pos = 0;

  function skipWhitespace() {
    while (pos < pattern.length && /\s/.test(pattern[pos])) {
      pos++;
    }
  }

  function readName(): string {
    const start = pos;
    while (pos < pattern.length && /[a-zA-Z0-9_]/.test(pattern[pos])) {
      pos++;
    }
    if (start === pos) throw new FormatError("SYNTAX", pos);
    return pattern.slice(start, pos);
  }

  function readPluralKey(): string {
    if (pos < pattern.length && pattern[pos] === "=") {
      pos++;
      const start = pos;
      while (pos < pattern.length && /[0-9]/.test(pattern[pos])) {
        pos++;
      }
      if (start === pos) throw new FormatError("SYNTAX", pos);
      return pattern.slice(start, pos);
    }
    return readName();
  }

  function parse(endChar?: string): Node[] {
    const nodes: Node[] = [];

    while (pos < pattern.length && pattern[pos] !== endChar) {
      const char = pattern[pos];

      if (char === "'") {
        if (pos + 1 < pattern.length && pattern[pos + 1] === "'") {
          nodes.push({ type: "text", value: "'" });
          pos += 2;
        } else if (pos + 1 < pattern.length && ["{", "}", "#"].includes(pattern[pos + 1])) {
          pos++; // skip opening '
          let content = "";
          while (pos < pattern.length) {
            if (pattern[pos] === "'") {
              if (pos + 1 < pattern.length && pattern[pos + 1] === "'") {
                content += "'";
                pos += 2;
              } else {
                pos++; // skip closing '
                break;
              }
            } else {
              content += pattern[pos];
              pos++;
            }
          }
          nodes.push({ type: "text", value: content });
        } else {
          nodes.push({ type: "text", value: "'" });
          pos++;
        }
      } else if (char === "{") {
        const startPos = pos;
        pos++; // skip {
        const name = readName();
        const argPos = startPos;

        if (pos >= pattern.length || (pattern[pos] !== "}" && pattern[pos] !== ",")) {
          throw new FormatError("SYNTAX", pos);
        }

        if (pattern[pos] === "}") {
          pos++;
          nodes.push({ type: "simple", name, pos: argPos });
        } else {
          pos++; // skip ,
          skipWhitespace();
          const typeStart = pos;
          const type = readName();
          if (type !== "plural" && type !== "select") {
            throw new FormatError("SYNTAX", typeStart);
          }

          if (pos >= pattern.length || pattern[pos] !== ",") {
            throw new FormatError("SYNTAX", pos);
          }
          pos++; // skip ,
          skipWhitespace();

          if (type === "plural") {
            let offset = 0;
            if (pos + 7 <= pattern.length && pattern.slice(pos, pos + 7) === "offset:") {
              pos += 7;
              const start = pos;
              while (pos < pattern.length && /[0-9]/.test(pattern[pos])) pos++;
              if (start === pos) throw new FormatError("SYNTAX", pos);
              offset = parseInt(pattern.slice(start, pos), 10);
              skipWhitespace();
            }

            const branches = new Map<string, Node[]>();
            while (pos < pattern.length && pattern[pos] !== "}") {
              const key = readPluralKey();
              skipWhitespace();
              if (pos >= pattern.length || pattern[pos] !== "{") throw new FormatError("SYNTAX", pos);
              pos++;
              const branchNodes = parse("}");
              if (pos >= pattern.length || pattern[pos] !== "}") throw new FormatError("SYNTAX", pos);
              pos++;
              if (!branches.has(key)) branches.set(key, branchNodes);
              skipWhitespace();
            }
            if (pos >= pattern.length) throw new FormatError("SYNTAX", pos);
            pos++;
            if (!branches.has("other")) throw new FormatError("MISSING_OTHER", argPos);
            nodes.push({ type: "plural", name, pos: argPos, offset, branches });
          } else {
            const branches = new Map<string, Node[]>();
            while (pos < pattern.length && pattern[pos] !== "}") {
              const key = readName();
              skipWhitespace();
              if (pos >= pattern.length || pattern[pos] !== "{") throw new FormatError("SYNTAX", pos);
              pos++;
              const branchNodes = parse("}");
              if (pos >= pattern.length || pattern[pos] !== "}") throw new FormatError("SYNTAX", pos);
              pos++;
              if (!branches.has(key)) branches.set(key, branchNodes);
              skipWhitespace();
            }
            if (pos >= pattern.length) throw new FormatError("SYNTAX", pos);
            pos++;
            if (!branches.has("other")) throw new FormatError("MISSING_OTHER", argPos);
            nodes.push({ type: "select", name, pos: argPos, branches });
          }
        }
      } else if (char === "}") {
        throw new FormatError("SYNTAX", pos);
      } else if (char === "#") {
        nodes.push({ type: "hash" });
        pos++;
      } else {
        nodes.push({ type: "text", value: char });
        pos++;
      }
    }

    return nodes;
  }

  const ast = parse();
  if (pos < pattern.length) throw new FormatError("SYNTAX", pos);

  function evaluate(nodes: Node[], pluralValue: number | null): string {
    let result = "";
    for (const node of nodes) {
      if (node.type === "text") {
        result += node.value;
      } else if (node.type === "hash") {
        result += pluralValue !== null ? String(pluralValue) : "#";
      } else if (node.type === "simple") {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        result += String(args[node.name]);
      } else if (node.type === "select") {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        const val = String(args[node.name]);
        const branch = node.branches.get(val) || node.branches.get("other")!;
        result += evaluate(branch, pluralValue);
      } else if (node.type === "plural") {
        if (!Object.prototype.hasOwnProperty.call(args, node.name)) {
          throw new FormatError("MISSING_ARG", node.pos);
        }
        const val = args[node.name];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new FormatError("BAD_ARG", node.pos);
        }

        let chosenBranch;
        const exactKey = `=${val}`;
        if (node.branches.has(exactKey)) {
          chosenBranch = node.branches.get(exactKey)!;
        } else {
          const n = val - node.offset;
          const category = n === 1 ? "one" : "other";
          chosenBranch = node.branches.get(category) || node.branches.get("other")!;
        }
        result += evaluate(chosenBranch, val - node.offset);
      }
    }
    return result;
  }

  return evaluate(ast, null);
}

export { format, FormatError, FormatErrorCode, FormatArgs };
