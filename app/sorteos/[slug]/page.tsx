import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CalendarClock, Gift, Trophy, Users } from "lucide-react";
import LiveStatusBadge from "@/components/giveaways/LiveStatusBadge";
import ParticipationRules from "@/components/giveaways/ParticipationRules";
import RichText from "@/components/giveaways/RichText";
import { audienceText } from "@/components/giveaways/GiveawayCard";
import { getPublicGiveaway } from "@/features/giveaways/publicGiveaways";
import { formatGiveawayDate } from "@/lib/giveaways/datetime";
import { SOURCE_LABEL } from "@/lib/giveaways/labels";
import { formatPrice } from "@/lib/format";
import { buildPageMetadata, truncateDescription } from "@/lib/seo/metadata";

/** Re-read at most once a minute; admin changes revalidate it immediately. */
export const revalidate = 60;

const serif = "var(--font-krov-display), 'Cormorant Garamond', Georgia, serif";

interface Props {
  params: Promise<{ slug: string }>;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug } = await params;
  const result = await getPublicGiveaway(slug);
  if (result.status !== "ok") return { title: "Sorteo", robots: { index: false, follow: true } };
  const g = result.giveaway;
  return buildPageMetadata({
    title: `${g.title} — Sorteo`,
    description: truncateDescription(g.shortDescription || `Sorteo de KROV Perfumería: ${g.prizeTitle}.`),
    path: `/sorteos/${g.slug}`,
    ...(g.coverImageUrl && { images: [{ url: g.coverImageUrl }] }),
  });
}

export default async function GiveawayPage({ params }: Props) {
  const { slug } = await params;
  const result = await getPublicGiveaway(slug);
  if (result.status === "not_found") notFound();
  if (result.status === "error") {
    return (
      <div className="min-h-screen bg-krov-void px-5 pt-36 text-center text-sm text-krov-ash">
        No pudimos cargar este sorteo. Intenta de nuevo en unos minutos.
      </div>
    );
  }
  const g = result.giveaway;
  const cover = g.coverImageUrl ?? g.cardImageUrl;

  return (
    <div className="relative min-h-screen bg-krov-void">
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-linear-to-b from-krov-ink via-krov-void to-krov-void" />
      <article className="relative mx-auto max-w-5xl px-5 pb-24 pt-24 sm:px-8 md:pt-28">
        <nav aria-label="Migas" className="mb-6 text-[10px] uppercase tracking-[0.24em] text-krov-dust">
          <Link href="/" className="hover:text-krov-bone">
            KROV
          </Link>
          <span className="mx-2.5 text-krov-smoke" aria-hidden>
            /
          </span>
          <Link href="/sorteos" className="hover:text-krov-bone">
            Sorteos
          </Link>
        </nav>

        <div className="relative aspect-[16/9] w-full overflow-hidden border border-krov-smoke bg-krov-ink">
          {cover ? (
            <Image src={cover} alt="" fill priority sizes="(max-width: 1024px) 100vw, 1024px" className="object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-linear-to-br from-krov-wine/60 to-krov-void">
              <Gift size={64} strokeWidth={1} className="text-krov-rose/70" aria-hidden />
            </div>
          )}
          <LiveStatusBadge status={g.status} endsAt={g.endsAt} className="absolute left-4 top-4" />
        </div>

        <header className="mt-8">
          <h1 className="text-4xl leading-tight text-krov-bone md:text-5xl" style={{ fontFamily: serif }}>
            {g.title}
          </h1>
          {g.shortDescription && <p className="mt-3 max-w-3xl text-base leading-relaxed text-krov-ash">{g.shortDescription}</p>}
        </header>

        {g.status === "cancelled" && (
          <p role="status" className="mt-6 border border-krov-smoke bg-krov-coal p-4 text-sm text-krov-ash">
            Este sorteo fue cancelado.
          </p>
        )}
        {g.winner && (
          <div className="mt-6 flex items-center gap-4 border border-krov-blood/60 bg-krov-blood/[0.06] p-5">
            <Trophy className="shrink-0 text-krov-rose" aria-hidden />
            <p className="text-krov-bone">
              Ganador: <strong className="text-krov-rose">{g.winner.label}</strong>{" "}
              <span className="text-sm text-krov-ash">({SOURCE_LABEL[g.winner.source]})</span>
            </p>
          </div>
        )}

        <dl className="mt-8 grid gap-3 sm:grid-cols-3">
          <div className="border border-krov-smoke bg-krov-coal p-4">
            <dt className="flex items-center gap-2 text-[10px] uppercase tracking-[0.2em] text-krov-dust">
              <Gift size={13} aria-hidden /> Premio
            </dt>
            <dd className="mt-2 text-krov-bone">
              {g.prizeTitle}
              {g.prizeValueCrc !== null && (
                <span className="block text-sm text-krov-ash">Valorado en hasta {formatPrice(g.prizeValueCrc)}</span>
              )}
            </dd>
          </div>
          <div className="border border-krov-smoke bg-krov-coal p-4">
            <dt className="flex items-center gap-2 text-[10px] uppercase tracking-[0.2em] text-krov-dust">
              <CalendarClock size={13} aria-hidden /> Fechas
            </dt>
            <dd className="mt-2 text-sm text-krov-bone">
              Del {formatGiveawayDate(g.startsAt, true)}
              <span className="block">al {formatGiveawayDate(g.endsAt, true)}</span>
              <span className="block text-xs text-krov-dust">Hora de Costa Rica</span>
            </dd>
          </div>
          <div className="border border-krov-smoke bg-krov-coal p-4">
            <dt className="flex items-center gap-2 text-[10px] uppercase tracking-[0.2em] text-krov-dust">
              <Users size={13} aria-hidden /> Quién participa
            </dt>
            <dd className="mt-2 text-sm text-krov-bone">{audienceText(g)}</dd>
          </div>
        </dl>

        {g.prizeDescription && (
          <section aria-labelledby="premio" className="mt-12">
            <h2 id="premio" className="text-2xl text-krov-bone md:text-3xl" style={{ fontFamily: serif }}>
              El premio
            </h2>
            <RichText text={g.prizeDescription} className="mt-4" />
          </section>
        )}

        {g.description && (
          <section aria-labelledby="descripcion" className="mt-12">
            <h2 id="descripcion" className="text-2xl text-krov-bone md:text-3xl" style={{ fontFamily: serif }}>
              Sobre este sorteo
            </h2>
            <RichText text={g.description} className="mt-4" />
          </section>
        )}

        <div className="mt-12">
          <ParticipationRules giveaway={g} />
        </div>

        <p className="mt-10 border-t border-krov-smoke pt-6 text-sm text-krov-ash">
          El ganador se elige al azar entre todas las participaciones: cada participación es una oportunidad. El sorteo lo
          realiza KROV después del cierre.
        </p>

        {g.terms && (
          <section aria-labelledby="terminos" className="mt-12">
            <h2 id="terminos" className="text-2xl text-krov-bone md:text-3xl" style={{ fontFamily: serif }}>
              Términos y condiciones
            </h2>
            <RichText text={g.terms} className="mt-4 text-sm md:text-sm" />
          </section>
        )}
      </article>
    </div>
  );
}
