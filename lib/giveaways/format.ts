/**
 * Deterministic Spanish formatting for giveaway UI.
 *
 * Client components here are server-rendered and hydrated. `Intl` output is not
 * stable across ICU builds — Node and the browser disagree on the invisible
 * spaces in "a. m." or in digit groups — which breaks hydration. These helpers
 * use Intl only for NUMERIC date parts (stable everywhere) and spell out
 * months and separators themselves, so server and browser print the same bytes.
 */

const MONTHS = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];
const MONTHS_SHORT = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sept", "oct", "nov", "dic"];

/** Integer with a plain-space thousands separator: 50000 -> "50 000". */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const sign = value < 0 ? "-" : "";
  const digits = String(Math.trunc(Math.abs(value)));
  return sign + digits.replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** "₡50 000" (whole colones). */
export function formatColones(value: number): string {
  return `₡${formatCount(Math.round(value))}`;
}

/** Decimal with a comma, e.g. 86.666 -> "86,67". */
export function formatDecimal(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return "—";
  const [int, frac] = Math.abs(value).toFixed(digits).split(".");
  return `${value < 0 ? "-" : ""}${formatCount(Number(int))}${frac ? `,${frac}` : ""}`;
}

export interface ZonedParts {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
}

/** Numeric wall-clock parts of an instant in a time zone. */
export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute") };
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** "24 de diciembre de 2026" (+ ", 23:59" with time). */
export function formatLongDate(iso: string, timeZone: string, withTime = false): string {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return "";
  const p = zonedParts(instant, timeZone);
  const date = `${p.d} de ${MONTHS[p.m - 1]} de ${p.y}`;
  return withTime ? `${date}, ${pad2(p.h)}:${pad2(p.mi)}` : date;
}

/** "18 nov 2026, 04:00". */
export function formatShortDateTime(iso: string, timeZone: string): string {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return "—";
  const p = zonedParts(instant, timeZone);
  return `${p.d} ${MONTHS_SHORT[p.m - 1]} ${p.y}, ${pad2(p.h)}:${pad2(p.mi)}`;
}
