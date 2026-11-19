import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DrawAttempt, DrawDetail, DrawSummary } from "@/lib/giveaways/types";
import { drawStateFromOutcomes, NO_DRAW } from "@/lib/giveaways/drawState";

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  execute: vi.fn(),
  reject: vi.fn(),
  confirm: vi.fn(),
  publish: vi.fn(),
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: h.refresh }) }));
vi.mock("@/app/admin/giveaways/actions", () => ({
  executeDrawAction: h.execute,
  rejectCandidateAction: h.reject,
  confirmWinnerAction: h.confirm,
  setResultPublishedAction: h.publish,
}));

import DrawPanel from "./DrawPanel";

const GW = "33333333-3333-4333-8333-333333333333";
const CALC = "55555555-5555-4555-8555-555555555555";
const D1 = "88888888-8888-4888-8888-888888888881";
const D2 = "88888888-8888-4888-8888-888888888882";

function attempt(over: Partial<DrawAttempt> = {}): DrawAttempt {
  return {
    id: D1,
    draw_number: 1,
    outcome: "pending",
    executed_at: "2026-12-25T15:00:00Z",
    executed_by_name: "Admin Uno",
    winner_public_label: "@alpha",
    winner_source: "instagram",
    winner_identity_key: "instagram:alpha",
    winner_entries: 5,
    total_entries: 35,
    participant_count: 3,
    decided_at: null,
    decided_by_name: null,
    decision_note: null,
    ...over,
  };
}

function summary(over: Partial<DrawSummary> = {}): DrawSummary {
  return {
    giveaway: {
      id: GW,
      title: "Sorteo Navideño",
      status: "published",
      ends_at: "2026-12-24T23:59:00Z",
      config_version: 3,
      effective_status: "ended",
    },
    mode: "first",
    checks: {
      published: true,
      ended: true,
      has_calculation: true,
      config_current: true,
      imports_current: true,
      no_pending_imports: true,
      has_participants: true,
      no_pending_candidate: true,
    },
    calculation: { id: CALC, calculated_at: "2026-12-25T14:00:00Z", last_confirmed_at: "2026-12-25T14:30:00Z" },
    eligible_participants: 3,
    eligible_entries: 35,
    rejected_count: 0,
    top: [],
    attempts: [],
    draw: null,
    ...over,
  };
}

function detail(over: Partial<DrawDetail> = {}): DrawDetail {
  return {
    id: D1,
    giveaway_id: GW,
    draw_number: 1,
    outcome: "pending",
    decided_at: null,
    decided_by_name: null,
    decision_note: null,
    calculation_id: CALC,
    calculation_hash: "h",
    config_version: 3,
    request_id: "r",
    total_entries: 35,
    participant_count: 3,
    snapshot_hash: "abc",
    snapshot_hash_check: "abc",
    random_source: "pgcrypto.gen_random_bytes(6) + rejection sampling",
    random_sample_hex: "000000000002",
    rejected_samples: 0,
    winning_ticket: 2,
    winner_ordinal: 1,
    winner_participant_id: "p1",
    winner_identity_key: "instagram:alpha",
    winner_source: "instagram",
    winner_public_label: "@alpha",
    winner_contact: { username: "alpha", profile_url: "https://www.instagram.com/alpha" },
    winner_entries: 5,
    winner_ticket_from: 0,
    winner_ticket_to: 5,
    executed_by_name: "Admin Uno",
    executed_at: "2026-12-25T15:00:00Z",
    result_published_at: null,
    ...over,
  };
}

beforeEach(() => vi.clearAllMocks());

describe("DrawPanel — first draw", () => {
  it("draws a CANDIDATE only after the admin acknowledges the totals", async () => {
    h.execute.mockResolvedValue({ ok: true, message: "Candidato seleccionado." });
    render(<DrawPanel giveawayId={GW} summary={summary()} draw={null} />);
    const button = screen.getByRole("button", { name: /sortear candidato/i });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(button);
    await waitFor(() => expect(h.execute).toHaveBeenCalledTimes(1));
    expect(h.execute.mock.calls[0][0]).toMatchObject({
      giveawayId: GW,
      calculationId: CALC,
      expectedEntries: 35,
      expectedParticipants: 3,
    });
    expect(screen.queryByRole("button", { name: /confirmar ganador/i })).toBeNull();
  });

  it("a redraw gets a new request id (the old one would replay the rejected attempt)", async () => {
    h.execute.mockResolvedValue({ ok: true, message: "ok" });
    const { rerender } = render(<DrawPanel giveawayId={GW} summary={summary()} draw={null} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /sortear candidato/i }));
    await waitFor(() => expect(h.execute).toHaveBeenCalledTimes(1));

    const redraw = summary({
      mode: "redraw",
      rejected_count: 1,
      eligible_participants: 2,
      eligible_entries: 30,
      attempts: [attempt({ outcome: "rejected", decided_at: "2026-12-26T10:00:00Z", decision_note: "No respondió" })],
    });
    rerender(<DrawPanel giveawayId={GW} summary={redraw} draw={detail({ outcome: "rejected" })} />);
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /sortear nuevo candidato/i }));
    await waitFor(() => expect(h.execute).toHaveBeenCalledTimes(2));
    const [first, second] = h.execute.mock.calls.map((c) => c[0]);
    expect(second).toMatchObject({ expectedEntries: 30, expectedParticipants: 2 });
    expect(second.requestId).not.toBe(first.requestId);
  });
});

