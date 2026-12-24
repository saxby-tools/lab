export class CsvError extends Error {
  line: number;
  column: number;
  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "CsvError";
    this.line = line;
    this.column = column;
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

function validateDelimiter(d: string): void {
  if (
    d.length !== 1 ||
    d === '"' ||
    d === "\r" ||
    d === "\n" ||
    d === "\uFEFF"
  ) {
    throw new RangeError("Invalid delimiter");
  }
}

function lineCol(text: string, pos: number): [number, number] {
  let line = 1;
  let lastNl = -1;
  for (let i = 0; i < pos; i++) {
    if (text[i] === "\n") {
      line++;
      lastNl = i;
    }
  }
  return [line, pos - lastNl];
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delim = options?.delimiter ?? ",";
  validateDelimiter(delim);
  const useHeader = options?.header ?? false;

  // Drop a leading BOM (U+FEFF) if present
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  const len = text.length;
  let pos = 0;
  const records: string[][] = [];
  let expectedFields: number | null = null;
  let firstRecordPos = 0;

  while (pos < len) {
    // Skip blank lines (a line with zero characters)
    if (text[pos] === "\n") {
      pos++;
      continue;
    }
    if (text[pos] === "\r" && pos + 1 < len && text[pos + 1] === "\n") {
      pos += 2;
      continue;
    }

    const recordStart = pos;
    const fields: string[] = [];

    // Parse fields in this record
    while (true) {
      let field: string;

      if (pos < len && text[pos] === '"') {
        // Quoted field
        const openPos = pos;
        pos++; // consume opening "
        const buf: string[] = [];
        let closed = false;

        while (pos < len) {
          if (text[pos] === '"') {
            if (pos + 1 < len && text[pos + 1] === '"') {
              buf.push('"');
              pos += 2;
            } else {
              pos++; // consume closing "
              closed = true;
              break;
            }
          } else {
            buf.push(text[pos]);
            pos++;
          }
        }

        if (!closed) {
          const [l, c] = lineCol(text, openPos);
          throw new CsvError("Unterminated quoted field", l, c);
        }

        field = buf.join("");
      } else {
        // Unquoted field
        const start = pos;
        while (pos < len) {
          const c = text[pos];
          if (c === '"') {
            const [l, col] = lineCol(text, pos);
            throw new CsvError("Quote in unquoted field", l, col);
          }
          if (c === delim || c === "\n") {
            break;
          }
          if (c === "\r" && pos + 1 < len && text[pos + 1] === "\n") {
            break;
          }
          pos++;
        }
        field = text.slice(start, pos);
      }

      fields.push(field);

      // Determine what follows the field
      if (pos >= len) break;

      const c = text[pos];
      if (c === delim) {
        pos++;
        continue;
      }
      if (c === "\n") {
        pos++;
        break;
      }
      if (c === "\r" && pos + 1 < len && text[pos + 1] === "\n") {
        pos += 2;
        break;
      }

      // Unexpected character right after a closing quote
      const [l, col] = lineCol(text, pos);
      throw new CsvError("Unexpected character after closing quote", l, col);
    }

    // Consistent field-count check
    if (expectedFields === null) {
      expectedFields = fields.length;
      firstRecordPos = recordStart;
    } else if (fields.length !== expectedFields) {
      const [l, col] = lineCol(text, recordStart);
      throw new CsvError("Inconsistent number of fields", l, col);
    }

    records.push(fields);
  }

  // Header mode
  if (useHeader) {
    if (records.length === 0) return [];
    const header = records[0];

    // Reject duplicate column names
    const seen = new Set<string>();
    for (const name of header) {
      if (seen.has(name)) {
        const [l, col] = lineCol(text, firstRecordPos);
        throw new CsvError("Duplicate header field", l, col);
      }
      seen.add(name);
    }

    records.shift();
    return records.map((row) => {
      const obj: Record<string, string> = {};
      for (let i = 0; i < header.length; i++) {
        obj[header[i]] = row[i];
      }
      return obj;
    });
  }

  return records;
}

export function toCsv(
  rows: string[][],
  options?: WriteOptions,
): string {
  const delim = options?.delimiter ?? ",";
  validateDelimiter(delim);
  const nl = options?.newline ?? "\n";

  if (rows.length === 0) return "";

  const out: string[] = [];

  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("Empty row");
    }

    const parts: string[] = [];
    for (let i = 0; i < row.length; i++) {
      const f = row[i];
      const singleEmpty = row.length === 1 && f === "";
      const needsQuote =
        f.includes(delim) ||
        f.includes('"') ||
        f.includes("\r") ||
        f.includes("\n") ||
        f.charCodeAt(0) === 0xfeff;

      if (needsQuote || singleEmpty) {
        parts.push('"' + f.split('"').join('""') + '"');
      } else {
        parts.push(f);
      }
    }

    out.push(parts.join(delim) + nl);
  }

  return out.join("");
}
