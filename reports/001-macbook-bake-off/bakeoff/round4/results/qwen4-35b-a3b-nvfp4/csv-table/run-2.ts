/**
 * CSV reading and writing for the import/export screen.
 *
 * The reader is strict and never guesses: it trims nothing, keeps every
 * character that is data, and reports malformed input through a `CsvError`
 * carrying the 1-based `line` and `column` of the offending character. The
 * writer quotes the smallest set of fields it can get away with, so that
 * parsing its output gives the original rows back.
 *
 * @module
 */

/** Byte order mark; only ever dropped from the first character of the input. */
const BOM = "\uFEFF";

/** Delimiter used when the caller does not name one. */
const DEFAULT_DELIMITER = ",";

/** Characters that may never serve as the delimiter. */
const RESERVED_DELIMITERS = new Set(['"', "\r", "\n", BOM]);

/** Raised for malformed CSV text; `line` and `column` are 1-based. */
export class CsvError extends Error {
  /** 1-based number of the line holding the offending character. */
  line: number;
  /** 1-based offset of the offending character within its line. */
  column: number;

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "CsvError";
    this.line = line;
    this.column = column;
  }
}

export interface ParseOptions {
  /** Single-character field separator. Defaults to `","`. */
  delimiter?: string;
  /** Treat the first record as field names and return objects. Defaults to `false`. */
  header?: boolean;
}

export interface WriteOptions {
  /** Single-character field separator. Defaults to `","`. */
  delimiter?: string;
  /** Terminator written after every row, the last one included. Defaults to `"\n"`. */
  newline?: "\n" | "\r\n";
}

/** A record plus the offset it starts at, so errors can point at it. */
interface LocatedRecord {
  fields: string[];
  start: number;
}

/** Parse `text` into records keyed by the header names. */
export function parseCsv(
  text: string,
  options: ParseOptions & { header: true },
): Record<string, string>[];
/** Parse `text` into records of fields. */
export function parseCsv(text: string, options?: ParseOptions): string[][];
export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const source = stripBom(text);
  const located = readRecords(source, requireDelimiter(options?.delimiter));

  if (options?.header !== true) {
    return assertUniformWidth(source, located).map((record) => record.fields);
  }

  const [header, ...body] = assertUniformWidth(source, located);
  if (header === undefined) return [];

  const names = headerNames(source, header);
  return body.map((record) => {
    const row: Record<string, string> = {};
    for (let f = 0; f < names.length; f += 1) {
      setField(row, names[f], record.fields[f]);
    }
    return row;
  });
}

/** Serialise `rows`; every row, including the last, is terminated. */
export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = requireDelimiter(options?.delimiter);
  const newline = options?.newline ?? "\n";
  const written: string[] = [];

  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("Cannot write a row with no fields");
    }
    // `""` keeps a lone empty field from being read back as a blank line.
    written.push(row.length === 1 && row[0] === ""
      ? `""${newline}`
      : writeRow(row, delimiter, newline));
  }

  return written.join("");
}

function writeRow(row: string[], delimiter: string, newline: string): string {
  let line = "";
  for (let f = 0; f < row.length; f += 1) {
    if (f > 0) line += delimiter;
    line += writeField(row[f], delimiter);
  }
  return line + newline;
}

function writeField(field: string, delimiter: string): string {
  if (!needsQuoting(field, delimiter)) return field;
  return `"${field.replaceAll('"', '""')}"`;
}

function needsQuoting(field: string, delimiter: string): boolean {
  if (field.length === 0) return false;
  return field.startsWith(BOM) || field.includes(delimiter) ||
    field.includes('"') || field.includes("\r") || field.includes("\n");
}

