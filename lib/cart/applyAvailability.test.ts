import { describe, expect, it } from "vitest";
import { applyCartAvailability } from "./applyAvailability";
import type { CartLineItem } from "@/types/product";

const line = (id: string, quantity: number, stock: number, supplier = 0): CartLineItem => ({
  variant_id: id,
  product_name: `P ${id}`,
  product_type: "full_size",
  size_ml: 100,
  price: 10_000,
  image_url: "/x.webp",
  quantity,
  stock,
  supplier_units: supplier,
});

describe("applyCartAvailability", () => {
  it("removes unavailable lines and says so", () => {
    const out = applyCartAvailability([line("a", 1, 1), line("b", 2, 3)], [
      { variant_id: "a", available: 0, supplier_units: 0, status: "unavailable" },
      { variant_id: "b", available: 3, supplier_units: 0, status: "ok" },
    ]);
    expect(out.cart.map((l) => l.variant_id)).toEqual(["b"]);
    expect(out.notices).toEqual([{ variant_id: "a", product_name: "P a", kind: "removed" }]);
    expect(out.changed).toBe(true);
  });

  it("lowers a quantity to what is left and never raises one", () => {
    const out = applyCartAvailability([line("a", 3, 3, 2), line("b", 1, 1)], [
      { variant_id: "a", available: 1, supplier_units: 0, status: "reduced" },
      { variant_id: "b", available: 5, supplier_units: 2, status: "ok" },
    ]);
    expect(out.cart).toEqual([
      expect.objectContaining({ variant_id: "a", quantity: 1, stock: 1, supplier_units: 0 }),
      expect.objectContaining({ variant_id: "b", quantity: 1, stock: 5, supplier_units: 2 }),
    ]);
    expect(out.notices).toEqual([{ variant_id: "a", product_name: "P a", kind: "reduced", quantity: 1 }]);
  });

  it("leaves lines the server did not answer for untouched", () => {
    const cart = [line("a", 2, 2)];
    const out = applyCartAvailability(cart, []);
    expect(out.changed).toBe(false);
    expect(out.cart).toEqual(cart);
  });
});
