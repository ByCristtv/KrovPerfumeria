import { supabase } from "@/lib/supabase/client";
import { fetchComboItems } from "@/lib/combos/components";
import { comboSaveErrorMessage } from "@/lib/combos/admin";
import type { ComboItem } from "@/types/product";

/**
 * Admin reads/writes for a combo's perfume list. Runs with the admin's session:
 * `get_combo_components` answers inactive combos too when the caller is an
 * admin, and `admin_set_combo_items` is the only writer (it validates the whole
 * list and replaces it atomically).
 */

/** The combo's perfumes, in order, with their pools (hidden perfumes included). */
export async function getComboItemsForAdmin(comboProductId: string): Promise<ComboItem[]> {
  const byProduct = await fetchComboItems([comboProductId]);
  return byProduct.get(comboProductId) ?? [];
}

/** A perfume the admin can add to a combo. */
export interface ComboCandidate extends ComboItem {
  /** It sells plain decants (has a decant variant) — the usual source of a combo. */
  hasDecants: boolean;
}

interface CandidateRow {
  id: string;
  name: string;
  slug: string;
  is_active: boolean;
  decant_stock_ml: number | string | null;
  brands: { name: string } | null;
  product_variants: { product_type: string }[] | null;
}

const SEARCH_LIMIT = 20;

/** Escape the LIKE wildcards in what the admin typed. */
function likePattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Perfumes whose name matches, excluding the combo itself and other combos (no
 * nesting). Hidden perfumes are included on purpose: a combo may pour from a
 * perfume that is not listed on its own.
 */
export async function searchComboCandidates(
  query: string,
  comboProductId: string
): Promise<ComboCandidate[]> {
  const q = query.trim();
  if (q.length < 2) return [];

  const { data, error } = await supabase
    .from("products")
    .select(
      "id, name, slug, is_active, decant_stock_ml, brands ( name ), product_variants!product_variants_product_id_fkey ( product_type )"
    )
    .ilike("name", likePattern(q))
    .neq("id", comboProductId)
    .order("name", { ascending: true })
    .limit(SEARCH_LIMIT);

  if (error) throw new Error("No se pudo buscar perfumes.");

  return ((data ?? []) as unknown as CandidateRow[])
    .filter((p) => !(p.product_variants ?? []).some((v) => v.product_type === "decant_combo"))
    .map((p) => ({
      productId: p.id,
      name: p.name,
      brand: p.brands?.name ?? null,
      slug: p.slug,
      isListed: p.is_active === true,
      poolMl: Number(p.decant_stock_ml) || 0,
      hasDecants: (p.product_variants ?? []).some((v) => v.product_type === "decant"),
    }));
}

/** Replace the combo's perfume list (in this order). Throws a Spanish message. */
export async function saveComboItems(comboProductId: string, sourceProductIds: string[]): Promise<void> {
  const { error } = await supabase.rpc("admin_set_combo_items", {
    p_combo_product_id: comboProductId,
    p_source_product_ids: sourceProductIds,
  });
  if (error) {
    console.error("[admin] admin_set_combo_items failed:", error.message);
    throw new Error(comboSaveErrorMessage(error.message));
  }
}
