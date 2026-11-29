import { describe, expect, it } from "vitest";
import { renderPaymentConfirmedEmail, renderSinpeOrderPendingEmail } from "./orderEmails";
import type { OrderNotificationData } from "../types";

/** Admin e-mails: the owner must know exactly what to pour for a combo line. */

function data(): OrderNotificationData {
  return {
    id: "11111111-1111-1111-1111-111111111111",
    orderNumber: 1043,
    createdAt: "2026-11-28T15:00:00.000Z",
    paymentMethod: "card",
    paymentProvider: "onvo",
    paymentStatus: "paid",
    orderStatus: "pending",
    subtotal: 18_000,
    shippingCost: 0,
    discount: 0,
    total: 18_000,
    customer: { name: "Ana Solano", email: "ana@example.com", phone: "8888-8888" },
    shipping: {
      province: "San José",
      canton: "San José",
      district: "Carmen",
      address: "200m sur de la iglesia",
      reference: null,
    },
    items: [
      {
        productName: "Combo Verano",
        brandName: "KROV",
        productType: "decant_combo",
        sizeMl: 5,
        sku: "KRV-CMB-5",
        quantity: 2,
        unitPrice: 9_000,
        lineTotal: 18_000,
        comboContents: ["Armaf — Odyssey Aqua", "Versace — Eros Flame"],
      },
      {
        productName: "Aventus",
        brandName: "Creed",
        productType: "decant",
        sizeMl: 10,
        sku: "CR-AVE-10",
        quantity: 1,
        unitPrice: 20_000,
        lineTotal: 20_000,
      },
    ],
  };
}

describe("admin order e-mails — combo lines", () => {
  it("the text version lists one pour per perfume under the combo line", () => {
    const email = renderPaymentConfirmedEmail(data(), "https://krov.test/admin/orders/x");
    expect(email.text).toContain("Combo Verano (Combo de decants (c/u), 5 ml) x2");
    expect(email.text).toContain("      · 5 ml de Armaf — Odyssey Aqua");
    expect(email.text).toContain("      · 5 ml de Versace — Eros Flame");
  });

  it("the HTML version shows the contents; plain decants get no contents line", () => {
    const email = renderSinpeOrderPendingEmail(data(), "https://krov.test/admin/orders/x");
    expect(email.html).toContain("Incluye: Armaf — Odyssey Aqua · Versace — Eros Flame");
    expect(email.html.match(/Incluye:/g)).toHaveLength(1);
  });
});
