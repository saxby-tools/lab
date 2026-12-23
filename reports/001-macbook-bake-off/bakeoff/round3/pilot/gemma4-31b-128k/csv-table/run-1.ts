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

function getCsvPosition(text: string, index: number) {
  const before = text.substring(0, index);
  const lines = before.split("\n");
  return {
    line: lines.length,
    column: lines[lines.length - 1].length + 1,
  };
}

export function parseCsv(
  text: string,
  options?: ParseOptions,
): string[][] | Record<string, string>[] {
  const delimiter = options?.delimiter ?? ",";
  if (
    delimiter.length !== 1 ||
    delimiter === '"' ||
    delimiter === "\r" ||
    delimiter === "\n" ||
    delimiter === "\uFEFF"
  ) {
    throw new RangeError("Invalid delimiter");
  }

  const cleanText = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const records: { data: string[]; startIdx: number }[] = [];
  let i = 0;

  while (i < cleanText.length) {
    // A blank line (no characters at all) is skipped
    if (cleanText[i] === "\n") {
      i++;
      continue;
    }
    if (cleanText[i] === "\r" && cleanText[i + 1] === "\n") {
      i += 2;
      continue;
    }

    const recordStartIdx = i;
    const fields: string[] = [];

    while (true) {
      let field = "";
      if (cleanText[i] === '"') {
        // Quoted field
        const quoteStartIdx = i;
        i++; // Skip opening quote
        while (true) {
          if (i >= cleanText.length) {
            const { line, column } = getCsvPosition(cleanText, quoteStartIdx);
            throw new CsvError("A quoted field that never closes", line, column);
          }
          if (cleanText[i] === '"') {
            if (cleanText[i + 1] === '"') {
              field += '"';
              i += 2;
            } else {
              i++; // Skip closing quote
              break;
            }
          } else {
            field += cleanText[i];
            i++;
          }
        }
        // After closing quote: delimiter, record end, or end of text
        if (
          i < cleanText.length &&
          cleanText[i] !== delimiter &&
          cleanText[i] !== "\n" &&
          !(cleanText[i] === "\r" && cleanText[i + 1] === "\n")
        ) {
          const { line, column } = getCsvPosition(cleanText, i);
          throw new CsvError("Invalid character after closing quote", line, column);
        }
      } else {
        // Unquoted field
        while (
          i < cleanText.length &&
          cleanText[i] !== delimiter &&
          cleanText[i] !== "\n" &&
          !(cleanText[i] === "\r" && cleanText[i + 1] === "\n")
        ) {
          if (cleanText[i] === '"') {
            const { line, column } = getCsvPosition(cleanText, i);
            throw new CsvError('A quote character inside a non-quoted field', line, column);
          }
          field += cleanText[i];
          i++;
        }
      }

      fields.push(field);

      if (i >= cleanText.length) break;

      if (cleanText[i] === delimiter) {
        i++;
        if (i === cleanText.length) {
          fields.push("");
          break;
        }
      } else if (cleanText[i] === "\n") {
        i++;
        break;
      } else if (cleanText[i] === "\r" && cleanText[i + 1] === "\n") {
        i += 2;
        break;
      }
    }

    records.push({ data: fields, startIdx: recordStartIdx });
  }

  if (records.length === 0) {
    return options?.header ? [] : [];
  }

  const expectedCount = records[0].data.length;
  for (let j = 0; j < records.length; j++) {
    if (records[j].data.length !== expectedCount) {
      const { line, column } = getCsvPosition(cleanText, records[j].startIdx);
      throw new CsvError("Record has inconsistent number of fields", line, column);
    }
  }

  if (options?.header) {
    const header = records[0].data;
    const seenHeaderFields = new Set<string>();
    for (const fieldName of header) {
      if (seenHeaderFields.has(fieldName)) {
        const { line, column } = getCsvPosition(cleanText, records[0].startIdx);
        throw new CsvError("Duplicate header field names", line, column);
      }
      seenHeaderFields.add(fieldName);
    }

    const result: Record<string, string>[] = [];
    for (let j = 1; j < records.length; j++) {
      const row = records[j].data;
      const record: Record<string, string> = {};
      for (let k = 0; k < header.length; k++) {
        record[header[k]] = row[k];
      }
      result.push(record);
    }
    return result;
  }

  return records.map((r) => r.data);
}

export function toCsv(rows: string[][], options?: WriteOptions): string {
  const delimiter = options?.delimiter ?? ",";
  if (
    delimiter.length !== 1 ||
    delimiter === '"' ||
    delimiter === "\r" ||
    delimiter === "\n" ||
    delimiter === "\uFEFF"
  ) {
    throw new RangeError("Invalid delimiter");
  }
  const newline = options?.newline ?? "\n";

  let output = "";
  for (const row of rows) {
    if (row.length === 0) {
      throw new RangeError("A row must contain at least one field");
    }

    const formattedRow = row.map((field, idx) => {
      // Special case: single empty field must be written as ""
      if (row.length === 1 && field === "") {
        return '""';
      }

      const needsQuotes =
        field.includes(delimiter) ||
        field.includes('"') ||
        field.includes("\r") ||
        field.includes("\n") ||
        field.startsWith("\uFEFF");

      if (needsQuotes) {
        return `"${field.replace(/"/g, '""')}"`;
      }
      return field;
    });

    output += formattedRow.join(delimiter) + newline;
  }

  return output;
}
