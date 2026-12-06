// src/lib/csv.ts
//
// RFC4180 quoting plus formula-injection protection for spreadsheet exports.

const FORMULA_PREFIX = /^[=+\-@\t\r]/;

export function escapeCsv(value: unknown): string {
  if (value === null || value === undefined) return "";

  let text = String(value);
  // Prevent spreadsheet formula execution. A leading apostrophe is the
  // convention Excel/Sheets understand.
  if (FORMULA_PREFIX.test(text)) text = `'${text}`;

  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  return [headers, ...rows]
    .map((row) => row.map(escapeCsv).join(","))
    .join("\r\n");
}
