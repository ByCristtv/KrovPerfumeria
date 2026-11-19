import { createClient } from "@/lib/supabase/server";

/**
 * Server-side admin gate for giveaway actions and route handlers.
 *
 * Defense in depth, the same layering as every other admin surface:
 *   1. proxy.ts keeps non-admins off /admin/* pages (NOT /api/*).
 *   2. This re-checks the caller — a server action or route handler can be
 *      called directly.
 *   3. The SECURITY DEFINER RPCs check public.is_admin() themselves and are the
 *      real gate. The service-role key is never used for giveaways.
 */
export type GiveawayServerClient = Awaited<ReturnType<typeof createClient>>;

export type AdminGate =
  | { ok: true; supabase: GiveawayServerClient; userId: string }
  | { ok: false; status: 401 | 403; message: string };

export async function requireGiveawayAdmin(): Promise<AdminGate> {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return { ok: false, status: 401, message: "Tu sesión expiró. Vuelve a iniciar sesión." };
  }
  const { data: caller } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (caller?.role !== "admin") {
    return { ok: false, status: 403, message: "No tienes permiso para realizar esta acción." };
  }
  return { ok: true, supabase, userId: user.id };
}

/**
 * Same-origin check for state-changing route handlers (a second layer over
 * SameSite=Lax cookies). Compared by host against the forwarded host, as the
 * avatar route does, so it also works behind a tunnel/proxy.
 */
export function isSameOrigin(headers: Headers): boolean {
  const origin = headers.get("origin");
  if (!origin) return true;
  const requestHost = headers.get("x-forwarded-host") ?? headers.get("host");
  try {
    return new URL(origin).host === requestHost;
  } catch {
    return false;
  }
}
