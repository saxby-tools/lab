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

function validateDelimiter(del: string): void {
  if (
    del.length !== 1 ||
    del === '"' ||
    del === "\r" ||
    del === "\n" ||
    del.charCodeAt(0) === 0xfeff
  ) {
    throw new RangeError("Invalid delimiter");
  }
}

function lineOf(t: string, p: number): number {
  let line = 1;
  for (let i = 0; i < p; i++) {
    if (t.charCodeAt(i) === 0x0a) line++;
  }
  return line;
}

function colOf(t: string, p: number): number {
  for (let i = p - 1; i >= 0; i--) {
    if (t.charCodeAt(i) === 0x0a) return p - i;
  }
  return p + 1;
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const del = options?.delimiter ?? ",";
  validateDelimiter(del);
  const useHeader = options?.header ?? false;

  // Strip a leading BOM
  let t = text;
  if (t.length > 0 && t.charCodeAt(0) === 0xfeff) {
    t = t.slice(1);
  }

  const n = t.length;
  let pos = 0;
  const records: string[][] = [];
  let expectedLen = -1;
  let firstRecordPos = 0;

  while (pos < n) {
    // Skip blank lines (a line with no characters at all)
    if (t[pos] === "\n") {
      pos++;
      continue;
    }
    if (t[pos] === "\r" && pos + 1 < n && t[pos + 1] === "\n") {
      pos += 2;
      continue;
    }

    // Parse one record
    const recordStart = pos;
    if (records.length === 0) firstRecordPos = recordStart;
    const fields: string[] = [];
    let done = false;

    while (!done) {
      if (pos >= n) {
        fields.push("");
        done = true;
        continue;
      }

      if (t[pos] === '"') {
        // Quoted field
        const qStart = pos;
        pos++; // consume opening quote
        const chars: string[] = [];
        while (pos < n) {
          if (t[pos] === '"') {
            if (pos + 1 < n && t[pos + 1] === '"') {
              chars.push('"');
              pos += 2;
            } else {
              pos++; // consume closing quote
              break;
            }
          } else {
            chars.push(t[pos]);
            pos++;
          }
        }
        if (pos >= n) {
          throw new CsvError(
            "Unterminated quoted field",
            lineOf(t, qStart),
            colOf(t, qStart),
          );
        }
        fields.push(chars.join(""));

        // After closing quote: delimiter, record end, or EOF
        if (pos >= n) {
          done = true;
        } else if (t[pos] === del) {
          pos++;
        } else if (t[pos] === "\n") {
          pos++;
          done = true;
        } else if (t[pos] === "\r" && pos + 1 < n && t[pos + 1] === "\n") {
          pos += 2;
          done = true;
        } else {
          throw new CsvError(
            "Unexpected character after closing quote",
            lineOf(t, pos),
            colOf(t, pos),
          );
        }
      } else {
        // Unquoted field
        let end = pos;
        while (end < n) {
          const c = t[end];
          if (c === del || c === "\n") break;
          if (c === "\r" && end + 1 < n && t[end + 1] === "\n") break;
          if (c === '"') {
            throw new CsvError(
              "Unexpected quote in unquoted field",
              lineOf(t, end),
              colOf(t, end),
            );
          }
          end++;
        }
        fields.push(t.substring(pos, end));
        pos = end;

        if (pos >= n) {
          done = true;
        } else if (t[pos] === del) {
          pos++;
        } else if (t[pos] === "\n") {
          pos++;
          done = true;
        } else if (t[pos] === "\r" && pos + 1 < n && t[pos + 1] === "\n") {
          pos += 2;
          done = true;
        }
      }
    }

    // Consistent field-count check
    if (expectedLen === -1) {
      expectedLen = fields.length;
    } else if (fields.length !== expectedLen) {
      throw new CsvError(
        "Inconsistent number of fields",
        lineOf(t, recordStart),
        colOf(t, recordStart),
      );
    }

    records.push(fields);
  }

  // Header mode
  if (useHeader) {
    if (records.length === 0) return [];
    const header = records[0];
    const seen = new Set<string>();
    for (const name of header) {
      if (seen.has(name)) {
        throw new CsvError(
          "Duplicate header field",
          lineOf(t, firstRecordPos),
          colOf(t, firstRecordPos),
        );
      }
      seen.add(name);
    }
    const result: Record<string, string>[] = [];
    for (let i = 1; i < records.length; i++) {
      const obj: Record<string, string> = {};
      for (let j = 0; j < header.length; j++) {
        obj[header[j]] = records[i][j];
      }
      result.push(obj);
    }
    return result;
  }

  return records;
}

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const del = options?.delimiter ?? ",";
  validateDelimiter(del);
  const nl = options?.newline ?? "\n";

  if (rows.length === 0) return "";

  const DQ = /"/g;
  const parts: string[] = [];

  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("Row has no fields");
    }
    const out: string[] = [];
    for (let i = 0; i < row.length; i++) {
      const f = row[i];
      const needsQuote =
        f.includes(del) ||
        f.includes('"') ||
        f.includes("\r") ||
        f.includes("\n") ||
        f.charCodeAt(0) === 0xfeff ||
        (row.length === 1 && f === "");
      if (needsQuote) {
        out.push('"' + f.replace(DQ, '""') + '"');
      } else {
        out.push(f);
      }
    }
    parts.push(out.join(del) + nl);
  }

  return parts.join("");
}
