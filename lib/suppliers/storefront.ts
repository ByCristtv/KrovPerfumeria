import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase/client";
import { isDecantLike } from "@/lib/stock";
import type { ProductCardData, ProductDetailData } from "@/types/product";

/**
 * Supplier-backed stock on the storefront.
 *
 * The ONLY thing the storefront learns about a supplier is what
 * `get_supplier_offers` returns: per variant, the number of supplier units KROV
 * may sell right now (already reduced by reservations and the safety buffer,
 * capped, and 0 unless the sync is fresh, the mapping confirmed and supplier
 * selling switched on) plus the configured delivery note - and, for a linked
 * bottle the live sync says is OUT, a row with 0 units (`supplier_state`), so
 * the sync and not the manual "Por encargo" flag decides it. Never the
 * supplier's quantity, cost, identifiers or sync errors.
 *
 * Same pattern as lib/combos/components.ts: one lookup per page for the
 * bottles on it, attached to the variants as `supplier_units`. A failed lookup
 * (or the migration not applied yet) attaches nothing, which reads as "no
 * supplier stock" - the catalog keeps working on own stock alone.
 *
 * These numbers drive DISPLAY and the cart's quantity cap only. Checkout
 * re-decides everything inside place_order under a lock.
 */

export interface SupplierOffer {
  /** Sellable supplier units; 0 when the sync says the bottle is out. */
  units: number;
  deliveryNote: string | null;
  /**
   * The sync's verdict for a LINKED bottle:
   *   available  units > 0, sold through the cart
   *   out        the supplier has none KROV may sell (or no longer lists it)
   * A variant with no verdict (not linked, integration off, shadow mode,
   * stale data...) has no entry at all and keeps its manual flags.
   */
  state: "available" | "out";
}

export type SupplierOffersByVariant = ReadonlyMap<string, SupplierOffer>;

/** The RPC refuses more than this per call. */
const RPC_MAX_IDS = 500;
const EMPTY: SupplierOffersByVariant = new Map();

interface OfferRow {
  variant_id: string;
  sellable_units: number | string | null;
  delivery_note: string | null;
  /** Absent on databases without 20261201000100: then only rows with units come back. */
  supplier_state?: string | null;
}

type VariantLike = { id: string; product_type: string };

/** Variants that could be supplier-backed: bottles and sets, never decant-like. */
export function supplierCandidateIds(variants: readonly VariantLike[]): string[] {
  return [...new Set(variants.filter((v) => !isDecantLike(v.product_type)).map((v) => v.id))];
}

export function groupOfferRows(rows: readonly OfferRow[]): Map<string, SupplierOffer> {
  const map = new Map<string, SupplierOffer>();
  for (const row of rows) {
    const units = Number(row.sellable_units);
    if (!row.variant_id || !Number.isInteger(units)) continue;
    if (units > 0) {
      map.set(row.variant_id, { units, deliveryNote: row.delivery_note?.trim() || null, state: "available" });
    } else if (units === 0 && row.supplier_state === "out") {
      map.set(row.variant_id, { units: 0, deliveryNote: null, state: "out" });
    }
  }
  return map;
}

/** Never throws; a failed chunk contributes nothing (= no supplier stock). */
export async function fetchSupplierOffers(
  variantIds: readonly string[],
  client: SupabaseClient = supabase as unknown as SupabaseClient
): Promise<SupplierOffersByVariant> {
  const ids = [...new Set(variantIds)];
  if (ids.length === 0) return EMPTY;

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += RPC_MAX_IDS) chunks.push(ids.slice(i, i + RPC_MAX_IDS));

  const results = await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const { data, error } = await client.rpc("get_supplier_offers", { p_variant_ids: chunk });
        if (error) {
          console.warn("fetchSupplierOffers failed:", error.message);
          return [] as OfferRow[];
        }
        return (data ?? []) as OfferRow[];
      } catch (err) {
        console.warn("fetchSupplierOffers failed:", err instanceof Error ? err.message : String(err));
        return [] as OfferRow[];
      }
    })
  );
  return groupOfferRows(results.flat());
}

/**
 * A bottle gets its supplier units (0 when it has none); anything else is
 * returned as is.
 *
 * When the sync has a verdict for the bottle (it is linked and the data is
 * live), that verdict REPLACES the manual "Por encargo" flag: the owner links
 * a product precisely so nobody has to mark it by hand. So supplier_available
 * is forced to false - units > 0 sell through the cart, 0 reads as sold out.
 * Without a verdict the manual flag is left exactly as it was.
 */
export function withSupplierUnits<V extends VariantLike>(variant: V, offers: SupplierOffersByVariant): V {
  if (isDecantLike(variant.product_type)) return variant;
  const offer = offers.get(variant.id);
  if (!offer) return { ...variant, supplier_units: 0 };
  return { ...variant, supplier_units: offer.units, supplier_available: false };
}

function cardVariants(card: ProductCardData): VariantLike[] {
  return [...(card.featured_variant ? [card.featured_variant] : []), ...(card.variants ?? [])];
}

export function attachSupplierToCard(card: ProductCardData, offers: SupplierOffersByVariant): ProductCardData {
  return {
    ...card,
    featured_variant: card.featured_variant ? withSupplierUnits(card.featured_variant, offers) : null,
    ...(card.variants ? { variants: card.variants.map((v) => withSupplierUnits(v, offers)) } : {}),
  };
}

/** One lookup for every bottle on a page of cards (none when there is no bottle). */
export function fetchOffersForCards(cards: readonly ProductCardData[]): Promise<SupplierOffersByVariant> {
  return fetchSupplierOffers(supplierCandidateIds(cards.flatMap(cardVariants)));
}

export function applyOffersToCards(
  cards: ProductCardData[],
  offers: SupplierOffersByVariant
): ProductCardData[] {
  if (offers.size === 0) return cards;
  return cards.map((card) => attachSupplierToCard(card, offers));
}

/** Attach supplier units to a page of cards with one lookup. */
export async function withCardSupplier(cards: ProductCardData[]): Promise<ProductCardData[]> {
  return applyOffersToCards(cards, await fetchOffersForCards(cards));
}

export function attachSupplierToDetail(
  product: ProductDetailData,
  offers: SupplierOffersByVariant
): ProductDetailData {
  if (offers.size === 0) return product;
  const variants = product.product_variants.map((v) => withSupplierUnits(v, offers));
  const note =
    product.product_variants.map((v) => offers.get(v.id)?.deliveryNote).find((n) => !!n) ?? null;
  return { ...product, product_variants: variants, supplier_delivery_note: note };
}

/** The detail payload with its bottles' supplier units and delivery note. */
export async function withDetailSupplier(product: ProductDetailData): Promise<ProductDetailData> {
  const ids = supplierCandidateIds(product.product_variants);
  if (ids.length === 0) return product;
  return attachSupplierToDetail(product, await fetchSupplierOffers(ids));
}
