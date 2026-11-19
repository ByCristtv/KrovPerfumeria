"use server";

import { revalidatePath } from "next/cache";
import { requireGiveawayAdmin } from "@/features/giveaways/adminAuth";
import { describeGiveawayRpcError, isMissingMigrationError } from "@/lib/giveaways/errors";
import { fromZonedInputValue } from "@/lib/giveaways/datetime";
import { giveawayFormSchema, toSavePayload } from "@/lib/giveaways/schema";
import {
  giveawayRpc,
  type DrawResult,
  type GiveawayRpcError,
  type ParticipantDetail,
} from "@/lib/giveaways/types";
import type { ActionResult } from "@/types/action";

/**
 * Admin → Sorteos server actions.
 *
 * Every action re-checks the caller (a server action can be POSTed directly),
 * parses its untrusted input, and calls ONE SECURITY DEFINER RPC that checks
 * is_admin() again and owns the rule. Totals, eligibility and winners are
 * never accepted from the browser: the draw action only forwards the totals
 * the admin CONFIRMED, which the database compares with its own.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_RE.test(value);

function rpcFailure<T>(error: GiveawayRpcError, context: string): ActionResult<T> {
  if (!isMissingMigrationError(error) && !/^[a-z_]+(:|$)/.test(error.message ?? "")) {
    console.error(`[admin/giveaways] unexpected ${context} error`, error);
  }
  return { ok: false, message: describeGiveawayRpcError(error, isMissingMigrationError) };
}

/** Storefront surfaces that show giveaways: listing, detail pages, home carousel. */
function revalidatePublic(giveawayId?: string) {
  revalidatePath("/sorteos");
  revalidatePath("/sorteos/[slug]", "page");
  revalidatePath("/");
  revalidatePath("/admin/giveaways");
  if (giveawayId) revalidatePath(`/admin/giveaways/${giveawayId}`, "layout");
}

const invalid = <T>(): ActionResult<T> => ({ ok: false, message: "Datos inválidos. Recarga la página." });

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────

export async function saveGiveawayAction(input: {
  giveawayId: string | null;
  values: unknown;
  expectedUpdatedAt: string | null;
}): Promise<ActionResult<{ id: string; slug: string; updatedAt: string; configVersion: number }>> {
  if (!input || (input.giveawayId !== null && !isUuid(input.giveawayId))) return invalid();
  const parsed = giveawayFormSchema.safeParse(input.values);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, message: first ? `Revisa el formulario: ${first.message}` : "Revisa el formulario." };
  }

  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };

  const { data, error } = await giveawayRpc(auth.supabase, "admin_save_giveaway", {
    p_giveaway_id: input.giveawayId,
    p_payload: toSavePayload(parsed.data),
    p_expected_updated_at: input.giveawayId ? input.expectedUpdatedAt : null,
  });
  if (error || !data) return rpcFailure(error ?? { message: "empty" }, "save");

  revalidatePublic(data.id);
  return {
    ok: true,
    message: input.giveawayId ? "Sorteo guardado." : "Sorteo creado como borrador.",
    data: { id: data.id, slug: data.slug, updatedAt: data.updated_at, configVersion: data.config_version },
  };
}

export async function setGiveawayStatusAction(input: {
  giveawayId: string;
  action: "publish" | "unpublish" | "cancel";
  /** datetime-local (Costa Rica) for a scheduled publication; empty = now. */
  publishAt?: string | null;
  reason?: string | null;
}): Promise<ActionResult<{ status: string }>> {
  if (!input || !isUuid(input.giveawayId) || !["publish", "unpublish", "cancel"].includes(input.action)) {
    return invalid();
  }
  let publishAt: string | null = null;
  if (input.action === "publish" && input.publishAt) {
    publishAt = fromZonedInputValue(input.publishAt);
    if (!publishAt) return { ok: false, message: "La fecha de publicación no es válida." };
  }
  const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 500) : null;

  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };

  const { data, error } = await giveawayRpc(auth.supabase, "admin_set_giveaway_status", {
    p_giveaway_id: input.giveawayId,
    p_action: input.action,
    p_publish_at: publishAt,
    p_reason: reason,
  });
  if (error || !data) return rpcFailure(error ?? { message: "empty" }, "status");

  revalidatePublic(input.giveawayId);
  const message =
    input.action === "publish"
      ? publishAt && Date.parse(publishAt) > Date.now()
        ? "Publicación programada."
        : "Sorteo publicado."
      : input.action === "unpublish"
        ? "El sorteo volvió a borrador y ya no es público."
        : "Sorteo cancelado.";
  return { ok: true, message, data: { status: data.status } };
}

