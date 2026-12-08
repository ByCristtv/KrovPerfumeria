"use server";

import { revalidatePath } from "next/cache";
import type { PostgrestError } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { validateXpAdjustment, type XpAdjustmentInput } from "@/lib/customers/xpAdjustment";
import { getRankFromXP, type UserRank } from "@/lib/rank";
import { getRankLadderSafe } from "@/features/loyalty/rankLadder";
import { rankingSettingsSchema } from "@/schemas/ranking";
import type { ActionResult } from "@/types/action";

type ServerSupabase = Awaited<ReturnType<typeof createClient>>;

export interface XpAdjustmentResult {
  delta: number;
  balance_before: number;
  balance_after: number;
  /** Null only if the ladder could not be read; the XP change still landed. */
  rank: UserRank | null;
}

/**
 * Add or deduct XP on a customer's balance.
 *
 * Defense in depth (same layering as the order / wholesale actions):
 *   1. proxy.ts keeps non-admins off /admin/* before the page renders.
 *   2. This action re-checks the caller's role — a server action can be POSTed
 *      directly, bypassing the proxy — and validates the untrusted input.
 *   3. admin_adjust_customer_xp() runs is_admin() itself and does the balance
 *      update + ledger insert atomically under a row lock. That is the real
 *      gate; nothing here writes to profiles directly.
 */
