import { BUSINESS_TIME_ZONE } from "@/lib/analytics/dateRange";
import { formatLongDate } from "./format";

/**
 * Giveaway dates are entered and shown in Costa Rica time, stored as UTC
 * instants (timestamptz). These helpers convert between the admin form's
 * `<input type="datetime-local">` value and an ISO instant, through the
 * time zone database (never a hardcoded offset).
 */

function zoned(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return { y: get("year"), m: get("month"), d: get("day"), h: get("hour"), mi: get("minute"), s: get("second") };
}

function offsetMs(instant: Date, timeZone: string): number {
  const p = zoned(instant, timeZone);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(instant.getTime() / 1000) * 1000;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** ISO instant -> "YYYY-MM-DDTHH:mm" in Costa Rica time ("" for empty / invalid). */
export function toZonedInputValue(iso: string | null | undefined, timeZone: string = BUSINESS_TIME_ZONE): string {
  if (!iso) return "";
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) return "";
  const p = zoned(instant, timeZone);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}

/** "YYYY-MM-DDTHH:mm" read as Costa Rica time -> ISO instant, or null if invalid. */
export function fromZonedInputValue(value: string | null | undefined, timeZone: string = BUSINESS_TIME_ZONE): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value?.trim() ?? "");
  if (!match) return null;
  const [y, m, d, h, mi] = match.slice(1).map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const asUtc = Date.UTC(y, m - 1, d, h, mi);
  const probe = new Date(asUtc);
  if (probe.getUTCDate() !== d) return null;
  const instant = new Date(asUtc - offsetMs(probe, timeZone));
  return instant.toISOString();
}

/**
 * "24 de diciembre de 2026" (+ ", 23:59" with time), Costa Rica time.
 * Deterministic (see ./format.ts): safe in hydrated client components.
 */
export function formatGiveawayDate(iso: string, withTime = false): string {
  return formatLongDate(iso, BUSINESS_TIME_ZONE, withTime);
}
