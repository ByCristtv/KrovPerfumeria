import type { ReactNode } from "react";
import { adminSerif } from "@/components/admin/ui/styles";
import { BUSINESS_TIME_ZONE } from "@/lib/analytics/dateRange";
import { formatCount, formatShortDateTime } from "@/lib/giveaways/format";

/** Shared class names / blocks for the giveaway admin screens (admin look: square, dense). */

export const inputCls =
  "w-full rounded-none border border-krov-edge bg-krov-void px-3 py-2.5 text-sm text-krov-bone placeholder:text-krov-dust focus:border-krov-blood focus:outline-none focus:ring-2 focus:ring-krov-blood/40 disabled:cursor-not-allowed disabled:opacity-50";
export const labelCls = "mb-1.5 block text-[11px] uppercase tracking-wider text-krov-ash";
export const hintCls = "mt-1.5 text-xs leading-relaxed text-krov-dust";
export const errorCls = "mt-1.5 text-xs text-krov-rose";
export const primaryBtn =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-none bg-krov-blood px-5 py-2.5 text-xs font-medium uppercase tracking-[0.16em] text-krov-void transition hover:bg-krov-rose disabled:cursor-not-allowed disabled:opacity-50";
export const secondaryBtn =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-none border border-krov-edge px-5 py-2.5 text-xs uppercase tracking-[0.16em] text-krov-bone transition hover:border-krov-blood/60 hover:text-krov-rose disabled:cursor-not-allowed disabled:opacity-50";
export const dangerBtn =
  "inline-flex min-h-11 items-center justify-center gap-2 rounded-none border border-krov-blood/60 px-5 py-2.5 text-xs uppercase tracking-[0.16em] text-krov-rose transition hover:bg-krov-blood/10 disabled:cursor-not-allowed disabled:opacity-50";

export function Panel({
  title,
  description,
  actions,
  children,
  className = "",
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`border border-krov-smoke bg-krov-coal p-5 sm:p-6 ${className}`}>
      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 className="text-xl text-krov-bone" style={{ fontFamily: adminSerif }}>
            {title}
          </h2>
          {description && <p className="mt-1 max-w-2xl text-sm leading-relaxed text-krov-ash">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function Feedback({ kind, message }: { kind: "success" | "error" | "info"; message: string }) {
  const tone =
    kind === "success"
      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
      : kind === "error"
        ? "border-red-500/40 bg-red-500/10 text-red-200"
        : "border-krov-edge bg-krov-graphite text-krov-ash";
  return (
    <p role={kind === "error" ? "alert" : "status"} className={`border px-4 py-3 text-sm ${tone}`}>
      {message}
    </p>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="border border-krov-smoke bg-krov-void px-4 py-3">
      <p className="text-[10px] uppercase tracking-[0.2em] text-krov-dust">{label}</p>
      <p className="mt-1 text-2xl tabular-nums text-krov-bone" style={{ fontFamily: adminSerif }}>
        {value}
      </p>
      {hint && <p className="mt-0.5 text-xs text-krov-dust">{hint}</p>}
    </div>
  );
}

/** Deterministic (see lib/giveaways/format.ts): identical on server and browser, no hydration drift. */
export const fmtInt = (n: number | null | undefined) => (typeof n === "number" ? formatCount(n) : "—");

export function fmtDateTime(iso: string | null | undefined): string {
  return iso ? formatShortDateTime(iso, BUSINESS_TIME_ZONE) : "—";
}
