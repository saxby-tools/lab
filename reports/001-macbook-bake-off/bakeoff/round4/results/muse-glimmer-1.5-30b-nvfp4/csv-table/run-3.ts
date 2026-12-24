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

function resolveDelimiter(delimiter: string | undefined): string {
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
      'Invalid delimiter: must be a single character other than ", \\r, \\n, or U+FEFF',
    );
  }
  return delimiter;
}

function positionAt(
  text: string,
  index: number,
): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  const limit = Math.min(index, text.length);
  for (let i = 0; i < limit; i++) {
    if (text[i] === "\n") {
      line++;
      lastNewline = i;
    }
  }
  return { line, column: index - lastNewline };
}

function failAt(text: string, index: number, message: string): never {
  const { line, column } = positionAt(text, index);
  throw new CsvError(message, line, column);
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delimiter = resolveDelimiter(options?.delimiter);
  const header = options?.header ?? false;

  let input = text;
  if (input.startsWith("\uFEFF")) {
    input = input.slice(1);
  }

  const records: string[][] = [];
  const recordStarts: number[] = [];
  const length = input.length;
  let index = 0;

  while (index < length) {
    if (input[index] === "\n") {
      index++;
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
    const fields: string[] = [];

    while (true) {
      if (index < length && input[index] === '"') {
        const openingIndex = index;
        index++;
        let value = "";
        let closed = false;

        while (index < length) {
          const ch = input[index];
          if (ch === '"') {
            if (index + 1 < length && input[index + 1] === '"') {
              value += '"';
              index += 2;
            } else {
              index++;
              closed = true;
              break;
            }
          } else {
            value += ch;
            index++;
          }
        }

        if (!closed) {
          failAt(input, openingIndex, "Unterminated quoted field");
        }

        if (index >= length) {
          fields.push(value);
          break;
        }
        if (input[index] === delimiter) {
          fields.push(value);
          index++;
          continue;
        }
        if (input[index] === "\n") {
          fields.push(value);
          index++;
          break;
        }
        if (
          input[index] === "\r" &&
          index + 1 < length &&
          input[index + 1] === "\n"
        ) {
          fields.push(value);
          index += 2;
          break;
        }
        failAt(input, index, "Unexpected character after closing quote");
      } else {
        let value = "";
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
            failAt(input, index, "Unexpected quote in unquoted field");
          }
          value += ch;
          index++;
        }

        fields.push(value);
        if (index >= length) {
          break;
        }
        if (input[index] === delimiter) {
          index++;
          continue;
        }
        if (input[index] === "\n") {
          index++;
          break;
        }
        if (
          input[index] === "\r" &&
          index + 1 < length &&
          input[index + 1] === "\n"
        ) {
          index += 2;
          break;
        }
        break;
      }
    }

    records.push(fields);
    recordStarts.push(recordStart);
  }

  if (records.length > 0) {
    const expectedFieldCount = records[0].length;
    for (let r = 1; r < records.length; r++) {
      if (records[r].length !== expectedFieldCount) {
        failAt(
          input,
          recordStarts[r],
          "Record has a different number of fields than the first record",
        );
      }
    }
  }

  if (!header) {
    return records;
  }

  if (records.length === 0) {
    return [];
  }

  const headerFields = records[0];
  const seenHeaders = new Set<string>();
  for (const name of headerFields) {
    if (seenHeaders.has(name)) {
      failAt(input, recordStarts[0], `Duplicate header field: ${name}`);
    }
    seenHeaders.add(name);
  }

  const result: Record<string, string>[] = [];
  for (let r = 1; r < records.length; r++) {
    const record = records[r];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headerFields.length; c++) {
      Object.defineProperty(obj, headerFields[c], {
        value: record[c],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    result.push(obj);
  }
  return result;
}

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = resolveDelimiter(options?.delimiter);
  const newline: string = options?.newline ?? "\n";
  if (newline !== "\n" && newline !== "\r\n") {
    throw new RangeError('Invalid newline: must be "\\n" or "\\r\\n"');
  }

  if (rows.length === 0) {
    return "";
  }

  let output = "";
  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("A row must contain at least one field");
    }
    if (row.length === 1 && row[0] === "") {
      output += `""${newline}`;
      continue;
    }

    const encodedFields: string[] = [];
    for (const field of row) {
      const needsQuotes =
        field.includes(delimiter) ||
        field.includes('"') ||
        field.includes("\r") ||
        field.includes("\n") ||
        field.startsWith("\uFEFF");
      if (needsQuotes) {
        encodedFields.push(`"${field.replace(/"/g, '""')}"`);
      } else {
        encodedFields.push(field);
      }
    }
    output += encodedFields.join(delimiter) + newline;
  }
  return output;
}
