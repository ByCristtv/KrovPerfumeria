import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { makeProduct, makeVariant } from "@/test/helpers/seoFixtures";
import { resolveAvailability } from "@/lib/stock";
import type { VariantPricing } from "@/lib/pricing/wholesale";
import type { ProductVariant } from "@/types/product";
import PurchasePanel from "./PurchasePanel";

const INQUIRY_URL = "https://wa.me/50671434066?text=Hola";

const WHOLESALE: VariantPricing = {
  price: 21_000,
  offer_price: null,
  is_on_offer: false,
  is_wholesale_enabled: true,
  wholesale_price: 15_000,
  min_wholesale_quantity: 3,
};

function setup(
  opts: {
    variant?: Partial<ProductVariant>;
    poolMl?: number;
    inquiryUrl?: string | null;
    wholesale?: boolean;
  } = {}
) {
  const variant = makeVariant({
    id: "sel",
    size_ml: 100,
    stock: 0,
    supplier_available: false,
    sku: "KRV-0042",
    ...opts.variant,
  });
  const product = makeProduct({
    product_variants: [variant],
    decant_stock_ml: opts.poolMl ?? 0,
  });
  const availability = resolveAvailability(variant, product.decant_stock_ml);
  const handlers = {
    onSelectVariant: vi.fn(),
    onIncrement: vi.fn(),
    onDecrement: vi.fn(),
    onSetQuantity: vi.fn(),
    onAddToCart: vi.fn(),
  };

  render(
    <PurchasePanel
      product={product}
      selectedVariant={variant}
      variants={[variant]}
      quantity={1}
      effectivePrice={21_000}
      hasOffer={false}
      availability={availability}
      inquiryUrl={opts.inquiryUrl ?? null}
      availableStock={availability.units}
      wholesaleEligible={!!opts.wholesale}
      wholesalePricing={opts.wholesale ? WHOLESALE : undefined}
      {...handlers}
    />
  );
  return handlers;
}

const addToCart = () => screen.queryByRole("button", { name: "Agregar al carrito" });
const inquiry = () => screen.queryByRole("link", { name: /Consultar disponibilidad/ });

describe("PurchasePanel: in stock", () => {
  it("offers the normal purchase flow", () => {
    const { onAddToCart } = setup({ variant: { stock: 10 } });

    expect(screen.getByText("En existencia")).toBeInTheDocument();
    expect(screen.getByText("Cantidad")).toBeInTheDocument();
    expect(inquiry()).not.toBeInTheDocument();
    expect(screen.queryByText(/Antes de finalizar tu compra/)).not.toBeInTheDocument();

    fireEvent.click(addToCart()!);
    expect(onAddToCart).toHaveBeenCalledTimes(1);
  });

  it("still shows wholesale pricing to an eligible buyer", () => {
    setup({ variant: { stock: 10 }, wholesale: true });
    expect(screen.getByText("Tu precio mayorista")).toBeInTheDocument();
  });

  it("an in-stock variant that is also flagged supplier_available is a normal sale", () => {
    setup({ variant: { stock: 10, supplier_available: true }, inquiryUrl: null });

    expect(addToCart()).toBeEnabled();
    expect(inquiry()).not.toBeInTheDocument();
    expect(screen.queryByText("Por encargo", { selector: "span" })).not.toBeInTheDocument();
  });
});

