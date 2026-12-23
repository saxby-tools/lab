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

function resolveDelimiter(options?: { delimiter?: string }): string {
  const delimiter = options?.delimiter;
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
      'delimiter must be a single character other than ", \\r, \\n, or U+FEFF',
    );
  }
  return delimiter;
}

function lineAndColumn(text: string, position: number): { line: number; column: number } {
  let line = 1;
  let lastNewlineIndex = -1;
  const limit = Math.min(position, text.length);
  for (let i = 0; i < limit; i++) {
    if (text[i] === "\n") {
      line++;
      lastNewlineIndex = i;
    }
  }
  return { line, column: position - lastNewlineIndex };
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delimiter = resolveDelimiter(options);
  const header = options?.header ?? false;

  let s = text;
  if (s.length > 0 && s.charCodeAt(0) === 0xFEFF) {
    s = s.slice(1);
  }
  const n = s.length;

  const failAt = (position: number, message: string): never => {
    const { line, column } = lineAndColumn(s, position);
    throw new CsvError(message, line, column);
  };

  const rows: string[][] = [];
  let expectedFieldCount: number | null = null;

  let i = 0;
  while (i < n) {
    // Skip blank lines: a line with no characters at all.
    if (s[i] === "\n") {
      i++;
      continue;
    }
    if (s[i] === "\r" && i + 1 < n && s[i + 1] === "\n") {
      i += 2;
      continue;
    }

    const recordStart = i;
    const fields: string[] = [];

    // Parse one record.
    while (true) {
      // Parse one field.
      if (i < n && s[i] === '"') {
        const openingQuoteIndex = i;
        i++;
        const parts: string[] = [];
        let closed = false;

        while (i < n) {
          const ch = s[i];
          if (ch === '"') {
            if (i + 1 < n && s[i + 1] === '"') {
              parts.push('"');
              i += 2;
            } else {
              i++;
              closed = true;
              break;
            }
          } else {
            parts.push(ch);
            i++;
          }
        }

        if (!closed) {
          failAt(openingQuoteIndex, "Unterminated quoted field");
        }

        if (
          i < n &&
          s[i] !== delimiter &&
          s[i] !== "\n" &&
          !(s[i] === "\r" && i + 1 < n && s[i + 1] === "\n")
        ) {
          failAt(i, "Unexpected character after closing quote");
        }

        fields.push(parts.join(""));
      } else {
        const parts: string[] = [];
        while (i < n) {
          const ch = s[i];
          if (
            ch === delimiter ||
            ch === "\n" ||
            (ch === "\r" && i + 1 < n && s[i + 1] === "\n")
          ) {
            break;
          }
          if (ch === '"') {
            failAt(i, "Unexpected quote in unquoted field");
          }
          parts.push(ch);
          i++;
        }
        fields.push(parts.join(""));
      }

      // Consume the separator / terminator, if any.
      if (i >= n) {
        break;
      }
      if (s[i] === delimiter) {
        i++;
        continue;
      }
      if (s[i] === "\n") {
        i++;
        break;
      }
      if (s[i] === "\r" && i + 1 < n && s[i + 1] === "\n") {
        i += 2;
        break;
      }
      failAt(i, "Unexpected character after field");
    }

    if (expectedFieldCount === null) {
      expectedFieldCount = fields.length;
      if (header) {
        const seen = new Set<string>();
        for (const field of fields) {
          if (seen.has(field)) {
            failAt(recordStart, "Duplicate header field");
          }
          seen.add(field);
        }
      }
    } else if (fields.length !== expectedFieldCount) {
      failAt(recordStart, "Record has an incorrect number of fields");
    }

    rows.push(fields);
  }

  if (!header) {
    return rows;
  }

  if (rows.length === 0) {
    return [];
  }

  const headerRow = rows[0];
  const result: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const record: Record<string, string> = {};
    for (let c = 0; c < headerRow.length; c++) {
      Object.defineProperty(record, headerRow[c], {
        value: row[c],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    result.push(record);
  }
  return result;
}

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = resolveDelimiter(options);
  const newline = options?.newline ?? "\n";

  const chunks: string[] = [];

  for (const row of rows) {
    if (!row || row.length === 0) {
      throw new RangeError("A row must contain at least one field");
    }

    // A lone empty field must not become a blank line.
    if (row.length === 1 && row[0] === "") {
      chunks.push('""', newline);
      continue;
    }

    const encodedFields = row.map((field) => {
      const needsQuoting =
        field.includes(delimiter) ||
        field.includes('"') ||
        field.includes("\r") ||
        field.includes("\n") ||
        (field.length > 0 && field.charCodeAt(0) === 0xFEFF);

      if (!needsQuoting) {
        return field;
      }
      return '"' + field.split('"').join('""') + '"';
    });

    chunks.push(encodedFields.join(delimiter), newline);
  }

  return chunks.join("");
}
