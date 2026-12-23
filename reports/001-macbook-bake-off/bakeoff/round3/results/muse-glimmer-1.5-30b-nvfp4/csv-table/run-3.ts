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

function resolveDelimiter(value: unknown): string {
  if (value === undefined) {
    return ",";
  }
  if (
    typeof value !== "string" ||
    value.length !== 1 ||
    value === '"' ||
    value === "\r" ||
    value === "\n" ||
    value === "\uFEFF"
  ) {
    throw new RangeError("delimiter must be a single character other than '\"', '\\r', '\\n', or U+FEFF");
  }
  return value;
}

function positionFor(
  text: string,
  index: number,
): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  for (let k = 0; k < index; k++) {
    if (text[k] === "\n") {
      line += 1;
      lastNewline = k;
    }
  }
  return { line, column: index - lastNewline };
}

function encodeField(field: string, delimiter: string): string {
  if (
    field.includes(delimiter) ||
    field.includes('"') ||
    field.includes("\r") ||
    field.includes("\n") ||
    field.startsWith("\uFEFF")
  ) {
    return '"' + field.replace(/"/g, '""') + '"';
  }
  return field;
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const opts = options ?? {};
  const delimiter = resolveDelimiter(opts.delimiter);
  const header = opts.header ?? false;

  let s = text;
  if (s.charCodeAt(0) === 0xfeff) {
    s = s.slice(1);
  }

  const n = s.length;
  let i = 0;

  const fail = (message: string, index: number): never => {
    const { line, column } = positionFor(s, index);
    throw new CsvError(message, line, column);
  };

  const records: { fields: string[]; start: number }[] = [];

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

    // Parse one record, field by field.
    while (true) {
      if (i >= n) {
        // Empty field at end of text, e.g. after a trailing delimiter.
        fields.push("");
        break;
      }

      if (s[i] === '"') {
        const opening = i;
        i++; // consume opening quote
        const parts: string[] = [];
        let closed = false;

        while (i < n) {
          const ch = s[i];
          if (ch === '"') {
            if (i + 1 < n && s[i + 1] === '"') {
              parts.push('"');
              i += 2;
            } else {
              i++; // consume closing quote
              closed = true;
              break;
            }
          } else {
            parts.push(ch);
            i++;
          }
        }

        if (!closed) {
          fail("Unterminated quoted field", opening);
        }

        fields.push(parts.join(""));

        if (i >= n) {
          break;
        }
        const next = s[i];
        if (next === delimiter) {
          i++;
          continue;
        }
        if (next === "\n") {
          i++;
          break;
        }
        if (next === "\r" && i + 1 < n && s[i + 1] === "\n") {
          i += 2;
          break;
        }
        fail("Unexpected character after closing quote", i);
      } else {
        const fieldStart = i;
        while (i < n) {
          const ch = s[i];
          if (ch === delimiter || ch === "\n") {
            break;
          }
          if (ch === "\r" && i + 1 < n && s[i + 1] === "\n") {
            break;
          }
          if (ch === '"') {
            fail("Unexpected quote in unquoted field", i);
          }
          i++;
        }
        fields.push(s.slice(fieldStart, i));

        if (i >= n) {
          break;
        }
        const next = s[i];
        if (next === delimiter) {
          i++;
          continue;
        }
        if (next === "\n") {
          i++;
          break;
        }
        // The only remaining break condition is "\r\n".
        i += 2;
        break;
      }
    }

    if (records.length > 0 && fields.length !== records[0].fields.length) {
      fail("Record has a different number of fields than the first record", recordStart);
    }
    records.push({ fields, start: recordStart });
  }

  if (!header) {
    return records.map((record) => record.fields);
  }

  if (records.length === 0) {
    return [];
  }

  const headerFields = records[0].fields;
  const seen = new Set<string>();
  for (const name of headerFields) {
    if (seen.has(name)) {
      const { line, column } = positionFor(s, records[0].start);
      throw new CsvError("Duplicate header field", line, column);
    }
    seen.add(name);
  }

  const result: Record<string, string>[] = [];
  for (let r = 1; r < records.length; r++) {
    const obj: Record<string, string> = {};
    const fields = records[r].fields;
    for (let c = 0; c < headerFields.length; c++) {
      Object.defineProperty(obj, headerFields[c], {
        value: fields[c],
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
  const opts = options ?? {};
  const delimiter = resolveDelimiter(opts.delimiter);
  const newline = opts.newline ?? "\n";

  let output = "";
  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("A row must have at least one field");
    }
    if (row.length === 1 && row[0] === "") {
      output += '""' + newline;
      continue;
    }
    const parts: string[] = [];
    for (const field of row) {
      parts.push(encodeField(field, delimiter));
    }
    output += parts.join(delimiter) + newline;
  }
  return output;
}