describe("DrawPanel — pending candidate", () => {
  const pending = () =>
    render(
      <DrawPanel
        giveawayId={GW}
        summary={summary({ mode: "pending", attempts: [attempt()], checks: { ...summary().checks, no_pending_candidate: false } })}
        draw={detail()}
      />
    );

  it("shows who to contact and offers confirm / discard, never a draw button", () => {
    pending();
    // Candidate card + attempt history.
    expect(screen.getAllByText("@alpha")).toHaveLength(2);
    expect(screen.getByRole("heading", { name: /candidato pendiente/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /@alpha en Instagram/i })).toHaveAttribute("href", "https://www.instagram.com/alpha");
    expect(screen.getByRole("button", { name: /confirmar ganador/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /descartar y volver a sortear/i })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /sortear candidato/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /publicar resultado/i })).toBeNull();
  });

  it("discarding requires a reason, then sends it", async () => {
    h.reject.mockResolvedValue({ ok: true, message: "Candidato descartado." });
    pending();
    fireEvent.click(screen.getByRole("button", { name: /descartar y volver a sortear/i }));
    const dialog = await screen.findByRole("dialog");
    const send = within(dialog).getByRole("button", { name: /descartar candidato/i });
    expect(send).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/motivo/i), { target: { value: "No respondió en 48 horas" } });
    fireEvent.click(send);
    await waitFor(() =>
      expect(h.reject).toHaveBeenCalledWith({ giveawayId: GW, drawId: D1, reason: "No respondió en 48 horas" })
    );
    await waitFor(() => expect(h.refresh).toHaveBeenCalled());
  });

  it("confirming sends the optional note (empty -> null)", async () => {
    h.confirm.mockResolvedValue({ ok: true, message: "Ganador confirmado." });
    pending();
    fireEvent.click(screen.getByRole("button", { name: /^confirmar ganador$/i }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /confirmar ganador/i }));
    await waitFor(() => expect(h.confirm).toHaveBeenCalledWith({ giveawayId: GW, drawId: D1, note: null }));
  });
});

describe("DrawPanel — confirmed winner", () => {
  it("shows the winner, the publish toggle and the full attempt history", () => {
    render(
      <DrawPanel
        giveawayId={GW}
        summary={summary({
          mode: "confirmed",
          rejected_count: 1,
          attempts: [
            attempt({ outcome: "rejected", decided_at: "2026-12-26T10:00:00Z", decision_note: "No respondió" }),
            attempt({
              id: D2,
              draw_number: 2,
              outcome: "confirmed",
              winner_public_label: "@beta",
              winner_identity_key: "tiktok:beta",
              winner_source: "tiktok",
              decided_at: "2026-12-27T10:00:00Z",
              decision_note: "Respondió por DM",
            }),
          ],
        })}
        draw={detail({
          id: D2,
          draw_number: 2,
          outcome: "confirmed",
          winner_public_label: "@beta",
          winner_identity_key: "tiktok:beta",
          winner_source: "tiktok",
          winner_contact: { username: "beta" },
          decided_at: "2026-12-27T10:00:00Z",
          decision_note: "Respondió por DM",
        })}
      />
    );
    expect(screen.getByRole("heading", { name: /ganador confirmado/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /publicar resultado/i })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /descartar/i })).toBeNull();
    const rows = screen.getAllByRole("row");
    expect(rows.map((r) => r.textContent)).toEqual(
      expect.arrayContaining([expect.stringMatching(/Descartado/), expect.stringMatching(/Ganador/)])
    );
    expect(screen.getByText("«No respondió»")).toBeInTheDocument();
  });
});

describe("drawStateFromOutcomes", () => {
  it("locks from the first attempt and tracks pending / confirmed", () => {
    expect(drawStateFromOutcomes([])).toEqual(NO_DRAW);
    expect(drawStateFromOutcomes(["pending"])).toEqual({ started: true, pendingCandidate: true, confirmed: false });
    expect(drawStateFromOutcomes(["rejected"])).toEqual({ started: true, pendingCandidate: false, confirmed: false });
    expect(drawStateFromOutcomes(["rejected", "confirmed"])).toEqual({ started: true, pendingCandidate: false, confirmed: true });
  });
});
