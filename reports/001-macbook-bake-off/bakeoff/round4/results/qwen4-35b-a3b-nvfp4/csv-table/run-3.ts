/**
 * CSV reading and writing for the import/export screen.
 *
 * The dialect is small and strict:
 *
 * - a record ends at `\n`, at `\r\n` or at the end of the text, and the
 *   delimiter separates the fields of a record;
 * - a `\r` that is not followed by `\n` is ordinary data;
 * - a field whose first character is `"` is quoted: delimiters, `\r` and `\n`
 *   inside it are data, `""` stands for one `"`, and only a delimiter, a record
 *   end or the end of the text may follow the closing quote;
 * - nothing is trimmed, so spaces are data;
 * - a blank line (a line with no characters at all) is not a record and is
 *   skipped wherever it is;
 * - one leading U+FEFF is a byte order mark and is dropped, any other one is
 *   data.
 *
 * {@linkcode parseCsv} reports bad text with a {@linkcode CsvError} that points
 * at one exact position, and {@linkcode toCsv} writes rows that parse back to
 * themselves.
 */

/** Byte order mark. */
const BOM = "\uFEFF";
/** The quote character. It can never be a delimiter. */
const QUOTE = '"';

/** Character codes of the control characters the scanner has to recognise. */
const LF = 0x0a;
const CR = 0x0d;
const DQUOTE = 0x22;

/** Thrown for text that cannot be read. Points at one position in the text. */
export class CsvError extends Error {
  /** Line of the offending character, counted from 1. */
  line: number;
  /** Column of the offending character, counted from 1. */
  column: number;

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "CsvError";
    this.line = line;
    this.column = column;
  }
}

export interface ParseOptions {
  /**
   * Field separator. Must be one character other than `"`, `\r`, `\n` or
   * U+FEFF. Defaults to `","`.
   */
  delimiter?: string;
  /**
   * Take the first record as the field names and return one object per record
   * instead of one array per record. Defaults to `false`.
   */
  header?: boolean;
}

export interface WriteOptions {
  /** Field separator. Same rules as {@linkcode ParseOptions.delimiter}. */
  delimiter?: string;
  /** Written after every row, the last one included. Defaults to `"\n"`. */
  newline?: "\n" | "\r\n";
}

/** Reads `text` into one array per record. */
export function parseCsv(
  text: string,
  options: ParseOptions & { header: true },
): Record<string, string>[];
/** Reads `text` into one array of fields per record. */
export function parseCsv(
  text: string,
  options?: ParseOptions & { header?: false },
): string[][];
/** Reads `text` into records or into records keyed by the header record. */
export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[];
export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delimiter = delimiterOf(options?.delimiter);
  // A leading byte order mark is dropped before anything else is counted.
  const body = text.startsWith(BOM) ? text.slice(1) : text;
  const { records, first } = scan(body, delimiter);

  if (!options?.header || first === null) {
    return records.map((record) => record.fields);
  }

  // The header record holds the names; two equal names cannot be mapped.
  const names = first.fields;
  const seen = new Set<string>();
  let duplicate: string | undefined;
  for (const name of names) {
    if (seen.has(name)) {
      duplicate = name;
      break;
    }
    seen.add(name);
  }
  if (duplicate !== undefined) {
    const at = positionOf(body, first.start);
    throw new CsvError(
      `Duplicate header field ${JSON.stringify(duplicate)}`,
      at.line,
      at.column,
    );
  }

  const rows: Record<string, string>[] = [];
  let isHeader = true;
  for (const record of records) {
    if (isHeader) {
      isHeader = false;
      continue;
    }
    // Every record has the width of the first one, so every name gets a value.
    const row: Record<string, string> = {};
    const values = record.fields;
    for (const [index, name] of names.entries()) {
      row[name] = values[index] ?? "";
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Writes `rows`, one row per line, each line ended by `newline`.
 *
 * `parseCsv(toCsv(rows, options), options)` gives `rows` back.
 */
export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = delimiterOf(options?.delimiter);
  const newline = newlineOf(options?.newline);
  let text = "";
  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("CSV row must hold at least one field");
    }
    // One empty field would be written as a blank line, which reads back as no
    // record at all, so it goes out quoted.
    if (row.length === 1 && row[0] === "") {
      text += QUOTE + QUOTE + newline;
      continue;
    }
    const fields: string[] = [];
    for (const field of row) {
      fields.push(fieldOf(field, delimiter));
    }
    text += fields.join(delimiter) + newline;
  }
  return text;
}

/* ------------------------------------------------------------------ reading */

interface RawRecord {
  /** The fields of the record, in order. */
  fields: string[];
  /** Index of the record's first character, counted in the BOM-free text. */
  start: number;
  /** Index just past the terminator of the record. */
  next: number;
}

interface Scan {
  /** Every record, in the order they were read. */
  records: RawRecord[];
  /** The first record, or `null` when the text holds no record at all. */
  first: RawRecord | null;
}

