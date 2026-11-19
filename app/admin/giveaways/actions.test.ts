import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeSupabaseMock, type SupabaseMockConfig } from "@/test/helpers/supabaseMock";

const { createClientMock, revalidatePathMock } = vi.hoisted(() => ({
  createClientMock: vi.fn(),
  revalidatePathMock: vi.fn(),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: createClientMock }));
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));

import {
  applyImportAction,
  cancelImportAction,
  confirmWinnerAction,
  executeDrawAction,
  getParticipantDetailAction,
  recalculateGiveawayAction,
  rejectCandidateAction,
  saveGiveawayAction,
  setGiveawayStatusAction,
  setParticipantExclusionAction,
  setResultPublishedAction,
} from "./actions";
import { emptyGiveawayForm } from "@/lib/giveaways/schema";

const ADMIN = "22222222-2222-4222-8222-222222222222";
const GW = "33333333-3333-4333-8333-333333333333";
const PART = "44444444-4444-4444-8444-444444444444";
const CALC = "55555555-5555-4555-8555-555555555555";
const REQ = "66666666-6666-4666-8666-666666666666";
const BATCH = "77777777-7777-4777-8777-777777777777";
const DRAW = "88888888-8888-4888-8888-888888888888";

const formValues = () => ({
  ...emptyGiveawayForm(),
  title: "Sorteo de Navidad",
  slug: "sorteo-de-navidad",
  prizeTitle: "Perfume",
  startsAt: "2026-12-01T00:00",
  endsAt: "2026-12-24T23:59",
});

function as(role: "admin" | "customer" | null, rpc?: SupabaseMockConfig["rpc"]) {
  const mock = makeSupabaseMock({
    user: role ? { id: ADMIN } : null,
    profileRole: role,
    rpc,
  });
  createClientMock.mockReturnValue(mock.client);
  return mock;
}

beforeEach(() => vi.clearAllMocks());

const calls: Array<[string, () => Promise<{ ok: boolean; message: string }>]> = [
  ["save", () => saveGiveawayAction({ giveawayId: null, values: formValues(), expectedUpdatedAt: null })],
  ["status", () => setGiveawayStatusAction({ giveawayId: GW, action: "publish" })],
  ["recalculate", () => recalculateGiveawayAction(GW)],
  ["apply import", () => applyImportAction({ giveawayId: GW, batchId: BATCH, expectedBaseBatchId: null })],
  ["cancel import", () => cancelImportAction({ giveawayId: GW, batchId: BATCH })],
  ["exclude", () => setParticipantExclusionAction({ giveawayId: GW, participantId: PART, excluded: true, reason: "Cuenta falsa" })],
  ["detail", () => getParticipantDetailAction(PART)],
  [
    "draw",
    () =>
      executeDrawAction({ giveawayId: GW, calculationId: CALC, expectedEntries: 10, expectedParticipants: 2, requestId: REQ }),
  ],
  ["publish result", () => setResultPublishedAction({ giveawayId: GW, published: true })],
  ["reject candidate", () => rejectCandidateAction({ giveawayId: GW, drawId: DRAW, reason: "No respondió en 48 h" })],
  ["confirm winner", () => confirmWinnerAction({ giveawayId: GW, drawId: DRAW, note: null })],
];

describe("authorization — every giveaway action", () => {
  it.each(calls)("%s: refuses a signed-out caller and never reaches the database RPC", async (_n, call) => {
    const mock = as(null);
    const res = await call();
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/sesión/i);
    expect(mock.client.rpc).not.toHaveBeenCalled();
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it.each(calls)("%s: refuses a customer", async (_n, call) => {
    const mock = as("customer");
    const res = await call();
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/permiso/i);
    expect(mock.client.rpc).not.toHaveBeenCalled();
  });
});

describe("input validation happens before any RPC", () => {
  it("rejects non-UUID ids", async () => {
    const mock = as("admin");
    expect((await recalculateGiveawayAction("1; drop table")).ok).toBe(false);
    expect((await setResultPublishedAction({ giveawayId: "x", published: true })).ok).toBe(false);
    expect(mock.client.rpc).not.toHaveBeenCalled();
  });

  it("rejects an invalid form with the schema's message", async () => {
    const mock = as("admin");
    const res = await saveGiveawayAction({
      giveawayId: null,
      values: { ...formValues(), audience: "registered", sources: { ...formValues().sources, tiktok: { enabled: true, baseEntries: 1 } } },
      expectedUpdatedAt: null,
    });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/KROV/);
    expect(mock.client.rpc).not.toHaveBeenCalled();
  });

  it("an exclusion needs a real reason", async () => {
    const mock = as("admin");
    const res = await setParticipantExclusionAction({ giveawayId: GW, participantId: PART, excluded: true, reason: "x" });
    expect(res.ok).toBe(false);
    expect(mock.client.rpc).not.toHaveBeenCalled();
  });

  it("the draw refuses non-integer or empty totals", async () => {
    const mock = as("admin");
    for (const expectedEntries of [0, 1.5, Number.NaN]) {
      const res = await executeDrawAction({ giveawayId: GW, calculationId: CALC, expectedEntries, expectedParticipants: 1, requestId: REQ });
      expect(res.ok).toBe(false);
    }
    expect(mock.client.rpc).not.toHaveBeenCalled();
  });
});

