"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { buildQuery } from "@/lib/pagination";
import { inputCls, labelCls } from "./ui";

/**
 * URL-driven participant filters (server-rendered list, 20/page). Any change
 * returns to page 1; the search is debounced.
 */
export default function ParticipantsFilters() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [search, setSearch] = useState(params.get("q") ?? "");
  const paramsRef = useRef(params);
  useEffect(() => {
    paramsRef.current = params;
  }, [params]);

  const push = (overrides: Record<string, string | undefined>) => {
    const qs = buildQuery(new URLSearchParams(paramsRef.current.toString()), { ...overrides, page: undefined });
    router.push(`${pathname}${qs}`, { scroll: false });
  };

  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const handle = setTimeout(() => {
      if ((paramsRef.current.get("q") ?? "") !== search.trim()) push({ q: search.trim() || undefined });
    }, 400);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const select = (key: string, label: string, options: [string, string][]) => (
    <div>
      <label htmlFor={`pf-${key}`} className={labelCls}>
        {label}
      </label>
      <select
        id={`pf-${key}`}
        className={inputCls}
        value={params.get(key) ?? ""}
        onChange={(e) => push({ [key]: e.target.value || undefined })}
      >
        {options.map(([value, text]) => (
          <option key={value} value={value}>
            {text}
          </option>
        ))}
      </select>
    </div>
  );

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-[1.4fr_1fr_1fr_1fr_0.8fr]">
      <div>
        <label htmlFor="pf-q" className={labelCls}>
          Usuario o correo
        </label>
        <div className="relative">
          <Search size={15} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-krov-dust" />
          <input
            id="pf-q"
            className={`${inputCls} pl-9`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar…"
          />
        </div>
      </div>
      {select("source", "Fuente", [
        ["", "Todas"],
        ["krov", "KROV"],
        ["instagram", "Instagram"],
        ["tiktok", "TikTok"],
      ])}
      {select("status", "Elegibilidad", [
        ["", "Todas"],
        ["eligible", "Elegibles"],
        ["ineligible", "No elegibles"],
        ["excluded", "Excluidos"],
        ["inactive", "Inactivos"],
      ])}
      {select("reason", "Motivo", [
        ["", "Cualquiera"],
        ["purchase_bonus", "Con participaciones por compras"],
      ])}
      <div>
        <label htmlFor="pf-min" className={labelCls}>
          Mínimo de participaciones
        </label>
        <input
          id="pf-min"
          type="number"
          min={0}
          className={inputCls}
          defaultValue={params.get("min") ?? ""}
          onBlur={(e) => push({ min: e.target.value.trim() || undefined })}
          onKeyDown={(e) => {
            if (e.key === "Enter") push({ min: (e.target as HTMLInputElement).value.trim() || undefined });
          }}
        />
      </div>
    </div>
  );
}