/** Split `text` into records, keeping the offset each one starts at. */
function readRecords(text: string, delimiter: string): LocatedRecord[] {
  const length = text.length;
  const records: LocatedRecord[] = [];
  let at = 0;

  while (at < length) {
    // A line with no characters at all is not a record, wherever it appears.
    if (text[at] === "\n") {
      at += 1;
      continue;
    }
    if (text[at] === "\r" && text[at + 1] === "\n") {
      at += 2;
      continue;
    }

    const start = at;
    const fields: string[] = [];

    for (;;) {
      if (at >= length) {
        // A delimiter immediately before the end of the text opened a final,
        // empty field: "a," has two fields.
        fields.push("");
        break;
      }

      if (text[at] === '"') {
        const open = at;
        const chunks: string[] = [];
        let from = open + 1;
        let cursor = from;
        let closed = false;

        while (cursor < length) {
          if (text[cursor] !== '"') {
            cursor += 1;
            continue;
          }
          if (text[cursor + 1] === '"') {
            chunks.push(text.slice(from, cursor), '"');
            cursor += 2;
            from = cursor;
            continue;
          }
          chunks.push(text.slice(from, cursor));
          cursor += 1;
          closed = true;
          break;
        }

        if (!closed) {
          fail(text, open, "Quoted field is never closed");
        }

        const value = chunks.join("");
        at = cursor;

        if (at >= length) {
          fields.push(value);
          break;
        }
        const next = text[at];
        if (next === delimiter) {
          fields.push(value);
          at += 1;
          continue;
        }
        if (next === "\n") {
          fields.push(value);
          at += 1;
          break;
        }
        if (next === "\r" && text[at + 1] === "\n") {
          fields.push(value);
          at += 2;
          break;
        }
        fail(text, at, `Unexpected ${JSON.stringify(next)} after a closing quote`);
      }

      // An unquoted field runs to the delimiter, the record end or the end of
      // the text; a `\r` not followed by `\n` is data. A quote inside such a
      // field cannot be represented.
      let cursor = at;
      while (cursor < length) {
        const char = text[cursor];
        if (char === '"') {
          fail(
            text,
            cursor,
            `Unexpected ${JSON.stringify(char)} inside an unquoted field`,
          );
        }
        if (char === delimiter || char === "\n") break;
        if (char === "\r" && text[cursor + 1] === "\n") break;
        cursor += 1;
      }

      fields.push(text.slice(at, cursor));
      at = cursor;
      if (at >= length) break;
      if (text[at] !== delimiter) break; // record end
      at += 1;
    }

    records.push({ fields, start });
  }

  return records;
}

/** Every record must hold as many fields as the first one. */
function assertUniformWidth(
  text: string,
  records: LocatedRecord[],
): LocatedRecord[] {
  const expected = records.length > 0 ? records[0].fields.length : 0;
  for (const record of records) {
    if (record.fields.length !== expected) {
      fail(
        text,
        record.start,
        `Record holds ${record.fields.length} field(s), expected ${expected}`,
      );
    }
  }
  return records;
}

function headerNames(text: string, header: LocatedRecord): string[] {
  const seen = new Set<string>();
  for (const name of header.fields) {
    if (seen.has(name)) {
      fail(text, header.start, `Duplicate header name ${JSON.stringify(name)}`);
    }
    seen.add(name);
  }
  return header.fields.slice();
}

function requireDelimiter(delimiter: string | undefined): string {
  if (delimiter === undefined) return DEFAULT_DELIMITER;
  if (delimiter.length !== 1 || RESERVED_DELIMITERS.has(delimiter)) {
    throw new RangeError(
      "Invalid delimiter: expected one character other than a quote, CR, LF or U+FEFF",
    );
  }
  return delimiter;
}

function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text;
}

/** 1-based line and column of `index`, counting newlines anywhere. */
function locate(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let at = 0; at < index; at += 1) {
    if (text[at] === "\n") {
      line += 1;
      lineStart = at + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

function fail(text: string, index: number, message: string): never {
  const { line, column } = locate(text, index);
  throw new CsvError(`${message} (line ${line}, column ${column})`, line, column);
}

/** Assign a field without letting `__proto__` reach the prototype setter. */
function setField(
  target: Record<string, string>,
  name: string,
  value: string,
): void {
  if (name === "__proto__") {
    Object.defineProperty(target, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return;
  }
  target[name] = value;
}
