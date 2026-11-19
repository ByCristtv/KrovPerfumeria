import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";

/**
 * Sorteos — shared domain types and the typed RPC bridge.
 *
 * The database (migrations 20261118000100/0200/0300) is the authority for every
 * rule: lifecycle, eligibility, entries and the draw. These types describe what
 * its RPCs accept and return; nothing here computes a participation total.
 */

/** Stored lifecycle. */
export type GiveawayStoredStatus = "draft" | "published" | "cancelled" | "drawn";
/** What a visitor / admin sees — derived from the stored status and the dates. */
export type GiveawayStatus = "draft" | "scheduled" | "active" | "ended" | "drawn" | "cancelled";

export type GiveawayAudience = "public" | "registered" | "ranks";
export type GiveawaySource = "krov" | "instagram" | "tiktok";
export type SocialPlatform = Exclude<GiveawaySource, "krov">;
export type PurchaseMetric = "order_count" | "order_amount" | "order_xp";
export type PurchasePeriod = "all_time" | "campaign" | "custom";
/** Canonical completed order states the purchase rule may count. */
export type CountableOrderStatus = "received" | "shipped";
export type StepValidationMethod =
  | "none"
  | "krov_account"
  | "instagram_follower"
  | "tiktok_follower"
  | "purchase_history";

export const GIVEAWAY_SOURCES: readonly GiveawaySource[] = ["krov", "instagram", "tiktok"];
export const SOCIAL_PLATFORMS: readonly SocialPlatform[] = ["instagram", "tiktok"];

export interface SourceConfig {
  enabled: boolean;
  baseEntries: number;
}

export interface PurchaseTier {
  /** The tier applies from this value up to the next tier's minimum - 1. */
  minValue: number;
  entries: number;
}

export interface PurchaseRule {
  enabled: boolean;
  metric: PurchaseMetric;
  period: PurchasePeriod;
  periodFrom: string | null;
  periodTo: string | null;
  eligibleStatuses: CountableOrderStatus[];
  countWholesaleOrders: boolean;
  maxEntries: number | null;
  tiers: PurchaseTier[];
}

export interface GiveawayStep {
  title: string;
  description: string;
  imageUrl: string | null;
  isRequired: boolean;
  validationMethod: StepValidationMethod;
}

// ─────────────────────────────────────────────────────────────────────────────
// Public payloads (get_public_giveaways / get_public_giveaway)
// ─────────────────────────────────────────────────────────────────────────────

export interface PublicWinner {
  label: string;
  source: GiveawaySource;
  drawnAt: string;
}

export interface PublicGiveawayCard {
  id: string;
  slug: string;
  title: string;
  shortDescription: string;
  cardImageUrl: string | null;
  coverImageUrl: string | null;
  prizeTitle: string;
  prizeValueCrc: number | null;
  startsAt: string;
  endsAt: string;
  status: GiveawayStatus;
  audience: GiveawayAudience;
  eligibleRanks: { level: number; name: string }[];
  displayOrder: number;
  sources: GiveawaySource[];
  winner: PublicWinner | null;
}

