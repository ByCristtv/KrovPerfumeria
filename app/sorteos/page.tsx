import type { Metadata } from "next";
import GiveawayCard from "@/components/giveaways/GiveawayCard";
import { getPublicGiveaways } from "@/features/giveaways/publicGiveaways";
import { buildPageMetadata } from "@/lib/seo/metadata";
import type { PublicGiveawayCard } from "@/lib/giveaways/types";

export const metadata: Metadata = buildPageMetadata({
  title: "Sorteos",
  description:
    "Sorteos de KROV Perfumería: premios, fechas y cómo se participa. No hace falta inscribirse: la participación es automática según cada sorteo.",
  path: "/sorteos",
});

/** Re-read at most once a minute; admin changes revalidate it immediately. */
export const revalidate = 60;

const serif = "var(--font-krov-display), 'Cormorant Garamond', Georgia, serif";

function Section({ id, title, cards, featured = false }: { id: string; title: string; cards: PublicGiveawayCard[]; featured?: boolean }) {
  if (cards.length === 0) return null;
  return (
    <section aria-labelledby={id} className="mt-14 first:mt-0">
      <h2 id={id} className="krov-eyebrow mb-6">
        {title}
      </h2>
      <ul className={`grid gap-6 sm:grid-cols-2 ${featured ? "lg:grid-cols-3" : "lg:grid-cols-4"}`}>
        {cards.map((card) => (
          <li key={card.id}>
            <GiveawayCard card={card} featured={featured} />
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function SorteosPage() {
  const result = await getPublicGiveaways();
  const cards = result.status === "ok" ? result.giveaways : [];
  const active = cards.filter((c) => c.status === "active");
  const scheduled = cards.filter((c) => c.status === "scheduled");
  const past = cards.filter((c) => c.status === "ended" || c.status === "drawn" || c.status === "cancelled");

  return (
    <div className="relative min-h-screen bg-krov-void">
      <div aria-hidden className="pointer-events-none absolute inset-0 bg-linear-to-b from-krov-ink via-krov-void to-krov-void" />
      <div className="relative mx-auto max-w-7xl px-5 pb-24 pt-28 sm:px-8 md:pt-36">
        <header className="mb-12 max-w-2xl">
          <p className="krov-eyebrow mb-4">KROV</p>
          <h1 className="text-4xl leading-tight text-krov-bone md:text-5xl" style={{ fontFamily: serif }}>
            Sorteos
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-krov-ash md:text-base">
            No tienes que inscribirte: en cada sorteo participan automáticamente las personas de las fuentes indicadas
            (clientes KROV y seguidores en redes). Entra a cada sorteo para ver el premio, las fechas y las reglas.
          </p>
        </header>

        {result.status === "error" ? (
          <p className="border border-krov-smoke bg-krov-coal p-8 text-center text-sm text-krov-ash">
            No pudimos cargar los sorteos. Intenta de nuevo en unos minutos.
          </p>
        ) : cards.length === 0 ? (
          <p className="border border-krov-smoke bg-krov-coal p-8 text-center text-sm text-krov-ash">
            No hay sorteos por ahora. Vuelve pronto.
          </p>
        ) : (
          <>
            <Section id="sorteos-activos" title="Activos" cards={active} featured />
            <Section id="sorteos-proximos" title="Próximamente" cards={scheduled} />
            <Section id="sorteos-anteriores" title="Anteriores" cards={past} />
          </>
        )}
      </div>
    </div>
  );
}
