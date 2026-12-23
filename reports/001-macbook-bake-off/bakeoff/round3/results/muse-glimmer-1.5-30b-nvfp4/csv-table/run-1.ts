export class CsvError extends Error {
  line: number;
  column: number;

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "CsvError";
    this.line = line;
    this.column = column;
    Object.setPrototypeOf(this, CsvError.prototype);
  }
}

export interface ParseOptions {
  delimiter?: string;
  header?: boolean;
}

export interface WriteOptions {
  delimiter?: string;
  newline?: "\n" | "\r\n";
}

function validateDelimiter(delimiter: string | undefined): string {
  if (delimiter === undefined) {
    return ",";
  }
  if (
    typeof delimiter !== "string" ||
    delimiter.length !== 1 ||
    delimiter === '"' ||
    delimiter === "\r" ||
    delimiter === "\n" ||
    delimiter === "\uFEFF"
  ) {
    throw new RangeError(
      "delimiter must be a single character other than quote, carriage return, line feed, or U+FEFF",
    );
  }
  return delimiter;
}

function lineAndColumn(
  text: string,
  index: number,
): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  const limit = Math.min(index, text.length);
  for (let i = 0; i < limit; i++) {
    if (text[i] === "\n") {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: index - lastNewline };
}

function throwCsvError(text: string, index: number, message: string): never {
  const { line, column } = lineAndColumn(text, index);
  throw new CsvError(message, line, column);
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delimiter = validateDelimiter(options?.delimiter);
  const useHeader = options?.header ?? false;

  let input = text;
  if (input.startsWith("\uFEFF")) {
    input = input.slice(1);
  }

  const length = input.length;
  let index = 0;
  const records: string[][] = [];
  const recordStarts: number[] = [];

  while (index < length) {
    if (input[index] === "\n") {
      index += 1;
      continue;
    }
    if (
      input[index] === "\r" &&
      index + 1 < length &&
      input[index + 1] === "\n"
    ) {
      index += 2;
      continue;
    }

    const recordStart = index;
    const row: string[] = [];

    while (true) {
      let field: string;
      let terminator: "delimiter" | "recordEnd" | "eof";

      if (index < length && input[index] === '"') {
        const openingQuoteIndex = index;
        index += 1;
        const chunks: string[] = [];
        let closed = false;

        while (index < length) {
          const ch = input[index];
          if (ch === '"') {
            if (index + 1 < length && input[index + 1] === '"') {
              chunks.push('"');
              index += 2;
            } else {
              index += 1;
              closed = true;
              break;
            }
          } else {
            chunks.push(ch);
            index += 1;
          }
        }

        if (!closed) {
          throwCsvError(input, openingQuoteIndex, "Unterminated quoted field");
        }

        field = chunks.join("");

        if (index >= length) {
          terminator = "eof";
        } else if (input[index] === delimiter) {
          index += 1;
          terminator = "delimiter";
        } else if (input[index] === "\n") {
          index += 1;
          terminator = "recordEnd";
        } else if (
          input[index] === "\r" &&
          index + 1 < length &&
          input[index + 1] === "\n"
        ) {
          index += 2;
          terminator = "recordEnd";
        } else {
          throwCsvError(
            input,
            index,
            "Unexpected character after closing quote",
          );
        }
      } else {
        const chunks: string[] = [];

        while (index < length) {
          const ch = input[index];
          if (ch === delimiter || ch === "\n") {
            break;
          }
          if (
            ch === "\r" &&
            index + 1 < length &&
            input[index + 1] === "\n"
          ) {
            break;
          }
          if (ch === '"') {
            throwCsvError(
              input,
              index,
              "Unexpected quote in unquoted field",
            );
          }
          chunks.push(ch);
          index += 1;
        }

        field = chunks.join("");

        if (index >= length) {
          terminator = "eof";
        } else if (input[index] === delimiter) {
          index += 1;
          terminator = "delimiter";
        } else if (input[index] === "\n") {
          index += 1;
          terminator = "recordEnd";
        } else if (
          input[index] === "\r" &&
          index + 1 < length &&
          input[index + 1] === "\n"
        ) {
          index += 2;
          terminator = "recordEnd";
        } else {
          // Unreachable: the loop above only stops at a delimiter,
          // a record end, or the end of the text.
          terminator = "recordEnd";
        }
      }

      row.push(field);

      if (terminator === "delimiter") {
        continue;
      }
      break;
    }

    records.push(row);
    recordStarts.push(recordStart);

    if (records.length > 1 && row.length !== records[0].length) {
      throwCsvError(
        input,
        recordStart,
        `Record has ${row.length} fields, expected ${records[0].length}`,
      );
    }
  }

  if (!useHeader) {
    return records;
  }

  if (records.length === 0) {
    return [];
  }

  const headers = records[0];
  const seenHeaders = new Set<string>();
  for (const headerName of headers) {
    if (seenHeaders.has(headerName)) {
      throwCsvError(
        input,
        recordStarts[0],
        `Duplicate header field: ${headerName}`,
      );
    }
    seenHeaders.add(headerName);
  }

  const result: Record<string, string>[] = [];
  for (let recordIndex = 1; recordIndex < records.length; recordIndex++) {
    const record = records[recordIndex];
    const obj: Record<string, string> = {};
    for (let fieldIndex = 0; fieldIndex < headers.length; fieldIndex++) {
      Object.defineProperty(obj, headers[fieldIndex], {
        value: record[fieldIndex],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    result.push(obj);
  }
  return result;
}

function needsQuoting(field: string, delimiter: string): boolean {
  return (
    field.startsWith("\uFEFF") ||
    field.includes(delimiter) ||
    field.includes('"') ||
    field.includes("\r") ||
    field.includes("\n")
  );
}

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = validateDelimiter(options?.delimiter);
  const newline = options?.newline ?? "\n";

  if (rows.length === 0) {
    return "";
  }

  let result = "";
  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("Row must contain at least one field");
    }

    if (row.length === 1 && row[0] === "") {
      result += `""${newline}`;
      continue;
    }

    const fields = row.map((field) =>
      needsQuoting(field, delimiter)
        ? `"${field.split('"').join('""')}"`
        : field
    );
    result += `${fields.join(delimiter)}${newline}`;
  }
  return result;
}
