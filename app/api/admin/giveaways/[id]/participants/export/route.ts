import { NextResponse, type NextRequest } from "next/server";
import { requireGiveawayAdmin } from "@/features/giveaways/adminAuth";
import { csvDocument } from "@/lib/giveaways/csv";
import { describeGiveawayRpcError, isMissingMigrationError } from "@/lib/giveaways/errors";
import { ineligibleReasonLabel, SOURCE_LABEL } from "@/lib/giveaways/labels";
import { giveawayRpc } from "@/lib/giveaways/types";

/**
 * GET /api/admin/giveaways/:id/participants/export          participants + breakdown
 * GET /api/admin/giveaways/:id/participants/export?scope=draw  the frozen draw snapshot
 *
 * Admin only (checked here and again by the RPCs). Pages through the list RPCs
 * 1,000 rows at a time — PostgREST's max-rows — so large giveaways export in
 * full. Contains e-mails: never cached, always an attachment.
 */
export const runtime = "nodejs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 1000;
const MAX_ROWS = 250_000;

function fail(status: number, message: string) {
  return NextResponse.json({ ok: false, message }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) return fail(400, "Sorteo no válido.");
  const auth = await requireGiveawayAdmin();
  if (!auth.ok) return fail(auth.status, auth.message);

  const scope = request.nextUrl.searchParams.get("scope") === "draw" ? "draw" : "participants";
  const stamp = new Date().toISOString().slice(0, 10);
  let body: string;

  if (scope === "draw") {
    const draw = await giveawayRpc(auth.supabase, "admin_get_giveaway_draw", { p_giveaway_id: id });
    if (draw.error) return fail(500, describeGiveawayRpcError(draw.error, isMissingMigrationError));
    if (!draw.data) return fail(404, "Este sorteo todavía no se ha realizado.");

    const rows: unknown[][] = [];
    for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
      const { data, error } = await giveawayRpc(auth.supabase, "admin_list_giveaway_draw_entries", {
        p_draw_id: draw.data.id,
        p_limit: PAGE,
        p_offset: offset,
      });
      if (error) return fail(500, describeGiveawayRpcError(error, isMissingMigrationError));
      const page = data ?? [];
      for (const r of page) {
        rows.push([r.ordinal, r.identity_key, SOURCE_LABEL[r.source] ?? r.source, r.public_label, r.entries, r.ticket_from, r.ticket_to]);
      }
      if (page.length < PAGE) break;
    }
    body = csvDocument(
      ["orden", "identidad", "fuente", "etiqueta_publica", "participaciones", "boleto_desde", "boleto_hasta_excl"],
      rows
    );
  } else {
    const rows: unknown[][] = [];
    for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
      const { data, error } = await giveawayRpc(auth.supabase, "admin_list_giveaway_participants", {
        p_giveaway_id: id,
        p_source: null,
        p_search: null,
        p_eligibility: "all",
        p_min_entries: null,
        p_reason: null,
        p_limit: PAGE,
        p_offset: offset,
      });
      if (error) return fail(500, describeGiveawayRpcError(error, isMissingMigrationError));
      const page = data ?? [];
      for (const r of page) {
        rows.push([
          r.identity_key,
          SOURCE_LABEL[r.source] ?? r.source,
          r.source === "krov" ? r.email : r.username,
          r.full_name,
          r.profile_url,
          r.is_active ? "sí" : "no",
          r.is_eligible ? "sí" : "no",
          ineligibleReasonLabel(r.ineligible_reason),
          r.excluded_at ? "sí" : "no",
          r.exclusion_reason,
          r.base_entries,
          r.bonus_entries,
          r.total_entries,
          r.rank_level,
          r.updated_at,
        ]);
      }
      if (page.length < PAGE) break;
    }
    body = csvDocument(
      [
        "identidad",
        "fuente",
        "usuario_o_correo",
        "nombre",
        "perfil",
        "activo",
        "elegible",
        "motivo_no_elegible",
        "excluido",
        "motivo_exclusion",
        "participaciones_base",
        "participaciones_compras",
        "participaciones_total",
        "nivel_rango",
        "actualizado",
      ],
      rows
    );
  }

  return new NextResponse(body, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="sorteo-${id.slice(0, 8)}-${scope === "draw" ? "snapshot" : "participantes"}-${stamp}.csv"`,
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
