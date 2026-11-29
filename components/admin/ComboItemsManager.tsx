"use client";

import { useEffect, useMemo, useState } from "react";
import Swal from "sweetalert2";
import { useQueryClient } from "@tanstack/react-query";
import { PRODUCTS_QUERY_KEY } from "@/hooks/useProducts";
import { notifyHomepageOffers } from "@/features/admin/notifyHomepageOffers";
import {
  getComboItemsForAdmin,
  saveComboItems,
  searchComboCandidates,
  type ComboCandidate,
} from "@/features/admin/comboItems";
import {
  COMBO_MAX_PERFUMES,
  COMBO_MIN_PERFUMES,
  comboCapacity,
  validateComboSelection,
} from "@/lib/combos/admin";
import type { ComboItem } from "@/types/product";

interface ComboItemsManagerProps {
  productId: string;
  /** The size of the variant being edited (ml of EACH perfume), for the capacity hint. */
  sizeMl: number;
}

function sameIds(a: readonly ComboItem[], b: readonly ComboItem[]): boolean {
  return a.length === b.length && a.every((item, i) => item.productId === b[i].productId);
}

/**
 * "Perfumes del combo": the product-level list of perfumes a decant combo pours.
 *
 * Independent of the variant form's submit button (like the image manager): the
 * list belongs to the PRODUCT, so it is saved on its own through
 * `admin_set_combo_items`, which validates and replaces it atomically. The
 * capacity line uses the same rule as the store: units = the perfume that runs
 * out first at this variant's size.
 */
