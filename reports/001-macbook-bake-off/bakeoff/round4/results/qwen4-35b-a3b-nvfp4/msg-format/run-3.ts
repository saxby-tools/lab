/**
 * A small message formatter, in the style of ICU MessageFormat.
 *
 *   {name}                                             simple argument
 *   {name, plural, offset:N key {msg} key {msg} ...}   plural argument
 *   {name, select, key {msg} key {msg} ...}             select argument
 *
 * Everything thrown out of `format` is a `FormatError`.
 */

export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;

  constructor(code: FormatErrorCode, position: number) {
    super(`${code} at ${position}`);
    this.name = "FormatError";
    this.code = code;
    this.position = position;
    // Keeps `instanceof FormatError` working if this class is down-levelled.
    Object.setPrototypeOf(this, FormatError.prototype);
  }
}

export type FormatArgs = Record<string, string | number>;

/* ------------------------------------------------------------------ */
/* Parse tree                                                          */
/* ------------------------------------------------------------------ */

type Part = TextPart | HashPart | SimpleArg | SelectArg | PluralArg;

interface TextPart {
  readonly kind: "text";
  readonly text: string;
}

/** A `#`: prints the value of the nearest enclosing plural, minus its offset. */
interface HashPart {
  readonly kind: "hash";
  readonly plural: PluralArg;
}

interface SimpleArg {
  readonly kind: "simple";
  readonly name: string;
  /** Index of the opening `{` of this argument. */
  readonly start: number;
}

interface SelectArg {
  readonly kind: "select";
  readonly name: string;
  readonly start: number;
  readonly branches: Map<string, Part[]>;
}

interface PluralArg {
  readonly kind: "plural";
  readonly name: string;
  readonly start: number;
  readonly offset: number;
  readonly branches: Map<string, Part[]>;
  /** Filled in while rendering, so nested `#` can read it. */
  value: number;
}

/* ------------------------------------------------------------------ */
/* Parser                                                              */
/* ------------------------------------------------------------------ */

const NAME = /^[A-Za-z0-9_]/;
const DIGIT = /^[0-9]/;

class Parser {
  /** Position of the first argument that has no `other` branch, if any. */
  missingOther: number | null = null;

  private readonly src: string;
  private readonly end: number;
  private pos = 0;

  constructor(src: string) {
    this.src = src;
    this.end = src.length;
  }

  /** Parses the whole pattern. Throws `FormatError` on a malformed pattern. */
  parse(): Part[] {
    return this.parseParts(false, null);
  }

  /* -- low level helpers -- */

  private syntax(position = this.pos): never {
    throw new FormatError("SYNTAX", position < this.end ? position : this.end);
  }

  private isSpace(ch: string): boolean {
    return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
  }

  private skipSpace(): void {
    while (this.pos < this.end && this.isSpace(this.src[this.pos])) this.pos++;
  }

  /** Reads a name token, or reports SYNTAX where the name should be. */
  private readName(): string {
    const start = this.pos;
    while (this.pos < this.end && NAME.test(this.src[this.pos])) this.pos++;
    if (this.pos === start) this.syntax();
    return this.src.slice(start, this.pos);
  }

  /** Consumes one character, or reports SYNTAX at the current position. */
  private expect(ch: string): void {
    if (this.pos >= this.end || this.src[this.pos] !== ch) this.syntax();
    this.pos++;
  }

  /* -- patterns: text, quoted text, `#` and arguments -- */

  private parseParts(inBranch: boolean, plural: PluralArg | null): Part[] {
    const parts: Part[] = [];
    let text = "";

    const flush = (): void => {
      if (text !== "") {
        parts.push({ kind: "text", text });
        text = "";
      }
    };

    while (this.pos < this.end) {
      const ch = this.src[this.pos];

      if (ch === "'") {
        const next = this.pos + 1 < this.end ? this.src[this.pos + 1] : "";
        if (next === "'") {
          // An apostrophe pair is one apostrophe, also inside quoted text.
          text += "'";
          this.pos += 2;
          continue;
        }
        if (next === "{" || next === "}" || next === "#") {
          // Quoted text: braces and `#` mean nothing in it.
          this.pos++;
          while (this.pos < this.end) {
            const inner = this.src[this.pos];
            if (inner !== "'") {
              text += inner;
              this.pos++;
              continue;
            }
            if (this.pos + 1 < this.end && this.src[this.pos + 1] === "'") {
              text += "'";
              this.pos += 2;
              continue;
            }
            this.pos++; // the closing apostrophe
            break;
          }
          continue;
        }
        // Any other apostrophe is ordinary text.
        text += "'";
        this.pos++;
        continue;
      }

      if (ch === "}") {
        if (!inBranch) this.syntax();
        this.pos++;
        flush();
        return parts;
      }

      if (ch === "{") {
        flush();
        const start = this.pos;
        this.pos++;
        parts.push(this.parseArgument(start, plural));
        continue;
      }

      if (ch === "#" && plural !== null) {
        flush();
        parts.push({ kind: "hash", plural });
        this.pos++;
        continue;
      }

      text += ch;
      this.pos++;
    }

    flush();
    if (inBranch) this.syntax();
    return parts;
  }

