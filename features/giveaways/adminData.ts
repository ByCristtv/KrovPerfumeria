import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { paginate, type Paginated } from "@/lib/pagination";
import { describeGiveawayRpcError, isMissingMigrationError } from "@/lib/giveaways/errors";
import { toZonedInputValue } from "@/lib/giveaways/datetime";
import { resolveGiveawayStatus } from "@/lib/giveaways/status";
import { NO_DRAW, drawStateFromOutcomes, type DrawState } from "@/lib/giveaways/drawState";
import type { GiveawayFormValues } from "@/lib/giveaways/schema";
import {
  giveawayRpc,
  type DrawDetail,
  type DrawSummary,
  type GiveawaySource,
  type GiveawayStatus,
  type GiveawayStoredStatus,
  type ParticipantRow,
  type ParticipantsOverview,
} from "@/lib/giveaways/types";

/**
 * Admin reads for /admin/giveaways. Request-scoped (cookie) client: RLS lets
 * only admins read these tables, and the admin RPCs check is_admin() again.
 *
 * The giveaway tables are not in types/database.ts until the migrations are
 * applied and `pnpm update-types` runs, so table reads go through an untyped
 * view of the same client (`tables`) and are re-shaped here.
 */

type Row = Record<string, unknown>;

/** The same authenticated client, without the generated schema types (see above). */
function tables(client: Awaited<ReturnType<typeof createClient>>): SupabaseClient {
  return client as unknown as SupabaseClient;
}

export type AdminRead<T> = { ok: true; data: T } | { ok: false; message: string; missingMigration: boolean };

function failure<T>(error: { code?: string; message: string }): AdminRead<T> {
  const missing = isMissingMigrationError(error);
  if (!missing) console.error("[admin/giveaways] read failed:", error.message);
  return { ok: false, message: describeGiveawayRpcError(error, isMissingMigrationError), missingMigration: missing };
}

export interface AdminGiveawayListItem {
  id: string;
  slug: string;
  title: string;
  storedStatus: GiveawayStoredStatus;
  status: GiveawayStatus;
  startsAt: string;
  endsAt: string;
  publishedAt: string | null;
  displayOrder: number;
  updatedAt: string;
  cardImageUrl: string | null;
}

export const GIVEAWAYS_ADMIN_PAGE_SIZE = 20;

export async function getAdminGiveawaysPage(page: number): Promise<AdminRead<Paginated<AdminGiveawayListItem>>> {
  const supabase = await createClient();
  const from = (Math.max(1, page) - 1) * GIVEAWAYS_ADMIN_PAGE_SIZE;
  const { data, error, count } = await tables(supabase)
    .from("giveaways")
    .select("id, slug, title, status, starts_at, ends_at, published_at, display_order, updated_at, card_image_url", {
      count: "exact",
    })
    .order("created_at", { ascending: false })
    .range(from, from + GIVEAWAYS_ADMIN_PAGE_SIZE - 1);

  if (error) return failure(error);
  const now = Date.now();
  const rows = ((data ?? []) as Row[]).map((r) => ({
    id: String(r.id),
    slug: String(r.slug),
    title: String(r.title),
    storedStatus: r.status as GiveawayStoredStatus,
    status: resolveGiveawayStatus(r.status as GiveawayStoredStatus, String(r.starts_at), String(r.ends_at), now),
    startsAt: String(r.starts_at),
    endsAt: String(r.ends_at),
    publishedAt: (r.published_at as string | null) ?? null,
    displayOrder: Number(r.display_order ?? 0),
    updatedAt: String(r.updated_at),
    cardImageUrl: (r.card_image_url as string | null) ?? null,
  }));
  const total = count ?? rows.length;
  const p = paginate(total, page, GIVEAWAYS_ADMIN_PAGE_SIZE);
  return { ok: true, data: { rows, total, currentPage: p.currentPage, totalPages: p.totalPages, pageSize: GIVEAWAYS_ADMIN_PAGE_SIZE } };
}

export interface AdminGiveawayMeta {
  id: string;
  slug: string;
  title: string;
  storedStatus: GiveawayStoredStatus;
  status: GiveawayStatus;
  publishedAt: string | null;
  updatedAt: string;
  configVersion: number;
  startsAt: string;
  endsAt: string;
  cancelReason: string | null;
}