export default function ComboItemsManager({ productId, sizeMl }: ComboItemsManagerProps) {
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState<ComboItem[]>([]);
  const [items, setItems] = useState<ComboItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ComboCandidate[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const loaded = await getComboItemsForAdmin(productId);
        if (cancelled) return;
        setSaved(loaded);
        setItems(loaded);
      } catch {
        if (!cancelled) setError("No se pudieron cargar los perfumes del combo.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [productId]);

  // Debounced search; ignores answers that arrive after the query changed.
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return; // `visibleResults` hides stale results below
    let stale = false;
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const found = await searchComboCandidates(q, productId);
        if (!stale) setResults(found);
      } catch (err) {
        if (!stale) setError(err instanceof Error ? err.message : "No se pudo buscar perfumes.");
      } finally {
        if (!stale) setSearching(false);
      }
    }, 250);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [query, productId]);

  const capacity = useMemo(() => comboCapacity(items, sizeMl), [items, sizeMl]);
  const visibleResults = query.trim().length >= 2 ? results : [];
  const dirty = !sameIds(items, saved);
  const chosen = new Set(items.map((i) => i.productId));

  const add = (candidate: ComboCandidate) => {
    setError("");
    if (chosen.has(candidate.productId)) return;
    if (items.length >= COMBO_MAX_PERFUMES) {
      setError(`Un combo admite como máximo ${COMBO_MAX_PERFUMES} perfumes.`);
      return;
    }
    const item: ComboItem = {
      productId: candidate.productId,
      name: candidate.name,
      brand: candidate.brand,
      slug: candidate.slug,
      isListed: candidate.isListed,
      poolMl: candidate.poolMl,
    };
    setItems((prev) => [...prev, item]);
  };

  const remove = (id: string) => setItems((prev) => prev.filter((i) => i.productId !== id));

  const move = (index: number, delta: -1 | 1) =>
    setItems((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });

  const save = async () => {
    const ids = items.map((i) => i.productId);
    const invalid = validateComboSelection(ids, productId);
    if (invalid) {
      setError(invalid);
      return;
    }
    setError("");
    setSaving(true);
    try {
      await saveComboItems(productId, ids);
      setSaved(items);
      void notifyHomepageOffers({ scope: "product", productId });
      await queryClient.invalidateQueries({ queryKey: PRODUCTS_QUERY_KEY() });
      void Swal.fire({
        toast: true,
        position: "top-end",
        icon: "success",
        title: "Perfumes del combo guardados",
        showConfirmButton: false,
        timer: 2000,
        timerProgressBar: true,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudieron guardar los perfumes del combo.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 bg-krov-graphite/50 p-6 rounded-none border border-krov-smoke/70">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-krov-smoke pb-2">
        <h3 className="text-krov-rose font-bold">Perfumes del combo</h3>
        <span className="text-[11px] text-krov-ash">
          Cada variante sirve su tamaño en ml de cada perfume · {COMBO_MIN_PERFUMES} a {COMBO_MAX_PERFUMES}
        </span>
      </div>

      {loading ? (
        <p className="text-sm text-krov-ash">Cargando perfumes…</p>
      ) : (
        <>
          {items.length === 0 ? (
            <p className="text-sm text-amber-300">
              Este combo todavía no tiene perfumes: no se puede vender hasta que elijas al menos {COMBO_MIN_PERFUMES}.
            </p>
          ) : (
            <ol className="divide-y divide-krov-smoke/70 border border-krov-smoke/70">
              {items.map((item, i) => (
                <li key={item.productId} className="flex items-center gap-3 px-3 py-2 text-sm">
                  <span className="w-5 shrink-0 text-right text-xs tabular-nums text-krov-ash">{i + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-krov-bone">
                      {item.brand ? `${item.brand} — ` : ""}
                      {item.name}
                    </span>
                    <span className="block text-[11px] text-krov-ash">
                      Pool: {item.poolMl} ml
                      {!item.isListed && " · oculto en el catálogo (el combo igual se vende)"}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => move(i, -1)}
                      disabled={i === 0}
                      aria-label={`Subir ${item.name}`}
                      className="px-2 py-1 text-krov-ash hover:text-krov-rose disabled:opacity-30"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      onClick={() => move(i, 1)}
                      disabled={i === items.length - 1}
                      aria-label={`Bajar ${item.name}`}
                      className="px-2 py-1 text-krov-ash hover:text-krov-rose disabled:opacity-30"
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      onClick={() => remove(item.productId)}
                      aria-label={`Quitar ${item.name}`}
                      className="px-2 py-1 text-krov-ash hover:text-red-400"
                    >
                      ✕
                    </button>
                  </span>
                </li>
              ))}
            </ol>
          )}

          {items.length > 0 && (
            <p className="text-xs text-krov-ash">
              {sizeMl > 0 ? (
                <>
                  Con {sizeMl} ml de cada perfume alcanza para{" "}
                  <span className={capacity.units > 0 ? "text-emerald-300" : "text-red-300"}>
                    {capacity.units} {capacity.units === 1 ? "combo" : "combos"}
                  </span>
                  {capacity.limiting && ` · limita ${capacity.limiting.name} (${capacity.limiting.poolMl} ml)`}
                </>
              ) : (
                "Define el tamaño (ml) de la variante para calcular cuántos combos alcanzan."
              )}
            </p>
          )}

          <div className="space-y-2">
            <label className="text-xs font-bold text-krov-rose uppercase" htmlFor="combo-search">
              Agregar perfume
            </label>
            <input
              id="combo-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Busca por nombre (mín. 2 letras)"
              className="w-full bg-krov-coal border border-krov-smoke px-3 py-2 text-sm text-krov-bone outline-none focus:border-krov-blood"
            />
            {searching && <p className="text-[11px] text-krov-ash">Buscando…</p>}
            {visibleResults.length > 0 && (
              <ul className="max-h-60 overflow-y-auto divide-y divide-krov-smoke/70 border border-krov-smoke/70">
                {visibleResults.map((c) => {
                  const already = chosen.has(c.productId);
                  return (
                    <li key={c.productId} className="flex items-center gap-3 px-3 py-2 text-sm">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-krov-bone">
                          {c.brand ? `${c.brand} — ` : ""}
                          {c.name}
                        </span>
                        <span className="block text-[11px] text-krov-ash">
                          Pool: {c.poolMl} ml
                          {!c.hasDecants && " · no vende decants sueltos"}
                          {!c.isListed && " · oculto"}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => add(c)}
                        disabled={already}
                        className="shrink-0 border border-krov-blood/60 px-3 py-1 text-xs font-semibold text-krov-rose hover:bg-krov-blood/10 disabled:cursor-default disabled:opacity-40"
                      >
                        {already ? "Agregado" : "Agregar"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {!searching && query.trim().length >= 2 && visibleResults.length === 0 && (
              <p className="text-[11px] text-krov-ash">Sin resultados (los combos no pueden incluir otros combos).</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={save}
              disabled={!dirty || saving}
              className="bg-krov-blood px-5 py-2 text-sm font-black uppercase text-black transition-colors hover:bg-krov-crimson disabled:opacity-40"
            >
              {saving ? "Guardando…" : "Guardar perfumes"}
            </button>
            {dirty && !saving && (
              <button
                type="button"
                onClick={() => {
                  setItems(saved);
                  setError("");
                }}
                className="text-xs text-krov-ash hover:text-krov-rose"
              >
                Descartar cambios
              </button>
            )}
          </div>
        </>
      )}

      {error && <p className="text-xs text-red-400">{error}</p>}
    </div>
  );
}