describe("PurchasePanel: made to order", () => {
  const madeToOrder = { variant: { stock: 0, supplier_available: true }, inquiryUrl: INQUIRY_URL };

  it("replaces add-to-cart with the WhatsApp inquiry", () => {
    const { onAddToCart } = setup(madeToOrder);

    expect(addToCart()).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Agotado|Sin stock/ })).not.toBeInTheDocument();

    const link = inquiry()!;
    expect(link).toHaveAttribute("href", INQUIRY_URL);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");

    fireEvent.click(link);
    expect(onAddToCart).not.toHaveBeenCalled();
  });

  it("labels the state exactly once and shows the delivery estimate", () => {
    setup(madeToOrder);

    // ONE "Por encargo": the availability badge beside the price. The notice is
    // headed "Entrega" (it carries the delivery estimate), and the size chip is
    // NOT suffixed with the state — the label is never repeated.
    const labels = screen.getAllByText("Por encargo");
    expect(labels).toHaveLength(1);
    expect(labels[0].tagName).toBe("SPAN");
    expect(screen.getByRole("button", { name: /100\s*ml/ })).not.toHaveTextContent(/Por encargo/);

    expect(screen.getByText("Entrega")).toBeInTheDocument();
    expect(screen.getByText("Tiempo estimado de entrega: 1 a 3 días")).toBeInTheDocument();
  });

  it("says the button opens WhatsApp, and never claims a message was sent", () => {
    setup(madeToOrder);

    // The visible label plus the screen-reader suffix: opening WhatsApp in a new
    // tab is the whole action — nothing is sent on the customer's behalf.
    expect(inquiry()).toHaveAccessibleName(
      /^Consultar disponibilidad\s*\(abre WhatsApp en una pestaña nueva\)$/
    );
    expect(screen.queryByText(/enviado|enviamos tu|mensaje enviado/i)).not.toBeInTheDocument();
  });

  it("has no quantity stepper and no wholesale tier, even for an eligible buyer", () => {
    setup({ ...madeToOrder, wholesale: true });

    expect(screen.queryByText("Cantidad")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Aumentar cantidad" })).not.toBeInTheDocument();
    expect(screen.queryByText("Tu precio mayorista")).not.toBeInTheDocument();
    expect(screen.queryByText(/mínimo mayorista/)).not.toBeInTheDocument();
  });

  it("with no inquiry link there is NO action at all - never a fallback to the cart", () => {
    setup({ variant: madeToOrder.variant, inquiryUrl: null });

    expect(inquiry()).not.toBeInTheDocument();
    expect(addToCart()).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Agregar|Agotado/ })).not.toBeInTheDocument();
  });
});

describe("PurchasePanel: sold out", () => {
  it("shows Agotado, a disabled button, and no inquiry", () => {
    const { onAddToCart } = setup({ variant: { stock: 0, supplier_available: false } });

    expect(screen.getAllByText("Agotado").length).toBeGreaterThanOrEqual(1);
    const button = screen.getByRole("button", { name: "Agotado" });
    expect(button).toBeDisabled();
    expect(inquiry()).not.toBeInTheDocument();
    expect(screen.queryByText(/Antes de finalizar tu compra/)).not.toBeInTheDocument();

    fireEvent.click(button);
    expect(onAddToCart).not.toHaveBeenCalled();
  });

  it("a variant with no supplier flag at all is sold out, not made to order", () => {
    setup({ variant: { stock: 0, supplier_available: undefined }, inquiryUrl: INQUIRY_URL });

    // Even if a caller wrongly passes a link, the panel keys off availability.
    expect(inquiry()).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Agotado" })).toBeDisabled();
  });

  it("a decant with liquid left in the pool is a normal sale, never made to order", () => {
    const { onAddToCart } = setup({
      variant: { product_type: "decant", size_ml: 5, stock: 0, supplier_available: true },
      poolMl: 40,
      inquiryUrl: INQUIRY_URL,
    });

    expect(inquiry()).not.toBeInTheDocument();
    expect(screen.queryByText("Por encargo")).not.toBeInTheDocument();
    fireEvent.click(addToCart()!);
    expect(onAddToCart).toHaveBeenCalledTimes(1);
  });

  it("a drained decant flagged supplier_available stays sold out", () => {
    setup({
      variant: { product_type: "decant", size_ml: 5, stock: 0, supplier_available: true },
      poolMl: 0,
      inquiryUrl: INQUIRY_URL,
    });

    expect(inquiry()).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Agotado" })).toBeDisabled();
  });
});