  /* -- arguments -- */

  private parseArgument(start: number, plural: PluralArg | null): Part {
    this.skipSpace();
    const name = this.readName();
    this.skipSpace();

    if (this.pos >= this.end) this.syntax();

    if (this.src[this.pos] === "}") {
      this.pos++;
      return { kind: "simple", name, start };
    }
    if (this.src[this.pos] !== ",") this.syntax();
    this.pos++;

    this.skipSpace();
    const typeStart = this.pos;
    const type = this.readName();
    if (type !== "plural" && type !== "select") this.syntax(typeStart);

    this.skipSpace();
    this.expect(",");
    this.skipSpace();

    const branches = new Map<string, Part[]>();
    let offset = 0;
    let node: PluralArg | SelectArg;

    if (type === "plural") {
      // The optional `offset:N` clause, read as one token.
      if (this.src.startsWith("offset:", this.pos)) {
        const digits = this.pos + "offset:".length;
        let stop = digits;
        while (stop < this.end && DIGIT.test(this.src[stop])) stop++;
        if (stop > digits) {
          offset = Number(this.src.slice(digits, stop));
          this.pos = stop;
        }
      }
      node = { kind: "plural", name, start, offset, branches, value: 0 };
    } else {
      node = { kind: "select", name, start, branches };
    }

    for (;;) {
      this.skipSpace();
      if (this.pos >= this.end) this.syntax();
      if (this.src[this.pos] === "}") {
        this.pos++;
        break;
      }

      let key: string;
      if (this.src[this.pos] === "=") {
        if (type !== "plural") this.syntax(); // a select key is a name
        this.pos++;
        const digits = this.pos;
        while (this.pos < this.end && DIGIT.test(this.src[this.pos])) this.pos++;
        if (this.pos === digits) this.syntax();
        key = this.src.slice(digits - 1, this.pos); // `=N`
      } else {
        key = this.readName();
      }

      this.skipSpace();
      this.expect("{");

      const body = this.parseParts(true, node.kind === "plural" ? node : plural);
      if (!branches.has(key)) branches.set(key, body); // first key wins
    }

    if (!branches.has("other") && this.missingOther === null) {
      this.missingOther = start;
    }
    return node;
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function lookup(
  args: FormatArgs,
  name: string,
  start: number,
): string | number {
  if (!Object.prototype.hasOwnProperty.call(args, name)) {
    throw new FormatError("MISSING_ARG", start);
  }
  return args[name];
}

/** The `=N` key equal to `value`, if the argument has one. */
function exactKey(node: PluralArg, value: number): string | undefined {
  for (const key of node.branches.keys()) {
    if (key.startsWith("=") && Number(key.slice(1)) === value) return key;
  }
  return undefined;
}

function render(parts: Part[], args: FormatArgs): string {
  let out = "";

  for (const part of parts) {
    switch (part.kind) {
      case "text":
        out += part.text;
        break;

      case "hash":
        out += String(part.plural.value - part.plural.offset);
        break;

      case "simple":
        out += String(lookup(args, part.name, part.start));
        break;

      case "select": {
        const value = String(lookup(args, part.name, part.start));
        const branch = part.branches.get(value) ?? part.branches.get("other");
        if (branch !== undefined) out += render(branch, args);
        break;
      }

      case "plural": {
        const raw = lookup(args, part.name, part.start);
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
          throw new FormatError("BAD_ARG", part.start);
        }
        part.value = raw;

        const key =
          exactKey(part, raw) ??
          (raw - part.offset === 1 && part.branches.has("one")
            ? "one"
            : "other");

        const branch = part.branches.get(key);
        if (branch !== undefined) out += render(branch, args);
        break;
      }
    }
  }

  return out;
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

export function format(pattern: string, args?: FormatArgs): string {
  const parser = new Parser(pattern);
  const parts = parser.parse(); // whole pattern is checked first

  if (parser.missingOther !== null) {
    throw new FormatError("MISSING_OTHER", parser.missingOther);
  }

  return render(parts, args ?? {});
}
