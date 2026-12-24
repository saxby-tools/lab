/**
 * CSV reading and writing for an import/export screen.
 *
 * `parseCsv` turns CSV text into rows of fields (or into objects keyed by the
 * header record) and points at the exact character of bad input. `toCsv`
 * writes rows so that parsing its output gives them back.
 *
 * The module imports nothing.
 */

const BOM = "\uFEFF";
const LF = "\n";
const CR = "\r";
const QUOTE = '"';

const BOM_CODE = 0xfeff; // U+FEFF
const LF_CODE = 0x0a;
const CR_CODE = 0x0d;

/** Thrown when the text cannot be read as CSV. */
export class CsvError extends Error {
  /** 1-based line of the offending character. */
  line: number;
  /** 1-based column of the offending character, on that line. */
  column: number;

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "CsvError";
    this.line = line;
    this.column = column;
  }
}

/** Options for `parseCsv`. */
export interface ParseOptions {
  /** Single character separating fields. Defaults to `","`. */
  delimiter?: string;
  /** Read the first record as field names and return objects. */
  header?: boolean;
}

/** Options for `toCsv`. */
export interface WriteOptions {
  /** Single character separating fields. Defaults to `","`. */
  delimiter?: string;
  /** Record terminator written after every row. Defaults to `"\n"`. */
  newline?: "\n" | "\r\n";
}

interface Position {
  line: number;
  column: number;
}

/**
 * A record as it was found in the text.
 */
interface CsvRecord {
  fields: string[];
  /** Index of the record's first character, after the byte order mark. */
  start: number;
}

/**
 * Turn a character index into the 1-based line and column the format asks for.
 *
 * `line` counts `\n` characters before the index (including ones inside quoted
 * fields); `column` counts characters since the previous `\n`.
 */