// ─────────────────────────────────────────────────────────────────────────────
// Participants
// ─────────────────────────────────────────────────────────────────────────────

export async function recalculateGiveawayAction(
  giveawayId: string
): Promise<ActionResult<{ changed: boolean; participants: number; entries: number }>> {
  if (!isUuid(giveawayId)) return invalid();
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };

  const { data, error } = await giveawayRpc(auth.supabase, "admin_recalculate_giveaway", { p_giveaway_id: giveawayId });
  if (error || !data) return rpcFailure(error ?? { message: "empty" }, "recalculate");

  revalidatePath(`/admin/giveaways/${giveawayId}`, "layout");
  return {
    ok: true,
    message: data.changed
      ? "Participantes recalculados."
      : "Sin cambios: la lista ya estaba al día (no se duplicó nada).",
    data: { changed: data.changed, participants: data.eligible_count, entries: data.total_entries },
  };
}

export async function applyImportAction(input: {
  giveawayId: string;
  batchId: string;
  expectedBaseBatchId: string | null;
}): Promise<ActionResult<{ recalculated: boolean }>> {
  if (
    !input ||
    !isUuid(input.giveawayId) ||
    !isUuid(input.batchId) ||
    (input.expectedBaseBatchId !== null && !isUuid(input.expectedBaseBatchId))
  ) {
    return invalid();
  }
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };

  const { error } = await giveawayRpc(auth.supabase, "admin_apply_giveaway_import", {
    p_batch_id: input.batchId,
    p_expected_base_batch_id: input.expectedBaseBatchId,
  });
  if (error) return rpcFailure(error, "apply import");

  // The snapshot changed; bring the participant list in line right away. The
  // import itself is already committed even if this step fails.
  const recalc = await giveawayRpc(auth.supabase, "admin_recalculate_giveaway", { p_giveaway_id: input.giveawayId });
  revalidatePath(`/admin/giveaways/${input.giveawayId}`, "layout");
  if (recalc.error) {
    return {
      ok: true,
      message: "Importación aplicada, pero el recálculo falló. Pulsa «Recalcular participantes».",
      data: { recalculated: false },
    };
  }
  return { ok: true, message: "Importación aplicada y participantes recalculados.", data: { recalculated: true } };
}

export async function cancelImportAction(input: { giveawayId: string; batchId: string }): Promise<ActionResult> {
  if (!input || !isUuid(input.giveawayId) || !isUuid(input.batchId)) return invalid();
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };
  const { error } = await giveawayRpc(auth.supabase, "admin_cancel_giveaway_import", { p_batch_id: input.batchId });
  if (error) return rpcFailure(error, "cancel import");
  revalidatePath(`/admin/giveaways/${input.giveawayId}`, "layout");
  return { ok: true, message: "Importación cancelada. El snapshot activo no cambió." };
}

export async function setParticipantExclusionAction(input: {
  giveawayId: string;
  participantId: string;
  excluded: boolean;
  reason: string;
}): Promise<ActionResult> {
  if (!input || !isUuid(input.giveawayId) || !isUuid(input.participantId) || typeof input.excluded !== "boolean") {
    return invalid();
  }
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 5 || reason.length > 500) {
    return { ok: false, message: "Escribe un motivo (entre 5 y 500 caracteres)." };
  }
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };
  const { error } = await giveawayRpc(auth.supabase, "admin_set_giveaway_participant_exclusion", {
    p_participant_id: input.participantId,
    p_excluded: input.excluded,
    p_reason: reason,
  });
  if (error) return rpcFailure(error, "exclusion");
  revalidatePath(`/admin/giveaways/${input.giveawayId}`, "layout");
  return { ok: true, message: input.excluded ? "Participante excluido del sorteo." : "Participante reincorporado." };
}

export async function getParticipantDetailAction(participantId: string): Promise<ActionResult<ParticipantDetail>> {
  if (!isUuid(participantId)) return invalid();
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };
  const { data, error } = await giveawayRpc(auth.supabase, "admin_get_giveaway_participant", {
    p_participant_id: participantId,
  });
  if (error || !data) return rpcFailure(error ?? { message: "empty" }, "participant detail");
  return { ok: true, message: "", data };
}