export interface AdminGiveawayForEdit {
  meta: AdminGiveawayMeta;
  form: GiveawayFormValues;
}

const one = (value: unknown): Row | null =>
  Array.isArray(value) ? ((value[0] as Row | undefined) ?? null) : ((value as Row | null) ?? null);

export async function getAdminGiveawayForEdit(id: string): Promise<AdminRead<AdminGiveawayForEdit | null>> {
  const supabase = await createClient();
  const { data, error } = await tables(supabase)
    .from("giveaways")
    .select(
      `*, giveaway_steps (*), giveaway_source_configs (*), giveaway_purchase_rules (*),
       giveaway_purchase_tiers (*), giveaway_eligible_levels (level_number)`
    )
    .eq("id", id)
    .maybeSingle();

  if (error) return failure(error);
  if (!data) return { ok: true, data: null };
  const g = data as Row;

  const sources = new Map<string, Row>(
    ((g.giveaway_source_configs as Row[]) ?? []).map((s) => [String(s.source), s])
  );
  const source = (key: GiveawaySource) => ({
    enabled: sources.get(key)?.enabled === true,
    baseEntries: Number(sources.get(key)?.base_entries ?? 1),
  });
  const rule = one(g.giveaway_purchase_rules);
  const steps = [...((g.giveaway_steps as Row[]) ?? [])].sort((a, b) => Number(a.position) - Number(b.position));
  const tiers = [...((g.giveaway_purchase_tiers as Row[]) ?? [])].sort(
    (a, b) => Number(a.min_value) - Number(b.min_value)
  );
  const stored = g.status as GiveawayStoredStatus;

  return {
    ok: true,
    data: {
      meta: {
        id: String(g.id),
        slug: String(g.slug),
        title: String(g.title),
        storedStatus: stored,
        status: resolveGiveawayStatus(stored, String(g.starts_at), String(g.ends_at), Date.now()),
        publishedAt: (g.published_at as string | null) ?? null,
        updatedAt: String(g.updated_at),
        configVersion: Number(g.config_version),
        startsAt: String(g.starts_at),
        endsAt: String(g.ends_at),
        cancelReason: (g.cancel_reason as string | null) ?? null,
      },
      form: {
        title: String(g.title),
        slug: String(g.slug),
        shortDescription: String(g.short_description ?? ""),
        description: String(g.description ?? ""),
        coverImageUrl: (g.cover_image_url as string | null) ?? null,
        cardImageUrl: (g.card_image_url as string | null) ?? null,
        prizeTitle: String(g.prize_title),
        prizeDescription: String(g.prize_description ?? ""),
        prizeValueCrc: g.prize_value_crc === null || g.prize_value_crc === undefined ? null : Number(g.prize_value_crc),
        terms: String(g.terms ?? ""),
        startsAt: toZonedInputValue(String(g.starts_at)),
        endsAt: toZonedInputValue(String(g.ends_at)),
        audience: g.audience as GiveawayFormValues["audience"],
        eligibleLevels: ((g.giveaway_eligible_levels as Row[]) ?? []).map((l) => Number(l.level_number)),
        requireVerifiedEmail: g.require_verified_email !== false,
        displayOrder: Number(g.display_order ?? 0),
        sources: { krov: source("krov"), instagram: source("instagram"), tiktok: source("tiktok") },
        purchase: {
          enabled: rule?.enabled === true,
          metric: (rule?.metric as GiveawayFormValues["purchase"]["metric"]) ?? "order_count",
          period: (rule?.period as GiveawayFormValues["purchase"]["period"]) ?? "campaign",
          periodFrom: toZonedInputValue(rule?.period_from as string | null),
          periodTo: toZonedInputValue(rule?.period_to as string | null),
          eligibleStatuses: ((rule?.eligible_statuses as string[] | undefined) ?? ["received", "shipped"]).filter(
            (s): s is "received" | "shipped" => s === "received" || s === "shipped"
          ),
          countWholesaleOrders: rule?.count_wholesale_orders !== false,
          maxEntries: rule?.max_entries === null || rule?.max_entries === undefined ? null : Number(rule.max_entries),
          tiers: tiers.map((t) => ({ minValue: Number(t.min_value), entries: Number(t.entries) })),
        },
        steps: steps.map((s) => ({
          title: String(s.title),
          description: String(s.description ?? ""),
          imageUrl: (s.image_url as string | null) ?? null,
          isRequired: s.is_required === true,
          validationMethod: s.validation_method as GiveawayFormValues["steps"][number]["validationMethod"],
        })),
      },
    },
  };
}