function positionOf(source: string, index: number): Position {
  let line = 1;
  let lineStart = 0;
  for (let at = 0; at < index; at++) {
    if (source.charCodeAt(at) === LF_CODE) {
      line += 1;
      lineStart = at + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

/** Throw a `CsvError` for `index` of `source`. */
function fail(source: string, index: number, message: string): never {
  const { line, column } = positionOf(source, index);
  throw new CsvError(message, line, column);
}

/** Validate a delimiter option, or supply the default one. */
function resolveDelimiter(delimiter: string | undefined): string {
  if (delimiter === undefined) {
    return ",";
  }
  if (
    typeof delimiter !== "string" ||
    delimiter.length !== 1 ||
    delimiter === QUOTE ||
    delimiter === CR ||
    delimiter === LF ||
    delimiter === BOM
  ) {
    throw new RangeError(
      'The delimiter must be one character other than \'"\', "\\r", "\\n" or "\\uFEFF".',
    );
  }
  return delimiter;
}

/**
 * Split the text into records, keeping the index each record starts at.
 *
 * Blank lines (lines with no characters at all) are skipped, quoted fields may
 * span lines, and everything else about the text is kept as written.
 */
function readRecords(source: string, delimiter: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  const size = source.length;
  let index = 0;
  let width = -1;

  while (index < size) {
    // A line with no characters at all is not a record.
    if (source[index] === LF) {
      index += 1;
      continue;
    }
    if (source[index] === CR && source[index + 1] === LF) {
      index += 2;
      continue;
    }

    const start = index;
    const fields: string[] = [];
    let cursor = start;

    // The fields of one record.
    for (;;) {
      if (source[cursor] === QUOTE) {
        const open = cursor;
        const pieces: string[] = [];
        let from = open + 1;
        let scan = from;
        let closed = false;

        while (scan < size) {
          if (source[scan] !== QUOTE) {
            scan += 1;
            continue;
          }
          if (source[scan + 1] === QUOTE) {
            pieces.push(source.slice(from, scan), QUOTE);
            scan += 2;
            from = scan;
            continue;
          }
          pieces.push(source.slice(from, scan));
          scan += 1;
          closed = true;
          break;
        }
        if (!closed) {
          fail(source, open, "The quoted field is never closed.");
        }

        fields.push(pieces.join(""));
        cursor = scan;

        if (cursor >= size) {
          index = size;
          break;
        }
        const next = source[cursor];
        if (next === delimiter) {
          index = cursor + 1;
          continue;
        }
        if (next === LF) {
          index = cursor + 1;
          break;
        }
        if (next === CR && source[cursor + 1] === LF) {
          index = cursor + 2;
          break;
        }
        fail(source, cursor, "Unexpected character after the closing quote.");
      }

      // An unquoted field: everything up to a delimiter or a record end.
      const fieldStart = cursor;
      let end: "delimiter" | "record" | "end" = "end";
      while (cursor < size) {
        const char = source[cursor];
        if (char === QUOTE) {
          fail(source, cursor, 'Unexpected quote character in an unquoted field.');
        }
        if (char === delimiter) {
          end = "delimiter";
          break;
        }
        if (char === LF) {
          end = "record";
          break;
        }
        if (char === CR && source[cursor + 1] === LF) {
          end = "record";
          break;
        }
        cursor += 1;
      }
      fields.push(source.slice(fieldStart, cursor));

      if (end === "delimiter") {
        index = cursor + 1;
        continue;
      }
      if (end === "record") {
        index = source[cursor] === LF ? cursor + 1 : cursor + 2;
      } else {
        index = size;
      }
      break;
    }

    if (width === -1) {
      width = fields.length;
    } else if (fields.length !== width) {
      fail(source, start, "Every record must have the same number of fields.");
    }
    records.push({ fields, start });
  }

  return records;
}

/** Read `text` as rows, or as objects keyed by the first record when `header`. */
export function parseCsv(
  text: string,
  options: ParseOptions & { header: true },
): Record<string, string>[];
export function parseCsv(
  text: string,
  options?: ParseOptions & { header?: false },
): string[][];
export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[];
export function parseCsv(
  text: string,
  options: ParseOptions = {},
): string[][] | Record<string, string>[] {
  const delimiter = resolveDelimiter(options.delimiter);
  // A leading byte order mark is dropped; a U+FEFF anywhere else is data.
  const source = text.charCodeAt(0) === BOM_CODE ? text.slice(1) : text;
  const records = readRecords(source, delimiter);

  if (!options.header) {
    return records.map((record) => record.fields);
  }

  const header = records[0];
  if (header === undefined) {
    return [];
  }
  const names = header.fields;
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      const { line, column } = positionOf(source, header.start);
      throw new CsvError(
        `The header has two fields named ${JSON.stringify(name)}.`,
        line,
        column,
      );
    }
    seen.add(name);
  }

  const rows: Record<string, string>[] = [];
  for (let at = 1; at < records.length; at++) {
    const values = records[at].fields;
    const row: Record<string, string> = {};
    for (let field = 0; field < names.length; field++) {
      row[names[field]] = values[field];
    }
    rows.push(row);
  }
  return rows;
}

/** Wrap a field in quotes, doubling every `"` inside it. */
function quoteField(field: string): string {
  return QUOTE + field.replaceAll(QUOTE, QUOTE + QUOTE) + QUOTE;
}

/** Whether a field has to be written inside quotes. */
function needsQuotes(field: string, delimiter: string): boolean {
  if (field.length === 0) {
    return false;
  }
  if (field.charCodeAt(0) === BOM_CODE) {
    return true;
  }
  for (let at = 0; at < field.length; at++) {
    const code = field.charCodeAt(at);
    if (
      code === LF_CODE || code === CR_CODE ||
      field[at] === delimiter || field[at] === QUOTE
    ) {
      return true;
    }
  }
  return false;
}

/** Write one row, without its terminating newline. */
function writeRow(row: string[], delimiter: string): string {
  if (row.length === 0) {
    throw new RangeError("A CSV row must have at least one field.");
  }
  if (row.length === 1 && row[0] === "") {
    // Two quote characters, so the line is not read back as blank.
    return QUOTE + QUOTE;
  }
  let out = "";
  for (let at = 0; at < row.length; at++) {
    if (at > 0) {
      out += delimiter;
    }
    const field = row[at];
    out += needsQuotes(field, delimiter) ? quoteField(field) : field;
  }
  return out;
}

/**
 * Write `rows` as CSV text, ending every row with `newline`.
 *
 * Parsing the result with the same delimiter gives the same rows, as long as
 * every row has the same number of fields.
 */
export function toCsv(rows: string[][], options: WriteOptions = {}): string {
  const delimiter = resolveDelimiter(options.delimiter);
  const newline = options.newline ?? LF;
  const chunks: string[] = [];
  for (const row of rows) {
    chunks.push(writeRow(row, delimiter), newline);
  }
  return chunks.join("");
}