export async function adjustCustomerXpAction(
  userId: string,
  input: XpAdjustmentInput
): Promise<ActionResult<XpAdjustmentResult>> {
  if (typeof userId !== "string" || !isUuid(userId)) {
    return { ok: false, message: "ID de cliente inválido." };
  }
  if (!input || typeof input !== "object") {
    return { ok: false, message: "Datos del ajuste inválidos." };
  }

  const validation = validateXpAdjustment({
    direction: input.direction,
    amount: typeof input.amount === "number" || typeof input.amount === "string" ? input.amount : "",
    reason: typeof input.reason === "string" ? input.reason : null,
  });
  if (!validation.ok) {
    return { ok: false, message: validation.message };
  }

  const auth = await requireAdmin();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;

  const { data, error } = await supabase.rpc("admin_adjust_customer_xp", {
    p_user_id: userId,
    p_delta: validation.delta,
    p_reason: validation.reason ?? undefined,
  });

  if (error) {
    return rpcError(error);
  }

  const result = data as unknown as Omit<XpAdjustmentResult, "rank"> | null;
  const balanceAfter = result?.balance_after ?? 0;
  const ladder = await getRankLadderSafe();

  revalidatePath("/admin/clientes");
  revalidatePath(`/admin/clientes/${userId}`);

  return {
    ok: true,
    message:
      validation.delta > 0
        ? `Se sumaron ${formatXpAmount(validation.delta)} XP.`
        : `Se restaron ${formatXpAmount(-validation.delta)} XP.`,
    data: {
      delta: result?.delta ?? validation.delta,
      balance_before: result?.balance_before ?? balanceAfter - validation.delta,
      balance_after: balanceAfter,
      rank: ladder ? getRankFromXP(balanceAfter, ladder) : null,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Public profile (username + "perfil público" switch)
// ─────────────────────────────────────────────────────────────────────────────

export interface CustomerPublicProfileInput {
  /** Raw field value; "" means "no username" (same as the customer form). */
  username: string;
  /** The single public switch: leaderboard + findable in /friends. */
  isPublic: boolean;
  /** What the form was showing — the RPC refuses if the row moved since. */
  expectedUsername: string | null;
  expectedIsPublic: boolean;
}

export interface CustomerPublicProfileData {
  username: string | null;
  show_in_ranking: boolean;
  is_profile_public: boolean;
  changed: boolean;
}

/**
 * Assign / change a customer's username and make their profile public or
 * private on their behalf.
 *
 * Same layering as {@link adjustCustomerXpAction}: role re-check here, the
 * shared {@link rankingSettingsSchema} for the input (the exact rules the
 * customer's own /profile form uses — no second validation system), and the
 * admin-gated `admin_set_customer_public_profile` RPC as the real gate. The
 * RPC writes `show_in_ranking` and `is_profile_public` together, like the
 * customer's single switch, and the DB constraints + unique index decide
 * whether the username is acceptable.
 */
export async function updateCustomerPublicProfileAction(
  userId: string,
  input: CustomerPublicProfileInput
): Promise<ActionResult<CustomerPublicProfileData>> {
  if (typeof userId !== "string" || !isUuid(userId)) {
    return { ok: false, message: "ID de cliente inválido." };
  }
  if (
    !input ||
    typeof input !== "object" ||
    typeof input.username !== "string" ||
    typeof input.isPublic !== "boolean" ||
    typeof input.expectedIsPublic !== "boolean" ||
    !(input.expectedUsername === null || typeof input.expectedUsername === "string") ||
    (input.expectedUsername?.length ?? 0) > 100
  ) {
    return { ok: false, message: "Datos del perfil inválidos." };
  }

  const parsed = rankingSettingsSchema.safeParse({
    username: input.username,
    show_in_ranking: input.isPublic,
  });
  if (!parsed.success) {
    return { ok: false, message: parsed.error.issues[0]?.message ?? "Datos inválidos." };
  }

  const auth = await requireAdmin();
  if (!auth.ok) return auth.result;
  const { supabase } = auth;

  const { data, error } = await supabase.rpc("admin_set_customer_public_profile", {
    p_user_id: userId,
    // The RPC turns "" into NULL; the generated types model text args as string.
    p_username: parsed.data.username ?? "",
    p_is_public: parsed.data.show_in_ranking,
    p_expected_username: input.expectedUsername ?? "",
    p_expected_is_public: input.expectedIsPublic,
  });

  if (error) {
    if (/profile_changed/.test(error.message ?? "")) {
      // Re-render the page with the live values so the next attempt is informed.
      revalidatePath(`/admin/clientes/${userId}`);
    }
    return publicProfileRpcError(error);
  }

  const result = data as unknown as CustomerPublicProfileData | null;
  const saved: CustomerPublicProfileData = {
    username: result?.username ?? parsed.data.username,
    show_in_ranking: result?.show_in_ranking ?? parsed.data.show_in_ranking,
    is_profile_public: result?.is_profile_public ?? parsed.data.show_in_ranking,
    changed: result?.changed ?? true,
  };

  if (saved.changed) {
    // /ranking is ISR (revalidate = 60): publish the change immediately, the
    // same way the customer's own save does.
    revalidatePath("/ranking");
    revalidatePath("/admin/clientes");
    revalidatePath(`/admin/clientes/${userId}`);
  }

  return {
    ok: true,
    message: !saved.changed
      ? "No había cambios que guardar."
      : saved.show_in_ranking
        ? "Perfil público guardado. El cliente ya puede aparecer en el ranking."
        : saved.username === null
          ? "Nombre de usuario eliminado. El perfil quedó privado."
          : "Perfil privado guardado. El cliente no aparece en el ranking.",
    data: saved,
  };
}

/** Messages raised by admin_set_customer_public_profile (migration 20261208000300). */
function publicProfileRpcError(
  error: Pick<PostgrestError, "message"> & { code?: string }
): ActionResult<CustomerPublicProfileData> {
  const msg = error.message ?? "";

  // Same Postgres codes / copy as the customer's own save (app/profile/actions.ts).
  if (error.code === "23505") {
    return { ok: false, message: "Ese nombre de usuario ya está en uso. Elige otro." };
  }
  if (error.code === "23514") {
    return { ok: false, message: "El nombre de usuario no cumple el formato permitido." };
  }
  if (/Insufficient privilege/i.test(msg)) {
    return { ok: false, message: "No tienes permiso para realizar esta acción." };
  }
  if (/function .*admin_set_customer_public_profile.* does not exist|Could not find the function/i.test(msg)) {
    return {
      ok: false,
      message:
        "Falta aplicar la migración del perfil público (admin_set_customer_public_profile). Ejecútala en Supabase.",
    };
  }
  if (/profile_changed/.test(msg)) {
    return {
      ok: false,
      message:
        "El cliente cambió su perfil mientras lo editabas. Te mostramos los valores actuales; revísalos y guarda de nuevo.",
    };
  }
  if (/username_required_for_public_profile/.test(msg)) {
    return { ok: false, message: "Asigna un nombre de usuario para hacer público el perfil." };
  }
  if (/Customer not found/i.test(msg)) {
    return { ok: false, message: "El cliente ya no existe." };
  }

  console.error("[admin/clientes/actions] unexpected public-profile RPC error", error);
  return { ok: false, message: "No pudimos guardar el perfil público." };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The caller must be a signed-in admin. A server action can be POSTed
 * directly, so this re-checks what proxy.ts already enforced for the page; the
 * RPCs re-check again with is_admin().
 */
async function requireAdmin(): Promise<
  { ok: true; supabase: ServerSupabase } | { ok: false; result: ActionResult<never> }
> {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { ok: false, result: { ok: false, message: "Tu sesión expiró. Vuelve a iniciar sesión." } };
  }

  const { data: caller } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();
  if (caller?.role !== "admin") {
    return { ok: false, result: { ok: false, message: "No tienes permiso para realizar esta acción." } };
  }

  return { ok: true, supabase };
}

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

function formatXpAmount(n: number): string {
  return n.toLocaleString("en-US");
}

/** Messages raised by admin_adjust_customer_xp (migration 20261022000100). */
function rpcError(error: PostgrestError): ActionResult<XpAdjustmentResult> {
  const msg = error.message ?? "";

  if (/Insufficient privilege/i.test(msg)) {
    return { ok: false, message: "No tienes permiso para realizar esta acción." };
  }
  // Before the generic "not found" checks: the RPC itself may be missing.
  if (/function .*admin_adjust_customer_xp.* does not exist|Could not find the function/i.test(msg)) {
    return {
      ok: false,
      message:
        "Falta aplicar la migración de ajustes de XP (admin_adjust_customer_xp). Ejecútala en Supabase.",
    };
  }
  if (/cannot go negative/i.test(msg)) {
    return { ok: false, message: "El ajuste dejaría al cliente con XP negativo." };
  }
  if (/own XP/i.test(msg)) {
    return { ok: false, message: "No puedes ajustar tu propio XP." };
  }
  if (/Customer not found/i.test(msg)) {
    return { ok: false, message: "El cliente ya no existe." };
  }
  if (/Invalid XP amount/i.test(msg)) {
    return { ok: false, message: "Cantidad de XP inválida." };
  }
  if (/Reason too long/i.test(msg)) {
    return { ok: false, message: "El motivo es demasiado largo." };
  }

  console.error("[admin/clientes/actions] unexpected RPC error", error);
  return { ok: false, message: "No pudimos aplicar el ajuste de XP." };
}
