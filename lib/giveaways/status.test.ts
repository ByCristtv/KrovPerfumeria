import { describe, expect, it } from "vitest";
import { activeForCarousel, currentStatus, publicationState, resolveGiveawayStatus, sortPublicGiveaways } from "./status";
import type { GiveawayStatus } from "./types";

const T0 = Date.parse("2026-12-01T00:00:00Z");
const iso = (offsetHours: number) => new Date(T0 + offsetHours * 3_600_000).toISOString();

describe("resolveGiveawayStatus (mirrors SQL giveaway_effective_status)", () => {
  it("derives scheduled / active / ended from the dates", () => {
    expect(resolveGiveawayStatus("published", iso(1), iso(2), T0)).toBe("scheduled");
    expect(resolveGiveawayStatus("published", iso(-1), iso(1), T0)).toBe("active");
    expect(resolveGiveawayStatus("published", iso(-2), iso(0), T0)).toBe("ended"); // end is exclusive
  });

  it("stored terminal states win over the dates", () => {
    for (const stored of ["draft", "cancelled", "drawn"] as const) {
      expect(resolveGiveawayStatus(stored, iso(-1), iso(1), T0)).toBe(stored);
    }
  });
});

describe("currentStatus — an ISR page never shows an ended giveaway as active", () => {
  it("downgrades active and scheduled once the end passes", () => {
    expect(currentStatus({ status: "active", endsAt: iso(0) }, T0)).toBe("ended");
    expect(currentStatus({ status: "scheduled", endsAt: iso(-1) }, T0)).toBe("ended");
    expect(currentStatus({ status: "active", endsAt: iso(1) }, T0)).toBe("active");
  });

  it("never upgrades or touches terminal states", () => {
    expect(currentStatus({ status: "drawn", endsAt: iso(-5) }, T0)).toBe("drawn");
    expect(currentStatus({ status: "scheduled", endsAt: iso(5) }, T0)).toBe("scheduled");
  });
});

function card(id: string, status: GiveawayStatus, displayOrder: number, startsAt: string, endsAt: string) {
  return { id, status, displayOrder, startsAt, endsAt };
}

describe("sortPublicGiveaways", () => {
  it("active (priority, then soonest to close), scheduled, history (latest first), cancelled last", () => {
    const sorted = sortPublicGiveaways([
      card("old", "drawn", 0, iso(-100), iso(-50)),
      card("cancel", "cancelled", -5, iso(-10), iso(10)),
      card("soon", "scheduled", 0, iso(10), iso(20)),
      card("act-b", "active", 1, iso(-1), iso(5)),
      card("act-a", "active", 0, iso(-1), iso(30)),
      card("act-a2", "active", 0, iso(-1), iso(3)),
      card("recent", "ended", 0, iso(-30), iso(-1)),
    ]);
    expect(sorted.map((c) => c.id)).toEqual(["act-a2", "act-a", "act-b", "soon", "recent", "old", "cancel"]);
  });
});

describe("activeForCarousel", () => {
  it("keeps only giveaways still active at `now`, in priority order", () => {
    const list = [
      card("b", "active", 2, iso(-1), iso(5)),
      card("ended-meanwhile", "active", 0, iso(-5), iso(-1)),
      card("a", "active", 1, iso(-1), iso(5)),
      card("s", "scheduled", 0, iso(1), iso(5)),
    ];
    expect(activeForCarousel(list, T0).map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("publicationState", () => {
  it("draft: not visible, can publish", () => {
    expect(publicationState("draft", null, iso(5), T0)).toEqual({
      visible: false,
      scheduledPublication: false,
      ended: false,
      canPublish: true,
    });
  });

  it("future publication time: scheduled, not visible, can be re-timed", () => {
    expect(publicationState("published", iso(2), iso(5), T0)).toMatchObject({
      visible: false,
      scheduledPublication: true,
      canPublish: true,
    });
  });

  it("published in the past: visible; cancelled after publishing stays visible as history", () => {
    expect(publicationState("published", iso(-2), iso(5), T0)).toMatchObject({ visible: true, canPublish: false });
    expect(publicationState("cancelled", iso(-2), iso(5), T0).visible).toBe(true);
    expect(publicationState("cancelled", null, iso(5), T0).visible).toBe(false);
  });
});
