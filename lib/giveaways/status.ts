import type { GiveawayStatus, GiveawayStoredStatus, PublicGiveawayCard } from "./types";

/**
 * The lifecycle rule, mirrored from SQL `giveaway_effective_status`.
 *
 * The database already returns the effective status; this mirror exists so a
 * page rendered minutes ago (ISR) can stop presenting a giveaway as active the
 * moment its end time passes, without waiting for a revalidation or a cron.
 */
export function resolveGiveawayStatus(
  stored: GiveawayStoredStatus,
  startsAt: string,
  endsAt: string,
  now: number
): GiveawayStatus {
  if (stored === "draft" || stored === "cancelled" || stored === "drawn") return stored;
  if (now < Date.parse(startsAt)) return "scheduled";
  if (now < Date.parse(endsAt)) return "active";
  return "ended";
}

/**
 * A card's status as of `now`: the database's answer, downgraded to "ended"
 * when the end time has passed since it was rendered. Never upgrades — a
 * scheduled giveaway becomes active only through fresh data.
 */
export function currentStatus(card: Pick<PublicGiveawayCard, "status" | "endsAt">, now: number): GiveawayStatus {
  if ((card.status === "active" || card.status === "scheduled") && now >= Date.parse(card.endsAt)) {
    return "ended";
  }
  return card.status;
}

const GROUP: Record<GiveawayStatus, number> = {
  active: 0,
  scheduled: 1,
  ended: 2,
  drawn: 2,
  cancelled: 3,
  draft: 4,
};

/**
 * Public order: active first (admin priority, then soonest to close), then
 * scheduled (soonest to start), then history (most recently closed first),
 * cancelled last.
 */
export function sortPublicGiveaways<T extends Pick<PublicGiveawayCard, "status" | "displayOrder" | "startsAt" | "endsAt" | "id">>(
  cards: readonly T[]
): T[] {
  return [...cards].sort((a, b) => {
    const group = GROUP[a.status] - GROUP[b.status];
    if (group !== 0) return group;
    switch (a.status) {
      case "active":
        return (
          a.displayOrder - b.displayOrder ||
          Date.parse(a.endsAt) - Date.parse(b.endsAt) ||
          a.id.localeCompare(b.id)
        );
      case "scheduled":
        return (
          a.displayOrder - b.displayOrder ||
          Date.parse(a.startsAt) - Date.parse(b.startsAt) ||
          a.id.localeCompare(b.id)
        );
      default:
        return Date.parse(b.endsAt) - Date.parse(a.endsAt) || a.id.localeCompare(b.id);
    }
  });
}

/** Active giveaways for the home carousel, in admin priority order. */
export function activeForCarousel<T extends Pick<PublicGiveawayCard, "status" | "displayOrder" | "startsAt" | "endsAt" | "id">>(
  cards: readonly T[],
  now: number
): T[] {
  return sortPublicGiveaways(cards.filter((card) => currentStatus(card, now) === "active"));
}

export interface PublicationState {
  /** Publicly visible right now. */
  visible: boolean;
  /** Published with a future publication time (not visible yet). */
  scheduledPublication: boolean;
  /** The end date has passed. */
  ended: boolean;
  /** "Publicar" applies: a draft, or a scheduled publication that can be re-timed. */
  canPublish: boolean;
}

/** Mirrors SQL giveaway_is_public + the publish rules of admin_set_giveaway_status. */
export function publicationState(
  stored: GiveawayStoredStatus,
  publishedAt: string | null,
  endsAt: string,
  now: number
): PublicationState {
  const published = stored !== "draft" && publishedAt !== null;
  const visible = published && Date.parse(publishedAt!) <= now;
  const scheduledPublication = stored === "published" && publishedAt !== null && Date.parse(publishedAt) > now;
  return {
    visible,
    scheduledPublication,
    ended: now >= Date.parse(endsAt),
    canPublish: stored === "draft" || scheduledPublication,
  };
}
