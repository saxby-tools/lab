export class CsvError extends Error {
  line: number;
  column: number;

  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "CsvError";
    Object.setPrototypeOf(this, CsvError.prototype);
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

function resolveDelimiter(delimiter: unknown): string {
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
      "delimiter must be a string of length 1 that is not '\"', '\\r', '\\n' or U+FEFF",
    );
  }
  return delimiter;
}

function lineAndColumn(text: string, index: number): { line: number; column: number } {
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

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delimiter = resolveDelimiter(options?.delimiter);
  const useHeader = options?.header ?? false;

  const s = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const n = s.length;

  interface ParsedRecord {
    fields: string[];
    start: number;
  }
  const records: ParsedRecord[] = [];

  const throwAt = (message: string, index: number): never => {
    const { line, column } = lineAndColumn(s, index);
    throw new CsvError(message, line, column);
  };

  let i = 0;
  while (i < n) {
    // Skip blank lines.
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

    while (true) {
      let field = "";
      let terminator: "delimiter" | "end" = "end";

      if (i < n && s[i] === '"') {
        const openingIndex = i;
        i++; // opening quote
        const parts: string[] = [];
        let closed = false;

        while (i < n) {
          const ch = s[i];
          if (ch === '"') {
            if (i + 1 < n && s[i + 1] === '"') {
              parts.push('"');
              i += 2;
            } else {
              i++; // closing quote
              closed = true;
              break;
            }
          } else {
            parts.push(ch);
            i++;
          }
        }

        if (!closed) {
          throwAt("Unterminated quoted field", openingIndex);
        }

        field = parts.join("");

        if (i >= n) {
          terminator = "end";
        } else if (s[i] === delimiter) {
          i++;
          terminator = "delimiter";
        } else if (s[i] === "\n") {
          i++;
          terminator = "end";
        } else if (s[i] === "\r" && i + 1 < n && s[i + 1] === "\n") {
          i += 2;
          terminator = "end";
        } else {
          throwAt("Unexpected character after closing quote", i);
        }
      } else {
        const parts: string[] = [];
        while (true) {
          if (i >= n) {
            terminator = "end";
            break;
          }
          const ch = s[i];
          if (ch === delimiter) {
            i++;
            terminator = "delimiter";
            break;
          }
          if (ch === "\n") {
            i++;
            terminator = "end";
            break;
          }
          if (ch === "\r" && i + 1 < n && s[i + 1] === "\n") {
            i += 2;
            terminator = "end";
            break;
          }
          if (ch === '"') {
            throwAt("Unexpected quote in unquoted field", i);
          }
          parts.push(ch);
          i++;
        }
        field = parts.join("");
      }

      fields.push(field);
      if (terminator === "end") {
        break;
      }
      // Otherwise a delimiter was consumed: parse the next field.
    }

    records.push({ fields, start: recordStart });
  }

  if (records.length > 0) {
    const expectedLength = records[0].fields.length;
    for (let r = 1; r < records.length; r++) {
      if (records[r].fields.length !== expectedLength) {
        throwAt("Record has wrong number of fields", records[r].start);
      }
    }
  }

  if (!useHeader) {
    return records.map((record) => record.fields);
  }

  if (records.length === 0) {
    return [];
  }

  const headerFields = records[0].fields;
  const seen = new Set<string>();
  for (const name of headerFields) {
    if (seen.has(name)) {
      throwAt("Duplicate header field", records[0].start);
    }
    seen.add(name);
  }

  const result: Record<string, string>[] = [];
  for (let r = 1; r < records.length; r++) {
    const obj: Record<string, string> = {};
    const row = records[r].fields;
    for (let c = 0; c < headerFields.length; c++) {
      obj[headerFields[c]] = row[c];
    }
    result.push(obj);
  }
  return result;
}

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = resolveDelimiter(options?.delimiter);
  const newline = options?.newline ?? "\n";

  const outParts: string[] = [];

  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("A CSV row must have at least one field");
    }

    if (row.length === 1 && row[0] === "") {
      outParts.push('""');
      outParts.push(newline);
      continue;
    }

    const encoded: string[] = [];
    for (const field of row) {
      const needsQuote =
        field.includes(delimiter) ||
        field.includes('"') ||
        field.includes("\r") ||
        field.includes("\n") ||
        field.startsWith("\uFEFF");

      if (needsQuote) {
        encoded.push('"' + field.split('"').join('""') + '"');
      } else {
        encoded.push(field);
      }
    }

    outParts.push(encoded.join(delimiter));
    outParts.push(newline);
  }

  return outParts.join("");
}