describe("winner confirmation", () => {
  it("rejecting needs a real reason and a draw id, checked before any RPC", async () => {
    const mock = as("admin");
    expect((await rejectCandidateAction({ giveawayId: GW, drawId: DRAW, reason: "  no " })).ok).toBe(false);
    expect((await rejectCandidateAction({ giveawayId: GW, drawId: "x", reason: "No respondió" })).ok).toBe(false);
    expect((await confirmWinnerAction({ giveawayId: GW, drawId: DRAW, note: "x".repeat(501) })).ok).toBe(false);
    expect(mock.client.rpc).not.toHaveBeenCalled();
  });

  it("reject forwards only the draw id and the trimmed reason; the database owns the redraw pool", async () => {
    const mock = as("admin", () => ({
      data: { draw_id: DRAW, outcome: "rejected", replayed: false, remaining_participants: 2, remaining_entries: 30 },
      error: null,
    }));
    const res = await rejectCandidateAction({ giveawayId: GW, drawId: DRAW, reason: "  No respondió en 48 h  " });
    expect(mock.captured.rpc).toEqual({
      name: "admin_reject_giveaway_candidate",
      args: { p_draw_id: DRAW, p_reason: "No respondió en 48 h" },
    });
    expect(res).toMatchObject({ ok: true, data: { remainingParticipants: 2, remainingEntries: 30 } });
    expect(res.message).toMatch(/volver a sortear/i);
  });

  it("confirm finalizes, revalidates the storefront, and sends an empty note as null", async () => {
    const mock = as("admin", () => ({
      data: { draw_id: DRAW, outcome: "confirmed", replayed: false, draw_number: 2 },
      error: null,
    }));
    const res = await confirmWinnerAction({ giveawayId: GW, drawId: DRAW, note: "   " });
    expect(mock.captured.rpc).toEqual({ name: "admin_confirm_giveaway_winner", args: { p_draw_id: DRAW, p_note: null } });
    expect(res).toEqual({ ok: true, message: "Ganador confirmado. El sorteo quedó finalizado." });
    expect(revalidatePathMock).toHaveBeenCalledWith("/sorteos");
  });

  it("a new draw while a candidate is pending is explained, not hidden", async () => {
    as("admin", () => ({ data: null, error: { message: "giveaway_candidate_pending" } }));
    const res = await executeDrawAction({ giveawayId: GW, calculationId: CALC, expectedEntries: 35, expectedParticipants: 3, requestId: REQ });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/candidato pendiente/i);
  });

  it("a successful draw says it is a candidate to contact, not a winner", async () => {
    as("admin", () => ({ data: { draw_id: "d", replayed: false, draw_number: 1, outcome: "pending" }, error: null }));
    const res = await executeDrawAction({ giveawayId: GW, calculationId: CALC, expectedEntries: 35, expectedParticipants: 3, requestId: REQ });
    expect(res.message).toMatch(/Candidato seleccionado/);
  });
});

describe("admin happy paths", () => {
  it("save sends the SQL payload with UTC instants and revalidates the storefront", async () => {
    const mock = as("admin", () => ({
      data: { id: GW, slug: "sorteo-de-navidad", updated_at: "2026-11-18T00:00:00Z", config_version: 1 },
      error: null,
    }));
    const res = await saveGiveawayAction({ giveawayId: null, values: formValues(), expectedUpdatedAt: null });
    expect(res.ok).toBe(true);
    const { name, args } = mock.captured.rpc!;
    expect(name).toBe("admin_save_giveaway");
    expect(args.p_giveaway_id).toBeNull();
    expect(args.p_payload.starts_at).toBe("2026-12-01T06:00:00.000Z");
    expect(args.p_payload.sources.krov).toEqual({ enabled: true, base_entries: 1 });
    expect(revalidatePathMock).toHaveBeenCalledWith("/sorteos");
    expect(revalidatePathMock).toHaveBeenCalledWith("/");
  });

  it("the draw only forwards what the admin confirmed — the database picks the winner", async () => {
    const mock = as("admin", () => ({
      data: { draw_id: "d", replayed: false, winner_public_label: "@alpha" },
      error: null,
    }));
    await executeDrawAction({ giveawayId: GW, calculationId: CALC, expectedEntries: 35, expectedParticipants: 3, requestId: REQ });
    expect(mock.captured.rpc).toEqual({
      name: "admin_execute_giveaway_draw",
      args: {
        p_giveaway_id: GW,
        p_calculation_id: CALC,
        p_expected_entries: 35,
        p_expected_participants: 3,
        p_request_id: REQ,
      },
    });
    // No ticket, seed or winner is ever sent from the app.
    expect(Object.keys(mock.captured.rpc!.args)).not.toContain("p_ticket");
  });

  it("database errors become Spanish messages, never SQL text", async () => {
    as("admin", () => ({ data: null, error: { message: "giveaway_already_drawn" } }));
    const res = await executeDrawAction({ giveawayId: GW, calculationId: CALC, expectedEntries: 35, expectedParticipants: 3, requestId: REQ });
    expect(res).toEqual({ ok: false, message: "Este sorteo ya tiene ganador." });
  });

  it("applying an import recalculates right after; a failed recalculation is reported, not hidden", async () => {
    const names: string[] = [];
    as("admin", (name) => {
      names.push(name);
      return name === "admin_recalculate_giveaway"
        ? { data: null, error: { message: "boom" } }
        : { data: { batch_id: BATCH }, error: null };
    });
    const res = await applyImportAction({ giveawayId: GW, batchId: BATCH, expectedBaseBatchId: null });
    expect(names).toEqual(["admin_apply_giveaway_import", "admin_recalculate_giveaway"]);
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/recálculo falló/);
  });
});
