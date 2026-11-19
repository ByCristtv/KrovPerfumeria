import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/client", () => ({ supabase: { rpc } }));

import { getPublicGiveaway, getPublicGiveaways, mapPublicCard, mapPublicDetail } from "./publicGiveaways";

const raw = (overrides: Record<string, unknown> = {}) => ({
  id: "g1",
  slug: "navidad",
  title: "Navidad",
  short_description: "Corto",
  card_image_url: null,
  cover_image_url: "https://x/c.webp",
  prize_title: "Perfume",
  prize_value_crc: 50000,
  starts_at: "2026-12-01T06:00:00Z",
  ends_at: "2026-12-25T05:59:00Z",
  status: "active",
  audience: "public",
  eligible_ranks: [],
  display_order: 0,
  sources: ["krov", "instagram", "myspace"],
  winner: null,
  ...overrides,
});

beforeEach(() => rpc.mockReset());

describe("public payload mapping", () => {
  it("keeps only known, safe fields — anything else the RPC might return is dropped", () => {
    const card = mapPublicCard(raw({ email: "leak@x.com", created_by: "uuid", participants: [1] }))!;
    expect(card).not.toHaveProperty("email");
    expect(card).not.toHaveProperty("created_by");
    expect(card).not.toHaveProperty("participants");
    expect(card.sources).toEqual(["krov", "instagram"]);
  });

  it("unknown enum values degrade to safe defaults; broken rows are skipped", () => {
    expect(mapPublicCard(raw({ status: "weird", audience: "vip" }))).toMatchObject({ status: "ended", audience: "public" });
    expect(mapPublicCard({ title: "no id" })).toBeNull();
    expect(mapPublicCard(null)).toBeNull();
  });

  it("detail: purchase rule, steps and winner", () => {
    const detail = mapPublicDetail(
      raw({
        description: "Largo",
        prize_description: "",
        terms: "T",
        require_verified_email: true,
        source_rules: [{ source: "krov", base_entries: 2 }],
        purchase_rule: { metric: "order_count", period: "campaign", eligible_statuses: ["received", "pending"], tiers: [{ min_value: 1, entries: 4 }], max_entries: null },
        steps: [{ title: "Cuenta", description: "", image_url: null, is_required: true, validation_method: "hack" }],
        winner: { label: "@alpha", source: "instagram", drawn_at: "2026-12-26T00:00:00Z" },
      })
    )!;
    expect(detail.purchaseRule?.eligibleStatuses).toEqual(["received"]);
    expect(detail.steps[0].validationMethod).toBe("none");
    expect(detail.winner).toEqual({ label: "@alpha", source: "instagram", drawnAt: "2026-12-26T00:00:00Z" });
  });
});

describe("fetchers", () => {
  it("lists in public order", async () => {
    rpc.mockResolvedValue({
      data: [raw({ id: "old", status: "drawn" }), raw({ id: "now", status: "active" })],
      error: null,
    });
    const result = await getPublicGiveaways();
    expect(result.status === "ok" && result.giveaways.map((g) => g.id)).toEqual(["now", "old"]);
    expect(rpc).toHaveBeenCalledWith("get_public_giveaways", { p_active_only: false });
  });

  it("before the migrations are applied the storefront simply has no giveaways", async () => {
    rpc.mockResolvedValue({ data: null, error: { code: "PGRST202", message: "Could not find the function" } });
    expect(await getPublicGiveaway("navidad")).toEqual({ status: "not_found" });
  });

  it("an invalid slug never reaches the database", async () => {
    expect(await getPublicGiveaway("../admin")).toEqual({ status: "not_found" });
    expect(rpc).not.toHaveBeenCalled();
  });
});
