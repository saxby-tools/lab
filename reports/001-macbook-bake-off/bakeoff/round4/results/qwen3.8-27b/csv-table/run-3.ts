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

// ── helpers ────────────────────────────────────────────────────────────────

function validateDelimiter(d: string): string {
  if (d.length !== 1) throw new RangeError("Delimiter must be a single character");
  const c = d.charCodeAt(0);
  if (c === 0x22 || c === 0x0d || c === 0x0a || c === 0xfeff) {
    throw new RangeError("Invalid delimiter character");
  }
  return d;
}

/** 1-based line/column for a 0-based position in the BOM-stripped text. */
function getLineCol(s: string, pos: number): [number, number] {
  let line = 1;
  let lastNl = -1;
  for (let j = 0; j < pos; j++) {
    if (s[j] === "\n") {
      line++;
      lastNl = j;
    }
  }
  const col = lastNl === -1 ? pos + 1 : pos - lastNl;
  return [line, col];
}

function needsQuoting(field: string, delim: string): boolean {
  return (
    field.includes(delim) ||
    field.includes('"') ||
    field.includes("\r") ||
    field.includes("\n") ||
    (field.length > 0 && field.charCodeAt(0) === 0xfeff)
  );
}

// ── parser ─────────────────────────────────────────────────────────────────

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delim = validateDelimiter(options?.delimiter ?? ",");
  const useHeader = options?.header ?? false;

  // Drop a leading BOM (U+FEFF) if present.
  let s = text;
  if (s.length > 0 && s.charCodeAt(0) === 0xfeff) s = s.slice(1);

  const len = s.length;
  const records: { fields: string[]; start: number }[] = [];

  let fields: string[] = [];
  let field = "";
  let inQuote = false;
  let hasContent = false;   // any character consumed for the current record?
  let recordStart = 0;      // index of first character of the current record
  let quoteStart = 0;       // index of the opening quote of the current quoted field
  let i = 0;

  // Flush the current record into `records` (skipping blanks) and reset state.
  function endRecord(): void {
    if (hasContent) records.push({ fields, start: recordStart });
    fields = [];
    field = "";
    hasContent = false;
  }

  while (i < len) {
    const c = s[i];

    if (inQuote) {
      // ── inside a quoted field ──────────────────────────────────────────
      if (c === '"') {
        if (i + 1 < len && s[i + 1] === '"') {
          // Escaped quote  ""  →  one "
          field += '"';
          i += 2;
        } else {
          // Closing quote
          inQuote = false;
          i++;
          if (i < len) {
            const n = s[i];
            if (n === delim) {
              // Delimiter after closing quote → end of field
              fields.push(field);
              field = "";
              i++;
            } else if (n === "\n") {
              // \n after closing quote → end of record
              fields.push(field);
              endRecord();
              i++;
            } else if (n === "\r" && i + 1 < len && s[i + 1] === "\n") {
              // \r\n after closing quote → end of record
              fields.push(field);
              endRecord();
              i += 2;
            } else {
              const [line, col] = getLineCol(s, i);
              throw new CsvError(
                "Unexpected character after closing quote",
                line,
                col,
              );
            }
          } else {
            // EOF after closing quote → end of record
            fields.push(field);
            endRecord();
          }
        }
      } else {
        // Any other character (including \r, \n, delim) is data inside the quote.
        field += c;
        i++;
      }
    } else {
      // ── outside a quoted field ─────────────────────────────────────────
      if (c === '"') {
        if (field.length === 0) {
          // Opening quote of a quoted field
          inQuote = true;
          quoteStart = i;
          if (!hasContent) recordStart = i;
          hasContent = true;
          i++;
        } else {
          // Quote inside an unquoted field
          const [line, col] = getLineCol(s, i);
          throw new CsvError("Unexpected quote in unquoted field", line, col);
        }
      } else if (c === delim) {
        // Field separator
        fields.push(field);
        field = "";
        if (!hasContent) recordStart = i;
        hasContent = true;
        i++;
      } else if (c === "\n") {
        // Record terminator \n
        fields.push(field);
        endRecord();
        i++;
      } else if (c === "\r") {
        if (i + 1 < len && s[i + 1] === "\n") {
          // Record terminator \r\n
          fields.push(field);
          endRecord();
          i += 2;
        } else {
          // Lone \r is ordinary data
          field += "\r";
          if (!hasContent) recordStart = i;
          hasContent = true;
          i++;
        }
      } else {
        // Ordinary character
        field += c;
        if (!hasContent) recordStart = i;
        hasContent = true;
        i++;
      }
    }
  }

  // End of input
  if (inQuote) {
    const [line, col] = getLineCol(s, quoteStart);
    throw new CsvError("Unclosed quoted field", line, col);
  }
  // Flush any trailing record (no final newline)
  fields.push(field);
  if (hasContent) records.push({ fields, start: recordStart });

  // ── validate field counts ────────────────────────────────────────────────
  if (records.length > 0) {
    const expected = records[0].fields.length;
    for (let r = 1; r < records.length; r++) {
      if (records[r].fields.length !== expected) {
        const [line, col] = getLineCol(s, records[r].start);
        throw new CsvError(
          `Record has ${records[r].fields.length} fields, expected ${expected}`,
          line,
          col,
        );
      }
    }
  }

  // ── header mode ──────────────────────────────────────────────────────────
  if (useHeader) {
    if (records.length === 0) return [];
    const headers = records[0].fields;
    const seen = new Set<string>();
    for (const h of headers) {
      if (seen.has(h)) {
        const [line, col] = getLineCol(s, records[0].start);
        throw new CsvError(`Duplicate header field: ${h}`, line, col);
      }
      seen.add(h);
    }
    const result: Record<string, string>[] = [];
    for (let r = 1; r < records.length; r++) {
      const obj: Record<string, string> = {};
      const rec = records[r].fields;
      for (let f = 0; f < headers.length; f++) {
        obj[headers[f]] = rec[f];
      }
      result.push(obj);
    }
    return result;
  }

  return records.map((r) => r.fields);
}

// ── writer ─────────────────────────────────────────────────────────────────

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delim = validateDelimiter(options?.delimiter ?? ",");
  const nl = options?.newline ?? "\n";

  if (rows.length === 0) return "";

  const out: string[] = [];

  for (const row of rows) {
    if (row.length === 0) throw new RangeError("Row must have at least one field");

    // A lone empty field must be written as "" so it is not a blank line.
    if (row.length === 1 && row[0] === "") {
      out.push('""' + nl);
      continue;
    }

    const parts = row.map((f) =>
      needsQuoting(f, delim) ? '"' + f.replaceAll('"', '""') + '"' : f
    );
    out.push(parts.join(delim) + nl);
  }

  return out.join("");
}