function scan(text: string, delimiter: string): Scan {
  const records: RawRecord[] = [];
  let first: RawRecord | null = null;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    // A line with no characters at all is not a record.
    if (code === LF) {
      index++;
      continue;
    }
    if (code === CR && text.charCodeAt(index + 1) === LF) {
      index += 2;
      continue;
    }
    const record = readRecord(text, delimiter, index);
    if (first === null) {
      first = record;
    } else if (record.fields.length !== first.fields.length) {
      const at = positionOf(text, record.start);
      throw new CsvError(
        `Record holds ${record.fields.length} field(s), but the first record ` +
          `holds ${first.fields.length}`,
        at.line,
        at.column,
      );
    }
    records.push(record);
    index = record.next;
  }
  return { records, first };
}

function readRecord(text: string, delimiter: string, start: number): RawRecord {
  const fields: string[] = [];
  let index = start;
  for (;;) {
    const field = readField(text, delimiter, index);
    fields.push(field.value);
    index = field.next;
    if (field.stop !== "delimiter") break;
  }
  return { fields, start, next: index };
}

/** How a field came to an end. */
type FieldStop = "delimiter" | "record" | "text";

interface Field {
  value: string;
  /** Index just past the delimiter or the record end; `start` for `"text"`. */
  next: number;
  stop: FieldStop;
}

function readField(text: string, delimiter: string, start: number): Field {
  const limit = text.length;
  const delimiterCode = delimiter.charCodeAt(0);

  if (text.charCodeAt(start) === DQUOTE) {
    let value = "";
    let index = start + 1;
    let copyFrom = index;
    while (index < limit) {
      if (text.charCodeAt(index) !== DQUOTE) {
        index++;
        continue;
      }
      if (text.charCodeAt(index + 1) === DQUOTE) {
        // "" inside a quoted field is one quote character.
        value += text.slice(copyFrom, index) + QUOTE;
        index += 2;
        copyFrom = index;
        continue;
      }
      value += text.slice(copyFrom, index);
      const next = index + 1;
      if (next >= limit) return { value, next, stop: "text" };
      const code = text.charCodeAt(next);
      if (code === delimiterCode) {
        return { value, next: next + 1, stop: "delimiter" };
      }
      if (code === LF) return { value, next: next + 1, stop: "record" };
      if (code === CR && text.charCodeAt(next + 1) === LF) {
        return { value, next: next + 2, stop: "record" };
      }
      return fail(
        text,
        next,
        `Unexpected ${describe(text[next])} right after the closing quote of ` +
          "a quoted field",
      );
    }
    return fail(text, start, "Quoted field is never closed");
  }

  let index = start;
  while (index < limit) {
    const code = text.charCodeAt(index);
    if (code === DQUOTE) {
      return fail(text, index, `Unexpected ${QUOTE} in an unquoted field`);
    }
    if (code === delimiterCode) {
      return { value: text.slice(start, index), next: index + 1, stop: "delimiter" };
    }
    if (code === LF) {
      return { value: text.slice(start, index), next: index + 1, stop: "record" };
    }
    if (code === CR && text.charCodeAt(index + 1) === LF) {
      return { value: text.slice(start, index), next: index + 2, stop: "record" };
    }
    index++;
  }
  return { value: text.slice(start, index), next: index, stop: "text" };
}

/* ----------------------------------------------------------------- writing */

function fieldOf(field: string, delimiter: string): string {
  const quoted =
    field.startsWith(BOM) ||
    field.includes(delimiter) ||
    field.includes(QUOTE) ||
    field.includes("\r") ||
    field.includes("\n");
  if (!quoted) return field;
  return QUOTE + field.replaceAll(QUOTE, QUOTE + QUOTE) + QUOTE;
}

/* ----------------------------------------------------------------- options */

function delimiterOf(delimiter: string | undefined): string {
  const value = delimiter ?? ",";
  if (
    typeof value !== "string" ||
    value.length !== 1 ||
    value === QUOTE ||
    value === "\r" ||
    value === "\n" ||
    value === BOM
  ) {
    throw new RangeError(
      "CSV delimiter must be exactly one character other than " +
        `'${QUOTE}', CR, LF or U+FEFF, got ${describe(value)}`,
    );
  }
  return value;
}

function newlineOf(newline: WriteOptions["newline"]): string {
  if (newline !== undefined && newline !== "\n" && newline !== "\r\n") {
    throw new RangeError(
      `CSV newline must be "\n" or "\r\n", got ${describe(newline)}`,
    );
  }
  return newline ?? "\n";
}

/* ---------------------------------------------------------------- positions */

/**
 * Line and column of `index` in `text`, both counted from 1. A `\r` counts as
 * a character, so a column is a count of characters after the previous `\n`.
 */
function positionOf(
  text: string,
  index: number,
): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let at = 0; at < index; at++) {
    if (text.charCodeAt(at) === LF) {
      line++;
      lineStart = at + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

/** Throws a {@linkcode CsvError} at `index`. */
function fail(text: string, index: number, message: string): never {
  const { line, column } = positionOf(text, index);
  throw new CsvError(message, line, column);
}

/** Renders a value for an error message. */
function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}
