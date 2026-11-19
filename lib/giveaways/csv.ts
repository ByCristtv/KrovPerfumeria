/**
 * CSV for the participant export (opened in Excel / Google Sheets by admins).
 *
 * Every cell is quoted, and a cell that a spreadsheet would read as a formula
 * (starts with = + - @, tab or carriage return) is prefixed with an apostrophe:
 * imported usernames are third-party data and must never execute.
 */

/** U+FEFF, built from its code so no invisible character lives in the source. */
const BOM = String.fromCharCode(0xfeff);

const FORMULA_START = new Set(["=", "+", "-", "@", "\t", "\r"]);

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  let text = typeof value === "string" ? value : String(value);
  if (typeof value === "string" && text.length > 0 && FORMULA_START.has(text[0])) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

export function csvRow(values: readonly unknown[]): string {
  return values.map(csvCell).join(",");
}

/** UTF-8 BOM so Excel opens accents correctly; CRLF per RFC 4180. */
export function csvDocument(header: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return BOM + [csvRow(header), ...rows.map(csvRow)].join("\r\n") + "\r\n";
}
