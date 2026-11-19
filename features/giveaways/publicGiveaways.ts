import { cache } from "react";
import { supabase } from "@/lib/supabase/client";
import { isMissingMigrationError } from "@/lib/giveaways/errors";
import { sortPublicGiveaways } from "@/lib/giveaways/status";
import {
  giveawayRpc,
  type GiveawayAudience,
  type GiveawaySource,
  type GiveawayStatus,
  type PublicGiveawayCard,
  type PublicGiveawayDetail,
  type PurchaseMetric,
  type PurchasePeriod,
  type StepValidationMethod,
} from "@/lib/giveaways/types";

/**
 * Public giveaway reads (anon key, no session): only through the SECURITY
 * DEFINER RPCs of migration 20261118000300, which return visible giveaways and
 * safe fields only. Every payload is re-shaped defensively here — an unexpected
 * value becomes a safe default, never a crash in a public page.
 */

const STATUSES: readonly GiveawayStatus[] = ["draft", "scheduled", "active", "ended", "drawn", "cancelled"];
const AUDIENCES: readonly GiveawayAudience[] = ["public", "registered", "ranks"];
const SOURCES: readonly GiveawaySource[] = ["krov", "instagram", "tiktok"];
const METRICS: readonly PurchaseMetric[] = ["order_count", "order_amount", "order_xp"];
const PERIODS: readonly PurchasePeriod[] = ["all_time", "campaign", "custom"];
const METHODS: readonly StepValidationMethod[] = [
  "none",
  "krov_account",
  "instagram_follower",
  "tiktok_follower",
  "purchase_history",
];

type Raw = Record<string, unknown>;
const isRaw = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown, fallback = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T =>
  typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function mapPublicCard(raw: unknown): PublicGiveawayCard | null {
  if (!isRaw(raw) || typeof raw.id !== "string" || typeof raw.slug !== "string") return null;
  const winner = isRaw(raw.winner) && typeof raw.winner.label === "string"
    ? {
        label: raw.winner.label,
        source: oneOf(raw.winner.source, SOURCES, "krov"),
        drawnAt: str(raw.winner.drawn_at),
      }
    : null;
  return {
    id: raw.id,
    slug: raw.slug,
    title: str(raw.title),
    shortDescription: str(raw.short_description),
    cardImageUrl: strOrNull(raw.card_image_url),
    coverImageUrl: strOrNull(raw.cover_image_url),
    prizeTitle: str(raw.prize_title),
    prizeValueCrc: numOrNull(raw.prize_value_crc),
    startsAt: str(raw.starts_at),
    endsAt: str(raw.ends_at),
    status: oneOf(raw.status, STATUSES, "ended"),
    audience: oneOf(raw.audience, AUDIENCES, "public"),
    eligibleRanks: list(raw.eligible_ranks)
      .filter(isRaw)
      .map((r) => ({ level: num(r.level), name: str(r.name) })),
    displayOrder: num(raw.display_order),
    sources: list(raw.sources).filter((s): s is GiveawaySource => SOURCES.includes(s as GiveawaySource)),
    winner,
  };
}

export function mapPublicDetail(raw: unknown): PublicGiveawayDetail | null {
  const card = mapPublicCard(raw);
  if (!card || !isRaw(raw)) return null;
  const rule = isRaw(raw.purchase_rule) ? raw.purchase_rule : null;
  return {
    ...card,
    description: str(raw.description),
    prizeDescription: str(raw.prize_description),
    terms: str(raw.terms),
    requireVerifiedEmail: raw.require_verified_email !== false,
    sourceRules: list(raw.source_rules)
      .filter(isRaw)
      .filter((r) => SOURCES.includes(r.source as GiveawaySource))
      .map((r) => ({ source: r.source as GiveawaySource, baseEntries: num(r.base_entries, 1) })),
    purchaseRule: rule
      ? {
          metric: oneOf(rule.metric, METRICS, "order_count"),
          period: oneOf(rule.period, PERIODS, "campaign"),
          periodFrom: strOrNull(rule.period_from),
          periodTo: strOrNull(rule.period_to),
          eligibleStatuses: list(rule.eligible_statuses).filter(
            (s): s is "received" | "shipped" => s === "received" || s === "shipped"
          ),
          countWholesaleOrders: rule.count_wholesale_orders !== false,
          maxEntries: numOrNull(rule.max_entries),
          tiers: list(rule.tiers)
            .filter(isRaw)
            .map((t) => ({ minValue: num(t.min_value), entries: num(t.entries) }))
            .filter((t) => t.minValue >= 1 && t.entries >= 1),
        }
      : null,
    steps: list(raw.steps)
      .filter(isRaw)
      .map((s) => ({
        title: str(s.title),
        description: str(s.description),
        imageUrl: strOrNull(s.image_url),
        isRequired: s.is_required === true,
        validationMethod: oneOf(s.validation_method, METHODS, "none"),
      })),
  };
}

export type PublicGiveawaysResult =
  | { status: "ok"; giveaways: PublicGiveawayCard[] }
  | { status: "error" };

async function fetchCards(activeOnly: boolean): Promise<PublicGiveawaysResult> {
  const { data, error } = await giveawayRpc(supabase, "get_public_giveaways", { p_active_only: activeOnly });
  if (error) {
    // Before the migrations are applied the RPC simply does not exist: the
    // storefront then behaves as if there were no giveaways.
    if (!isMissingMigrationError(error)) console.error("[giveaways] public list failed:", error.message);
    return isMissingMigrationError(error) ? { status: "ok", giveaways: [] } : { status: "error" };
  }
  const cards = list(data).map(mapPublicCard).filter((c): c is PublicGiveawayCard => c !== null);
  return { status: "ok", giveaways: sortPublicGiveaways(cards) };
}

/** Every visible giveaway, in public order. Request-deduplicated. */
export const getPublicGiveaways = cache(() => fetchCards(false));

/** Active giveaways only (home carousel). Never throws: failure = none. */
export const getActiveGiveaways = cache(async (): Promise<PublicGiveawayCard[]> => {
  const result = await fetchCards(true);
  return result.status === "ok" ? result.giveaways : [];
});

export type PublicGiveawayResult =
  | { status: "ok"; giveaway: PublicGiveawayDetail }
  | { status: "not_found" }
  | { status: "error" };

export const getPublicGiveaway = cache(async (slug: string): Promise<PublicGiveawayResult> => {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 80) return { status: "not_found" };
  const { data, error } = await giveawayRpc(supabase, "get_public_giveaway", { p_slug: slug });
  if (error) {
    if (isMissingMigrationError(error)) return { status: "not_found" };
    console.error("[giveaways] public detail failed:", error.message);
    return { status: "error" };
  }
  const giveaway = mapPublicDetail(data);
  return giveaway ? { status: "ok", giveaway } : { status: "not_found" };
});