export interface PublicGiveawayDetail extends PublicGiveawayCard {
  description: string;
  prizeDescription: string;
  terms: string;
  requireVerifiedEmail: boolean;
  sourceRules: { source: GiveawaySource; baseEntries: number }[];
  purchaseRule: Omit<PurchaseRule, "enabled"> | null;
  steps: GiveawayStep[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Admin payloads
// ─────────────────────────────────────────────────────────────────────────────

/** Body of admin_save_giveaway (snake_case: it is the SQL contract). */
export interface GiveawaySavePayload {
  title: string;
  slug: string;
  short_description: string;
  description: string;
  cover_image_url: string | null;
  card_image_url: string | null;
  prize_title: string;
  prize_description: string;
  prize_value_crc: number | null;
  terms: string;
  starts_at: string;
  ends_at: string;
  audience: GiveawayAudience;
  eligible_levels: number[];
  require_verified_email: boolean;
  display_order: number;
  sources: Record<GiveawaySource, { enabled: boolean; base_entries: number }>;
  purchase: {
    enabled: boolean;
    metric: PurchaseMetric;
    period: PurchasePeriod;
    period_from: string | null;
    period_to: string | null;
    eligible_statuses: CountableOrderStatus[];
    count_wholesale_orders: boolean;
    max_entries: number | null;
    tiers: { min_value: number; entries: number }[];
  };
  steps: {
    title: string;
    description: string;
    image_url: string | null;
    is_required: boolean;
    validation_method: StepValidationMethod;
  }[];
}

export interface ImportBatchSummary {
  id: string;
  platform: SocialPlatform;
  status: "staging" | "previewed" | "active" | "superseded" | "cancelled" | "failed";
  created_at: string;
  previewed_at: string | null;
  applied_at: string | null;
  closed_at: string | null;
  base_batch_id: string | null;
  failure_reason: string | null;
  total_records: number;
  valid_records: number;
  invalid_records: number;
  duplicate_records: number;
  unique_records: number;
  unchanged: number | null;
  added: number | null;
  updated: number | null;
  deactivated: number | null;
  file_reports: ImportFileReport[];
  issues?: ImportIssue[];
  identical: boolean;
}

export interface ImportFileReport {
  name: string;
  size: number;
  records: number;
  valid: number;
  invalid: number;
  duplicates: number;
  error: string | null;
}

export interface ImportIssue {
  file: string;
  index: number;
  reason: string;
  value?: string;
}

export interface ParticipantsOverview {
  giveaway: {
    id: string;
    status: GiveawayStoredStatus;
    config_version: number;
    starts_at: string;
    ends_at: string;
    effective_status: GiveawayStatus;
    imports_open: boolean;
    recalculation_open: boolean;
  };
  sources: Partial<Record<GiveawaySource, { enabled: boolean; base_entries: number }>>;
  totals: {
    identities: number;
    eligible: number;
    ineligible: number;
    excluded: number;
    inactive: number;
    entries: number;
    krov: number;
    instagram: number;
    tiktok: number;
  };
  calculation: {
    id: string;
    calculated_at: string;
    last_confirmed_at: string;
    config_version: number;
    participant_count: number;
    eligible_count: number;
    total_entries: number;
    stale_config: boolean;
    stale_imports: boolean;
  } | null;
  imports: Record<SocialPlatform, { active: ImportBatchSummary | null; pending: ImportBatchSummary | null }>;
  history: ImportBatchSummary[];
}

export interface ParticipantRow {
  id: string;
  source: GiveawaySource;
  identity_key: string;
  user_id: string | null;
  email: string | null;
  full_name: string | null;
  username: string | null;
  profile_url: string | null;
  is_active: boolean;
  is_eligible: boolean;
  ineligible_reason: string | null;
  total_entries: number;
  base_entries: number;
  bonus_entries: number;
  rank_level: number | null;
  excluded_at: string | null;
  exclusion_reason: string | null;
  updated_at: string;
  total_count: number;
}

export interface LedgerEntry {
  reason: "source_base" | "purchase_bonus";
  source: GiveawaySource;
  source_reference: string;
  entries: number;
  validation_status: "verified_account" | "verified_import" | "verified_orders";
  details: Record<string, unknown>;
  config_version: number;
  created_at: string;
}

export interface ParticipantDetail {
  participant: Omit<ParticipantRow, "email" | "full_name" | "base_entries" | "bonus_entries" | "total_count"> & {
    giveaway_id: string;
    normalized_username: string | null;
    first_seen_at: string;
    excluded_by: string | null;
    last_calculation_id: string | null;
  };
  email: string | null;
  full_name: string | null;
  excluded_by_name: string | null;
  ledger: LedgerEntry[];
  history: { calculation_id: string; calculated_at: string; config_version: number; entries: number }[];
  audit: { action: string; details: Record<string, unknown>; created_at: string; actor_name: string | null }[];
}

/**
 * One run of the selector. The person drawn is a CANDIDATE until an admin
 * confirms them (they answered) or rejects them (no answer / not valid).
 */
export type DrawOutcome = "pending" | "rejected" | "confirmed";

/**
 * first      no attempt yet
 * pending    a candidate is being contacted: confirm or reject
 * redraw     every candidate so far was rejected: draw again from the frozen list
 * confirmed  the winner is confirmed (final)
 */
export type DrawMode = "first" | "pending" | "redraw" | "confirmed";

export interface DrawAttempt {
  id: string;
  draw_number: number;
  outcome: DrawOutcome;
  executed_at: string;
  executed_by_name: string | null;
  winner_public_label: string;
  winner_source: GiveawaySource;
  winner_identity_key: string;
  winner_entries: number;
  total_entries: number;
  participant_count: number;
  decided_at: string | null;
  decided_by_name: string | null;
  decision_note: string | null;
}

export interface DrawSummary {
  giveaway: {
    id: string;
    title: string;
    status: GiveawayStoredStatus;
    ends_at: string;
    config_version: number;
    effective_status: GiveawayStatus;
  };
  mode: DrawMode;
  checks: {
    published: boolean;
    ended: boolean;
    has_calculation: boolean;
    config_current: boolean;
    imports_current: boolean;
    no_pending_imports: boolean;
    has_participants: boolean;
    no_pending_candidate: boolean;
  };
  /** Attempt 1 on: the calculation frozen by attempt 1. */
  calculation: { id: string; calculated_at: string; last_confirmed_at: string } | null;
  /** Mode first: the latest calculation. Otherwise: the frozen list minus rejected candidates. */
  eligible_participants: number;
  eligible_entries: number;
  rejected_count: number;
  top: { source: GiveawaySource; label: string; entries: number; probability_pct: number }[];
  attempts: DrawAttempt[];
  /** The pending candidate or the confirmed winner. */
  draw: {
    id: string;
    draw_number: number;
    outcome: DrawOutcome;
    executed_at: string;
    winner_public_label: string;
    winner_source: GiveawaySource;
    result_published_at: string | null;
  } | null;
}

export interface DrawResult {
  draw_id: string;
  giveaway_id: string;
  replayed: boolean;
  draw_number: number;
  outcome: DrawOutcome;
  executed_at: string;
  total_entries: number;
  participant_count: number;
  winning_ticket: number;
  winner_ordinal: number;
  winner_source: GiveawaySource;
  winner_public_label: string;
  snapshot_hash: string;
}

/** The current attempt: the pending candidate, else the winner, else the latest rejected one. */
export interface DrawDetail {
  id: string;
  giveaway_id: string;
  draw_number: number;
  outcome: DrawOutcome;
  decided_at: string | null;
  decided_by_name: string | null;
  decision_note: string | null;
  calculation_id: string;
  calculation_hash: string;
  config_version: number;
  request_id: string;
  total_entries: number;
  participant_count: number;
  snapshot_hash: string;
  snapshot_hash_check: string;
  random_source: string;
  random_sample_hex: string;
  rejected_samples: number;
  winning_ticket: number;
  winner_ordinal: number;
  winner_participant_id: string;
  winner_identity_key: string;
  winner_source: GiveawaySource;
  winner_public_label: string;
  winner_contact: { email?: string; full_name?: string; phone?: string; user_id?: string; username?: string; profile_url?: string };
  winner_entries: number;
  winner_ticket_from: number;
  winner_ticket_to: number;
  executed_by_name: string | null;
  executed_at: string;
  result_published_at: string | null;
}

export interface DrawEntryRow {
  ordinal: number;
  identity_key: string;
  source: GiveawaySource;
  public_label: string;
  entries: number;
  ticket_from: number;
  ticket_to: number;
  total_count: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// RPC signatures. Not in types/database.ts until the migrations are applied
// and `pnpm update-types` is run; `giveawayRpc` carries the types meanwhile
// (same pattern as lib/loyalty/types.ts).
// ─────────────────────────────────────────────────────────────────────────────

export interface GiveawayRpcSignatures {
  get_public_giveaways: { args: { p_active_only: boolean }; returns: unknown[] };
  get_public_giveaway: { args: { p_slug: string }; returns: unknown };
  admin_save_giveaway: {
    args: { p_giveaway_id: string | null; p_payload: GiveawaySavePayload; p_expected_updated_at: string | null };
    returns: { id: string; slug: string; updated_at: string; config_version: number };
  };
  admin_set_giveaway_status: {
    args: { p_giveaway_id: string; p_action: "publish" | "unpublish" | "cancel"; p_publish_at: string | null; p_reason: string | null };
    returns: { id: string; status: GiveawayStoredStatus; published_at: string | null; updated_at: string; effective_status: GiveawayStatus };
  };
  admin_stage_giveaway_import: {
    args: {
      p_giveaway_id: string;
      p_platform: SocialPlatform;
      p_request_id: string;
      p_summary: Record<string, unknown>;
      p_expected_records: number;
      p_failure_reason: string | null;
    };
    returns: { batch_id: string; status: string; replayed: boolean };
  };
  admin_append_giveaway_import_records: {
    args: { p_batch_id: string; p_records: { u: string; d: string; h: string | null; t: string | null }[] };
    returns: { batch_id: string; inserted: number };
  };
  admin_finalize_giveaway_import: {
    args: { p_batch_id: string };
    returns: {
      batch_id: string;
      status: "previewed" | "failed";
      error?: string;
      base_batch_id?: string | null;
      unique_records?: number;
      unchanged?: number;
      added?: number;
      updated?: number;
      deactivated?: number;
      identical?: boolean;
    };
  };
  admin_apply_giveaway_import: {
    args: { p_batch_id: string; p_expected_base_batch_id: string | null };
    returns: { batch_id: string; platform: SocialPlatform; replaced_batch_id?: string | null; replayed: boolean };
  };
  admin_cancel_giveaway_import: { args: { p_batch_id: string }; returns: { batch_id: string; status: string } };
  admin_recalculate_giveaway: {
    args: { p_giveaway_id: string };
    returns: { calculation_id: string; changed: boolean; participant_count: number; eligible_count: number; total_entries: number };
  };
  admin_set_giveaway_participant_exclusion: {
    args: { p_participant_id: string; p_excluded: boolean; p_reason: string };
    returns: { participant_id: string; excluded: boolean };
  };
  admin_list_giveaway_participants: {
    args: {
      p_giveaway_id: string;
      p_source: GiveawaySource | null;
      p_search: string | null;
      p_eligibility: string;
      p_min_entries: number | null;
      p_reason: string | null;
      p_limit: number;
      p_offset: number;
    };
    returns: ParticipantRow[];
  };
  admin_get_giveaway_participant: { args: { p_participant_id: string }; returns: ParticipantDetail };
  admin_get_giveaway_participants_overview: { args: { p_giveaway_id: string }; returns: ParticipantsOverview };
  admin_get_giveaway_draw_summary: { args: { p_giveaway_id: string }; returns: DrawSummary };
  admin_execute_giveaway_draw: {
    args: {
      p_giveaway_id: string;
      p_calculation_id: string;
      p_expected_entries: number;
      p_expected_participants: number;
      p_request_id: string;
    };
    returns: DrawResult;
  };
  admin_get_giveaway_draw: { args: { p_giveaway_id: string }; returns: DrawDetail | null };
  admin_list_giveaway_draw_entries: {
    args: { p_draw_id: string; p_limit: number; p_offset: number };
    returns: DrawEntryRow[];
  };
  admin_set_giveaway_result_published: {
    args: { p_giveaway_id: string; p_published: boolean };
    returns: { draw_id: string; published: boolean };
  };
  admin_reject_giveaway_candidate: {
    args: { p_draw_id: string; p_reason: string };
    returns: {
      draw_id: string;
      outcome: "rejected";
      replayed: boolean;
      remaining_participants: number;
      remaining_entries: number;
    };
  };
  admin_confirm_giveaway_winner: {
    args: { p_draw_id: string; p_note: string | null };
    returns: { draw_id: string; outcome: "confirmed"; replayed: boolean; draw_number: number };
  };
}

export type GiveawayRpcName = keyof GiveawayRpcSignatures;

export interface GiveawayRpcError {
  code?: string;
  message: string;
}

/**
 * Call a giveaway RPC with its real argument / return types. Admin RPCs need
 * the request-scoped (cookie) client: they identify the admin with auth.uid().
 */
export async function giveawayRpc<N extends GiveawayRpcName>(
  client: SupabaseClient<Database>,
  name: N,
  args: GiveawayRpcSignatures[N]["args"]
): Promise<{ data: GiveawayRpcSignatures[N]["returns"] | null; error: GiveawayRpcError | null }> {
  const rpc = client.rpc.bind(client) as unknown as (
    fn: string,
    params: Record<string, unknown>
  ) => PromiseLike<{ data: unknown; error: GiveawayRpcError | null }>;
  const { data, error } = await rpc(name, args as unknown as Record<string, unknown>);
  return { data: (data as GiveawayRpcSignatures[N]["returns"] | null) ?? null, error };
}