// ─────────────────────────────────────────────────────────────────────────────
// Draw
// ─────────────────────────────────────────────────────────────────────────────

export async function executeDrawAction(input: {
  giveawayId: string;
  calculationId: string;
  expectedEntries: number;
  expectedParticipants: number;
  /** Generated once per confirmation dialog: a retry returns the same draw. */
  requestId: string;
}): Promise<ActionResult<DrawResult>> {
  if (
    !input ||
    !isUuid(input.giveawayId) ||
    !isUuid(input.calculationId) ||
    !isUuid(input.requestId) ||
    !Number.isSafeInteger(input.expectedEntries) ||
    !Number.isSafeInteger(input.expectedParticipants) ||
    input.expectedEntries < 1 ||
    input.expectedParticipants < 1
  ) {
    return invalid();
  }
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };

  const { data, error } = await giveawayRpc(auth.supabase, "admin_execute_giveaway_draw", {
    p_giveaway_id: input.giveawayId,
    p_calculation_id: input.calculationId,
    p_expected_entries: input.expectedEntries,
    p_expected_participants: input.expectedParticipants,
    p_request_id: input.requestId,
  });
  if (error || !data) return rpcFailure(error ?? { message: "empty" }, "draw");

  revalidatePublic(input.giveawayId);
  return {
    ok: true,
    message: data.replayed
      ? "Este intento ya se había ejecutado: es el mismo candidato."
      : "Candidato seleccionado. Contáctalo antes de confirmarlo como ganador.",
    data,
  };
}

/** The candidate did not answer (or is not a real account): out, with a reason. */
export async function rejectCandidateAction(input: {
  giveawayId: string;
  drawId: string;
  reason: string;
}): Promise<ActionResult<{ remainingParticipants: number; remainingEntries: number }>> {
  if (!input || !isUuid(input.giveawayId) || !isUuid(input.drawId)) return invalid();
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (reason.length < 5 || reason.length > 500) {
    return { ok: false, message: "Escribe un motivo (entre 5 y 500 caracteres)." };
  }
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };
  const { data, error } = await giveawayRpc(auth.supabase, "admin_reject_giveaway_candidate", {
    p_draw_id: input.drawId,
    p_reason: reason,
  });
  if (error || !data) return rpcFailure(error ?? { message: "empty" }, "reject candidate");
  revalidatePath(`/admin/giveaways/${input.giveawayId}`, "layout");
  return {
    ok: true,
    message: data.replayed ? "Ese candidato ya estaba descartado." : "Candidato descartado. Ya puedes volver a sortear.",
    data: { remainingParticipants: Number(data.remaining_participants), remainingEntries: Number(data.remaining_entries) },
  };
}

/** The candidate answered: they are the winner, and the giveaway is final. */
export async function confirmWinnerAction(input: {
  giveawayId: string;
  drawId: string;
  note: string | null;
}): Promise<ActionResult> {
  if (!input || !isUuid(input.giveawayId) || !isUuid(input.drawId)) return invalid();
  if (input.note !== null && typeof input.note !== "string") return invalid();
  const note = input.note?.trim() || null;
  if (note && note.length > 500) return { ok: false, message: "La nota admite hasta 500 caracteres." };
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };
  const { data, error } = await giveawayRpc(auth.supabase, "admin_confirm_giveaway_winner", {
    p_draw_id: input.drawId,
    p_note: note,
  });
  if (error || !data) return rpcFailure(error ?? { message: "empty" }, "confirm winner");
  revalidatePublic(input.giveawayId);
  return {
    ok: true,
    message: data.replayed ? "Este ganador ya estaba confirmado." : "Ganador confirmado. El sorteo quedó finalizado.",
  };
}

export async function setResultPublishedAction(input: {
  giveawayId: string;
  published: boolean;
}): Promise<ActionResult> {
  if (!input || !isUuid(input.giveawayId) || typeof input.published !== "boolean") return invalid();
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return { ok: false, message: auth.message };
  const { error } = await giveawayRpc(auth.supabase, "admin_set_giveaway_result_published", {
    p_giveaway_id: input.giveawayId,
    p_published: input.published,
  });
  if (error) return rpcFailure(error, "publish result");
  revalidatePublic(input.giveawayId);
  return { ok: true, message: input.published ? "Resultado publicado." : "Resultado ocultado." };
}
