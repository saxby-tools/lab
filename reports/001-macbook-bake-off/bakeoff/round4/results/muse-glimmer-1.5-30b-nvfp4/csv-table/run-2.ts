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
      'Delimiter must be a single character that is not ", \\r, \\n, or U+FEFF',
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
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: index - lastNewline };
}

function fail(text: string, index: number, message: string): never {
  const { line, column } = lineAndColumn(text, index);
  throw new CsvError(message, line, column);
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delimiter = resolveDelimiter(options?.delimiter);
  const header = options?.header ?? false;

  let src = text;
  if (src.length > 0 && src.charCodeAt(0) === 0xfeff) {
    src = src.slice(1);
  }

  const parsed: { fields: string[]; start: number }[] = [];
  let expectedLength: number | null = null;
  let i = 0;
  const n = src.length;

  while (i < n) {
    // Skip blank lines.
    if (src[i] === "\n") {
      i += 1;
      continue;
    }
    if (src[i] === "\r" && i + 1 < n && src[i + 1] === "\n") {
      i += 2;
      continue;
    }

    const recordStart = i;
    const fields: string[] = [];

    while (true) {
      if (i < n && src[i] === '"') {
        const openingIndex = i;
        i += 1;
        let field = "";
        let closed = false;

        while (i < n) {
          const ch = src[i];
          if (ch === '"') {
            if (i + 1 < n && src[i + 1] === '"') {
              field += '"';
              i += 2;
            } else {
              i += 1;
              closed = true;
              break;
            }
          } else {
            field += ch;
            i += 1;
          }
        }

        if (!closed) {
          fail(src, openingIndex, "Unterminated quoted field");
        }

        if (i < n) {
          const ch = src[i];
          if (
            ch !== delimiter &&
            ch !== "\n" &&
            !(ch === "\r" && i + 1 < n && src[i + 1] === "\n")
          ) {
            fail(src, i, "Unexpected character after closing quote");
          }
        }

        fields.push(field);
      } else {
        let field = "";
        while (i < n) {
          const ch = src[i];
          if (ch === delimiter || ch === "\n") {
            break;
          }
          if (ch === "\r" && i + 1 < n && src[i + 1] === "\n") {
            break;
          }
          if (ch === '"') {
            fail(src, i, 'Unexpected " in unquoted field');
          }
          field += ch;
          i += 1;
        }
        fields.push(field);
      }

      if (i < n && src[i] === delimiter) {
        i += 1;
        continue;
      }
      if (i < n && src[i] === "\n") {
        i += 1;
        break;
      }
      if (i < n && src[i] === "\r" && i + 1 < n && src[i + 1] === "\n") {
        i += 2;
        break;
      }
      // End of text.
      break;
    }

    if (expectedLength === null) {
      expectedLength = fields.length;
      if (header) {
        const seen = new Set<string>();
        for (const name of fields) {
          if (seen.has(name)) {
            fail(src, recordStart, "Duplicate header field");
          }
          seen.add(name);
        }
      }
    } else if (fields.length !== expectedLength) {
      fail(src, recordStart, "Record has incorrect number of fields");
    }

    parsed.push({ fields, start: recordStart });
  }

  if (!header) {
    return parsed.map((record) => record.fields);
  }

  if (parsed.length === 0) {
    return [];
  }

  const headerFields = parsed[0]!.fields;
  const result: Record<string, string>[] = [];
  for (let r = 1; r < parsed.length; r++) {
    const fields = parsed[r]!.fields;
    const record: Record<string, string> = {};
    for (let c = 0; c < headerFields.length; c++) {
      record[headerFields[c]!] = fields[c]!;
    }
    result.push(record);
  }
  return result;
}

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = resolveDelimiter(options?.delimiter);
  const newline = options?.newline ?? "\n";

  const out: string[] = [];

  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("Row must contain at least one field");
    }

    if (row.length === 1 && row[0] === "") {
      out.push('""');
      out.push(newline);
      continue;
    }

    const encoded = row.map((field) => {
      const needsQuotes =
        field.includes(delimiter) ||
        field.includes('"') ||
        field.includes("\r") ||
        field.includes("\n") ||
        (field.length > 0 && field.charCodeAt(0) === 0xfeff);
      if (!needsQuotes) {
        return field;
      }
      return '"' + field.replace(/"/g, '""') + '"';
    });

    out.push(encoded.join(delimiter));
    out.push(newline);
  }

  return out.join("");
}
