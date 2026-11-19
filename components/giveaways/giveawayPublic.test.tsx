import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import GiveawayCard from "./GiveawayCard";
import ParticipationRules, { stepValue } from "./ParticipationRules";
import RichText from "./RichText";
import type { PublicGiveawayCard, PublicGiveawayDetail } from "@/lib/giveaways/types";

const card = (overrides: Partial<PublicGiveawayCard> = {}): PublicGiveawayCard => ({
  id: "g1",
  slug: "navidad",
  title: "Sorteo de Navidad",
  shortDescription: "Un perfume para ti.",
  cardImageUrl: null,
  coverImageUrl: null,
  prizeTitle: "Un perfume a elección",
  prizeValueCrc: 50000,
  startsAt: "2026-12-01T06:00:00Z",
  endsAt: "2099-12-25T05:59:00Z",
  status: "active",
  audience: "public",
  eligibleRanks: [],
  displayOrder: 0,
  sources: ["krov", "instagram"],
  winner: null,
  ...overrides,
});

const detail = (overrides: Partial<PublicGiveawayDetail> = {}): PublicGiveawayDetail => ({
  ...card(),
  description: "",
  prizeDescription: "",
  terms: "",
  requireVerifiedEmail: true,
  sourceRules: [
    { source: "krov", baseEntries: 1 },
    { source: "instagram", baseEntries: 2 },
  ],
  purchaseRule: {
    metric: "order_count",
    period: "campaign",
    periodFrom: null,
    periodTo: null,
    eligibleStatuses: ["received", "shipped"],
    countWholesaleOrders: true,
    maxEntries: null,
    tiers: [
      { minValue: 1, entries: 4 },
      { minValue: 2, entries: 8 },
      { minValue: 4, entries: 12 },
      { minValue: 7, entries: 20 },
    ],
  },
  steps: [
    { title: "Crea tu cuenta", description: "", imageUrl: null, isRequired: true, validationMethod: "krov_account" },
    { title: "Síguenos en Instagram", description: "", imageUrl: null, isRequired: true, validationMethod: "instagram_follower" },
    { title: "Compra", description: "", imageUrl: null, isRequired: false, validationMethod: "purchase_history" },
    { title: "Comparte la publicación", description: "", imageUrl: null, isRequired: false, validationMethod: "none" },
  ],
  ...overrides,
});

describe("GiveawayCard", () => {
  it('offers "Ver sorteo" — never an enrollment action', () => {
    render(<GiveawayCard card={card()} />);
    expect(screen.getByRole("link", { name: "Ver sorteo: Sorteo de Navidad" })).toHaveAttribute("href", "/sorteos/navidad");
    expect(screen.queryByText(/participar ahora|inscrib/i)).toBeNull();
  });

  it("shows prize, audience, end date and status", () => {
    render(<GiveawayCard card={card({ audience: "ranks", eligibleRanks: [{ level: 4, name: "Alquimista" }] })} />);
    expect(screen.getByText(/Un perfume a elección/)).toBeInTheDocument();
    expect(screen.getByText("Rangos: Alquimista")).toBeInTheDocument();
    expect(screen.getByText(/Cierra el/)).toBeInTheDocument();
    expect(screen.getByText("Activo")).toBeInTheDocument();
  });

  it("shows a published winner label", () => {
    render(<GiveawayCard card={card({ status: "drawn", winner: { label: "@alpha", source: "instagram", drawnAt: "x" } })} />);
    expect(screen.getByText("@alpha")).toBeInTheDocument();
  });
});

describe("ParticipationRules", () => {
  it("explains automatic participation, sources and separate identities", () => {
    render(<ParticipationRules giveaway={detail()} />);
    expect(screen.getByText(/No tienes que inscribirte/)).toBeInTheDocument();
    expect(screen.getByText(/No se vinculan entre sí/)).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull(); // nothing to "join"
  });

  it("renders the purchase tiers as configured", () => {
    render(<ParticipationRules giveaway={detail()} />);
    expect(screen.getByText("2–3 compras")).toBeInTheDocument();
    expect(screen.getByText("7+ compras")).toBeInTheDocument();
    expect(screen.getByText(/nunca los pendientes, cancelados, rechazados o\s+reembolsados/)).toBeInTheDocument();
  });

  it("never claims an informational step is verified", () => {
    render(<ParticipationRules giveaway={detail()} />);
    expect(screen.getByText(/Paso informativo: no se verifica automáticamente/)).toBeInTheDocument();
  });

  it("step values come from the linked source / rule, not a second copy", () => {
    const g = detail();
    expect(g.steps.map((s) => stepValue(s, g))).toEqual([
      "+1 participación",
      "+2 participaciones",
      "Hasta +20 participaciones",
      null,
    ]);
    const capped = detail({ purchaseRule: { ...detail().purchaseRule!, maxEntries: 10 } });
    expect(stepValue(capped.steps[2], capped)).toBe("Hasta +10 participaciones");
  });
});

describe("RichText", () => {
  it("renders admin text as text, never as HTML", () => {
    const { container } = render(<RichText text={'<img src=x onerror="alert(1)">\n\n- uno'} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(container.querySelectorAll("li")).toHaveLength(1);
  });
});
