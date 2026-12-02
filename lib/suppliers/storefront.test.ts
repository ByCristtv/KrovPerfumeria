import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  applyOffersToCards,
  attachSupplierToDetail,
  fetchSupplierOffers,
  groupOfferRows,
  supplierCandidateIds,
  withSupplierUnits,
} from "./storefront";
import { resolveAvailability } from "@/lib/stock";
import { resolveCardState } from "@/lib/catalog/cardState";
import type { ProductCardData, ProductDetailData } from "@/types/product";

function client(result: { data?: unknown; error?: { message: string } | null; throws?: boolean }) {
  const rpc = vi.fn(async () => {
    if (result.throws) throw new Error("network");
    return { data: result.data ?? [], error: result.error ?? null };
  });
  return { rpc } as unknown as SupabaseClient & { rpc: typeof rpc };
}

describe("supplier offers on the storefront", () => {
  it("asks only for bottles and sets, once each", () => {
    expect(
      supplierCandidateIds([
        { id: "b", product_type: "full_size" },
        { id: "b", product_type: "full_size" },
        { id: "s", product_type: "set" },
        { id: "d", product_type: "decant" },
        { id: "c", product_type: "decant_combo" },
      ])
    ).toEqual(["b", "s"]);
  });

  it("keeps positive whole units as 'available' and explicit 0-unit verdicts as 'out'", () => {
    const map = groupOfferRows([
      { variant_id: "a", sellable_units: 2, delivery_note: " 2 a 4 días ", supplier_state: "available" },
      { variant_id: "b", sellable_units: "1", delivery_note: null },
      { variant_id: "c", sellable_units: 0, delivery_note: null },
      { variant_id: "d", sellable_units: 1.5, delivery_note: null },
      { variant_id: "e", sellable_units: 0, delivery_note: "ignored", supplier_state: "out" },
      { variant_id: "f", sellable_units: -1, delivery_note: null, supplier_state: "out" },
      { variant_id: "g", sellable_units: 0, delivery_note: null, supplier_state: "something_else" },
    ]);
    expect([...map.entries()]).toEqual([
      ["a", { units: 2, deliveryNote: "2 a 4 días", state: "available" }],
      ["b", { units: 1, deliveryNote: null, state: "available" }],
      ["e", { units: 0, deliveryNote: null, state: "out" }],
    ]);
  });

  it("fails closed: an RPC error or a thrown request means no supplier stock", async () => {
    expect((await fetchSupplierOffers(["a"], client({ error: { message: "PGRST202" } }))).size).toBe(0);
    expect((await fetchSupplierOffers(["a"], client({ throws: true }))).size).toBe(0);
  });

  it("makes no request for an empty page", async () => {
    const c = client({});
    await fetchSupplierOffers([], c);
    expect(c.rpc).not.toHaveBeenCalled();
  });

  it("attaches units to bottles (0 when absent) and never to decants", () => {
    const offers = new Map([["b", { units: 2, deliveryNote: null, state: "available" as const }]]);
    expect(withSupplierUnits({ id: "b", product_type: "full_size" }, offers)).toMatchObject({ supplier_units: 2 });
    expect(withSupplierUnits({ id: "x", product_type: "full_size" }, offers)).toMatchObject({ supplier_units: 0 });
    expect(withSupplierUnits({ id: "b", product_type: "decant" }, offers)).not.toHaveProperty("supplier_units");
  });

  it("a sync verdict replaces the manual Por encargo flag; no verdict leaves it alone", () => {
    const offers = new Map([
      ["in", { units: 2, deliveryNote: null, state: "available" as const }],
      ["out", { units: 0, deliveryNote: null, state: "out" as const }],
    ]);
    const flagged = (id: string) => ({ id, product_type: "full_size", stock: 0, size_ml: 100, supplier_available: true });

    const sold = withSupplierUnits(flagged("out"), offers);
    expect(sold).toMatchObject({ supplier_units: 0, supplier_available: false });
    expect(resolveAvailability(sold, 0).status).toBe("sold_out");

    const buyable = withSupplierUnits(flagged("in"), offers);
    expect(resolveAvailability(buyable, 0).status).toBe("supplier_backed");

    // Not linked / integration off / stale: no row, the hand-set flag stands.
    const manual = withSupplierUnits(flagged("unlinked"), offers);
    expect(manual.supplier_available).toBe(true);
    expect(resolveAvailability(manual, 0).status).toBe("made_to_order");

    // Own stock always wins, whatever the sync says.
    const owned = withSupplierUnits({ ...flagged("out"), stock: 3 }, offers);
    expect(resolveAvailability(owned, 0).status).toBe("in_stock");
  });

  it("an 'out' verdict turns a Por encargo card into Agotado", () => {
    const card = {
      featured_variant: null,
      decant_stock_ml: 0,
      variants: [{ id: "out", product_type: "full_size", size_ml: 100, stock: 0, price: 50000, supplier_available: true }],
    } as unknown as ProductCardData;
    expect(resolveCardState(card)!.status).toBe("made_to_order");
    const synced = applyOffersToCards([card], new Map([["out", { units: 0, deliveryNote: null, state: "out" as const }]]));
    expect(resolveCardState(synced[0])!.status).toBe("sold_out");
  });

  it("puts the delivery note on the detail payload", () => {
    const product = {
      product_variants: [
        { id: "d", product_type: "decant" },
        { id: "b", product_type: "full_size" },
      ],
    } as unknown as ProductDetailData;
    const out = attachSupplierToDetail(product, new Map([["b", { units: 1, deliveryNote: "Entrega 3 días", state: "available" as const }]]));
    expect(out.supplier_delivery_note).toBe("Entrega 3 días");
    expect(out.product_variants[1]).toMatchObject({ supplier_units: 1 });
    expect(attachSupplierToDetail(product, new Map())).toBe(product);
  });
});