describe("PurchasePanel: decant combo", () => {
  function renderCombo(pools: number[], sizeMl = 5) {
    const variant = makeVariant({
      id: "combo-5",
      product_type: "decant_combo",
      size_ml: sizeMl,
      stock: 0,
      combo_components: pools.map((pool_ml) => ({ pool_ml })),
    });
    const product = makeProduct({
      name: "Combo Verano",
      product_variants: [variant],
      decant_stock_ml: 0,
      combo_items: [
        { productId: "p1", name: "Eros Flame", brand: "Versace", slug: "eros-flame", isListed: true, poolMl: pools[0] },
        { productId: "p2", name: "Odyssey Aqua", brand: "Armaf", slug: "odyssey-aqua", isListed: false, poolMl: pools[1] },
      ],
    });
    const availability = resolveAvailability(variant, product.decant_stock_ml);
    render(
      <PurchasePanel
        product={product}
        selectedVariant={variant}
        variants={[variant]}
        quantity={1}
        effectivePrice={9_000}
        hasOffer={false}
        availability={availability}
        inquiryUrl={null}
        availableStock={availability.units}
        wholesaleEligible={false}
        onSelectVariant={vi.fn()}
        onIncrement={vi.fn()}
        onDecrement={vi.fn()}
        onSetQuantity={vi.fn()}
        onAddToCart={vi.fn()}
      />
    );
  }

  it("lists the perfumes, links only listed ones, and states the ml of each", () => {
    renderCombo([40, 12]);
    expect(screen.getByText("Este combo incluye")).toBeInTheDocument();
    expect(screen.getByText("5 ml de cada perfume")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Eros Flame" })).toHaveAttribute("href", "/products/eros-flame");
    // A hidden perfume is named but never linked (its page would 404).
    expect(screen.getByText("Odyssey Aqua")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Odyssey Aqua" })).not.toBeInTheDocument();
    expect(screen.getByText("Combo de decants")).toBeInTheDocument();
    expect(addToCart()).toBeEnabled();
  });

  it("is sold out when one perfume cannot fill a unit, even if the hidden one is the short one", () => {
    renderCombo([40, 4]);
    expect(addToCart()).not.toBeInTheDocument();
    expect(screen.getAllByText("Agotado").length).toBeGreaterThan(0);
  });
});

describe("PurchasePanel: supplier-backed (bought like any bottle)", () => {
  it("offers the normal cart flow with no supplier label, no delivery box and no WhatsApp", () => {
    const { onAddToCart } = setup({ variant: { stock: 0, supplier_units: 2, supplier_available: true } });
    expect(screen.queryByText(/Envío extendido/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/proveedor/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Entrega")).not.toBeInTheDocument();
    expect(inquiry()).not.toBeInTheDocument();
    fireEvent.click(addToCart()!);
    expect(onAddToCart).toHaveBeenCalledTimes(1);
  });

  it("shows the owner's configured delivery note, and only that", () => {
    const variant = makeVariant({ id: "sel", size_ml: 100, stock: 0, supplier_units: 1 });
    const product = { ...makeProduct({ product_variants: [variant] }), supplier_delivery_note: "Entrega de 2 a 4 días hábiles." };
    const availability = resolveAvailability(variant, 0);
    render(
      <PurchasePanel
        product={product}
        selectedVariant={variant}
        variants={[variant]}
        quantity={1}
        effectivePrice={21_000}
        hasOffer={false}
        availability={availability}
        inquiryUrl={null}
        availableStock={availability.sellableUnits}
        wholesaleEligible={false}
        onSelectVariant={vi.fn()}
        onIncrement={vi.fn()}
        onDecrement={vi.fn()}
        onSetQuantity={vi.fn()}
        onAddToCart={vi.fn()}
      />
    );
    expect(screen.getByText(/Entrega de 2 a 4 días hábiles\./)).toBeInTheDocument();
    expect(screen.queryByText(/proveedor/i)).not.toBeInTheDocument();
  });

  it("an in-stock size shows no supplier note while the quantity fits KROV's own stock", () => {
    setup({ variant: { stock: 3, supplier_units: 2 } });
    expect(screen.queryByText(/proveedor/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Entrega")).not.toBeInTheDocument();
  });
});