export interface GiveawayAuditEntry {
  id: number;
  action: string;
  details: Record<string, unknown>;
  createdAt: string;
  actorName: string | null;
}

export async function getGiveawayAudit(id: string, limit = 30): Promise<AdminRead<GiveawayAuditEntry[]>> {
  const supabase = await createClient();
  const { data, error } = await tables(supabase)
    .from("giveaway_audit_log")
    .select("id, action, details, created_at, actor:profiles!giveaway_audit_log_actor_id_fkey ( full_name )")
    .eq("giveaway_id", id)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) return failure(error);
  return {
    ok: true,
    data: ((data ?? []) as Row[]).map((r) => ({
      id: Number(r.id),
      action: String(r.action),
      details: (r.details as Record<string, unknown>) ?? {},
      createdAt: String(r.created_at),
      actorName: (one(r.actor)?.full_name as string | null) ?? null,
    })),
  };
}

export async function getParticipantsOverview(id: string): Promise<AdminRead<ParticipantsOverview>> {
  const supabase = await createClient();
  const { data, error } = await giveawayRpc(supabase, "admin_get_giveaway_participants_overview", { p_giveaway_id: id });
  if (error || !data) return failure(error ?? { message: "empty" });
  return { ok: true, data };
}

export interface ParticipantFilters {
  source: GiveawaySource | null;
  search: string | null;
  eligibility: "all" | "eligible" | "ineligible" | "excluded" | "inactive";
  minEntries: number | null;
  reason: "purchase_bonus" | null;
}

export const PARTICIPANTS_PAGE_SIZE = 20;

export async function getParticipantsPage(
  id: string,
  filters: ParticipantFilters,
  page: number
): Promise<AdminRead<Paginated<ParticipantRow>>> {
  const supabase = await createClient();
  const offset = (Math.max(1, page) - 1) * PARTICIPANTS_PAGE_SIZE;
  const { data, error } = await giveawayRpc(supabase, "admin_list_giveaway_participants", {
    p_giveaway_id: id,
    p_source: filters.source,
    p_search: filters.search,
    p_eligibility: filters.eligibility,
    p_min_entries: filters.minEntries,
    p_reason: filters.reason,
    p_limit: PARTICIPANTS_PAGE_SIZE,
    p_offset: offset,
  });
  if (error) return failure(error);
  const rows = data ?? [];
  const total = rows.length > 0 ? Number(rows[0].total_count) : 0;
  const p = paginate(total, page, PARTICIPANTS_PAGE_SIZE);
  return { ok: true, data: { rows, total, currentPage: p.currentPage, totalPages: p.totalPages, pageSize: PARTICIPANTS_PAGE_SIZE } };
}

export async function getDrawSummary(id: string): Promise<AdminRead<DrawSummary>> {
  const supabase = await createClient();
  const { data, error } = await giveawayRpc(supabase, "admin_get_giveaway_draw_summary", { p_giveaway_id: id });
  if (error || !data) return failure(error ?? { message: "empty" });
  return { ok: true, data };
}

export async function getDrawDetail(id: string): Promise<AdminRead<DrawDetail | null>> {
  const supabase = await createClient();
  const { data, error } = await giveawayRpc(supabase, "admin_get_giveaway_draw", { p_giveaway_id: id });
  if (error) return failure(error);
  return { ok: true, data: data ?? null };
}

/**
 * Where the draw stands, for the pages that must lock with it (participants,
 * configuration, status). A failed read falls back to "no draw": the
 * database still refuses whatever the draw has locked.
 */
export async function getDrawState(id: string): Promise<DrawState> {
  const supabase = await createClient();
  const { data, error } = await tables(supabase).from("giveaway_draws").select("outcome").eq("giveaway_id", id);
  if (error) {
    if (!isMissingMigrationError(error)) console.error("[admin/giveaways] draw state read failed:", error.message);
    return NO_DRAW;
  }
  return drawStateFromOutcomes(((data ?? []) as Row[]).map((r) => r.outcome));
}
