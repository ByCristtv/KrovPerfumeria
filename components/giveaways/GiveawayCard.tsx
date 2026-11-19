import Image from "next/image";
import Link from "next/link";
import { ArrowRight, CalendarClock, Gift, Users } from "lucide-react";
import LiveStatusBadge from "./LiveStatusBadge";
import { formatGiveawayDate } from "@/lib/giveaways/datetime";
import { AUDIENCE_LABEL } from "@/lib/giveaways/labels";
import { formatPrice } from "@/lib/format";
import type { PublicGiveawayCard } from "@/lib/giveaways/types";

const serif = "var(--font-krov-display), 'Cormorant Garamond', Georgia, serif";

export function audienceText(card: Pick<PublicGiveawayCard, "audience" | "eligibleRanks">): string {
  if (card.audience === "ranks" && card.eligibleRanks.length > 0) {
    return `Rangos: ${card.eligibleRanks.map((r) => r.name).join(", ")}`;
  }
  return AUDIENCE_LABEL[card.audience];
}

/** Listing card. "Ver sorteo", never "Participar": nobody enrolls by hand. */
export default function GiveawayCard({ card, featured = false }: { card: PublicGiveawayCard; featured?: boolean }) {
  const image = card.cardImageUrl ?? card.coverImageUrl;
  return (
    <article
      className={`group flex h-full flex-col overflow-hidden border bg-krov-coal transition-colors duration-300 ${
        featured ? "border-krov-blood/50 hover:border-krov-blood" : "border-krov-smoke hover:border-krov-edge"
      }`}
    >
      <Link href={`/sorteos/${card.slug}`} tabIndex={-1} aria-hidden className="relative block aspect-[4/5] overflow-hidden bg-krov-ink">
        {image ? (
          <Image
            src={image}
            alt=""
            fill
            sizes="(max-width: 639px) 100vw, (max-width: 1023px) 50vw, 384px"
            className="object-cover transition-transform duration-700 group-hover:scale-[1.03]"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-linear-to-br from-krov-wine/60 to-krov-void">
            <Gift size={48} strokeWidth={1} className="text-krov-rose/70" aria-hidden />
          </div>
        )}
        <LiveStatusBadge status={card.status} endsAt={card.endsAt} className="absolute left-3 top-3" />
      </Link>

      <div className="flex flex-1 flex-col p-5">
        <h3 className="text-2xl leading-tight text-krov-bone" style={{ fontFamily: serif }}>
          <Link href={`/sorteos/${card.slug}`} className="hover:text-krov-rose">
            {card.title}
          </Link>
        </h3>
        {card.shortDescription && (
          <p className="mt-2 line-clamp-3 text-sm leading-relaxed text-krov-ash">{card.shortDescription}</p>
        )}

        <dl className="mt-4 space-y-2 text-sm">
          <div className="flex items-start gap-2 text-krov-bone">
            <dt className="sr-only">Premio</dt>
            <Gift size={15} className="mt-0.5 shrink-0 text-krov-rose" aria-hidden />
            <dd>
              {card.prizeTitle}
              {card.prizeValueCrc !== null && (
                <span className="text-krov-dust"> · hasta {formatPrice(card.prizeValueCrc)}</span>
              )}
            </dd>
          </div>
          <div className="flex items-start gap-2 text-krov-ash">
            <dt className="sr-only">Quién participa</dt>
            <Users size={15} className="mt-0.5 shrink-0 text-krov-dust" aria-hidden />
            <dd>{audienceText(card)}</dd>
          </div>
          <div className="flex items-start gap-2 text-krov-ash">
            <dt className="sr-only">{card.status === "scheduled" ? "Empieza" : "Cierra"}</dt>
            <CalendarClock size={15} className="mt-0.5 shrink-0 text-krov-dust" aria-hidden />
            <dd>
              {card.status === "scheduled"
                ? `Empieza el ${formatGiveawayDate(card.startsAt)}`
                : `${card.status === "active" ? "Cierra" : "Cerró"} el ${formatGiveawayDate(card.endsAt)}`}
            </dd>
          </div>
        </dl>

        {card.winner && (
          <p className="mt-4 border-t border-krov-smoke pt-3 text-sm text-krov-bone">
            Ganador: <span className="text-krov-rose">{card.winner.label}</span>
          </p>
        )}

        <Link
          href={`/sorteos/${card.slug}`}
          className={`group/cta mt-auto inline-flex min-h-11 items-center justify-center gap-2 pt-5 text-xs uppercase tracking-[0.18em] ${
            featured ? "text-krov-rose" : "text-krov-bone"
          }`}
          aria-label={`Ver sorteo: ${card.title}`}
        >
          Ver sorteo
          <ArrowRight size={14} aria-hidden className="transition-transform duration-300 group-hover/cta:translate-x-1" />
        </Link>
      </div>
    </article>
  );
}
