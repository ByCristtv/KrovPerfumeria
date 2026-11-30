import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import CouponCard from "./CouponCard";
import { userCoupon } from "@/test/helpers/couponFixtures";
import { renderWithLadder } from "@/test/helpers/rankLadder";

/**
 * "Mis cupones" cards. Since migration 20261129000100 a level coupon is the
 * customer's the moment it is issued: no card may offer a claim action, and a
 * spendable coupon reads "Disponible" whether the database stored it as
 * 'claimed' (new) or 'unlocked' (issued before automatic assignment).
 */

const NOW = new Date("2026-11-29T12:00:00Z");

function renderCard(coupon: ReturnType<typeof userCoupon>) {
  renderWithLadder(
    <ul>
      <CouponCard coupon={coupon} now={NOW} />
    </ul>
  );
}

describe("CouponCard", () => {
  it.each(["claimed", "unlocked"] as const)(
    "shows a '%s' coupon as available, ready to use, with no claim button",
    (status) => {
      renderCard(userCoupon("c1", "Cupón Conocedor", {}, status));

      expect(screen.getByText("Disponible")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Usar ahora" })).toHaveAttribute("href", "/products");
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      expect(screen.queryByText(/reclam/i)).not.toBeInTheDocument();
      expect(screen.queryByText("Nuevo")).not.toBeInTheDocument();
    }
  );

  it("shows the discount, conditions and expiry of an available coupon", () => {
    renderCard(userCoupon("c1", "Cupón Conocedor", {}, "claimed", "2026-12-31T12:00:00Z"));

    expect(screen.getByText("8%")).toBeInTheDocument();
    expect(screen.getByText(/Compra mínima/)).toBeInTheDocument();
    expect(screen.getByText("Un solo uso")).toBeInTheDocument();
    expect(screen.getByText(/Válido hasta el/)).toBeInTheDocument();
  });

  it("keeps a used coupon used — no way to use it again", () => {
    const used = {
      ...userCoupon("c1", "Cupón Conocedor", {}, "used"),
      usedAt: "2026-11-01T00:00:00Z",
      paymentConfirmedAt: "2026-11-01T00:05:00Z",
    };
    renderCard(used);

    expect(screen.getByText("Usado")).toBeInTheDocument();
    expect(screen.queryByText("Disponible")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Usar ahora" })).not.toBeInTheDocument();
  });

  it("marks a coupon on hold for an unpaid order as in use", () => {
    const held = {
      ...userCoupon("c1", "Cupón Conocedor", {}, "used"),
      usedAt: "2026-11-28T00:00:00Z",
    };
    renderCard(held);

    expect(screen.getByText("En uso")).toBeInTheDocument();
    expect(screen.getByText(/vuelve a estar disponible/)).toBeInTheDocument();
  });

  it("treats an available coupon past its deadline as expired, even before the sweep", () => {
    renderCard(userCoupon("c1", "Cupón Conocedor", {}, "unlocked", "2026-11-01T00:00:00Z"));

    expect(screen.getByText("Vencido")).toBeInTheDocument();
    expect(screen.queryByText("Disponible")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Usar ahora" })).not.toBeInTheDocument();
  });
});
