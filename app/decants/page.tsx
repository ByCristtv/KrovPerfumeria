import type { Metadata } from "next";
import Link from "next/link";
import JsonLd from "@/components/seo/JsonLd";
import CatalogToolbar from "@/components/catalog/CatalogToolbar";
import CatalogResults from "@/components/catalog/CatalogResults";
import CatalogLinks from "@/components/catalog/CatalogLinks";
import CatalogSwitchLink from "@/components/catalog/CatalogSwitchLink";
import { getDecantCatalog } from "@/features/products/getDecantCatalog";
import { parseCatalogPage, type RawSearchParams } from "@/lib/catalogParams";
import {
  hasActiveDecantFilters,
  isDecantCatalogFilteredView,
  parseDecantCatalogFilters,
} from "@/lib/decantCatalogParams";
import { breadcrumbSchema } from "@/lib/seo/jsonLd";
import { LANDINGS, landingContext, landingMetadata } from "@/lib/seo/landings";

const landing = LANDINGS["decants"];

const serif = "var(--font-krov-display), 'Cormorant Garamond', Georgia, serif";

interface DecantsPageProps {
  // Next.js 16: searchParams is async.
  searchParams: Promise<RawSearchParams>;
}

/**
 * The plain listing (and its numbered pages) is the indexable landing; any
 * searched, category-filtered or re-sorted view is `noindex, follow` — the
 * same rule /products applies (lib/seo/catalog.ts).
 */
export async function generateMetadata({ searchParams }: DecantsPageProps): Promise<Metadata> {
  const sp = await searchParams;
  const filters = parseDecantCatalogFilters(sp);
  // Same request-scoped cache as the page body: one query serves both.
  const result = await getDecantCatalog(parseCatalogPage(sp), filters);
  return landingMetadata(landing, result, { filteredView: isDecantCatalogFilteredView(filters) });
}

/**
 * /decants — the decants catalogue.
 *
 * Built for a visitor who already knows what a decant is: the toolbar and the
 * grid lead, with only a one-line heading and the breadcrumb above them. The
 * explanation of what a decant is stays on the page, visible, but BELOW the
 * catalogue, where it informs instead of delaying.
 *
 * Only three controls exist here — name search, category, sort — and only
 * those params are parsed (lib/decantCatalogParams.ts). Membership is "a decant
 * the pool can pour right now", and price sorts use the cheapest such decant
 * (features/products/getDecantCatalog.ts).
 */
export default async function DecantsPage({ searchParams }: DecantsPageProps) {
  const sp = await searchParams;
  const filters = parseDecantCatalogFilters(sp);
  const result = await getDecantCatalog(parseCatalogPage(sp), filters);

  return (
    <div className="relative min-h-screen bg-krov-void">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 bg-gradient-to-b from-krov-ink via-krov-void to-krov-void"
      />

      {/* The names mirror the visible breadcrumb below. */}
      <JsonLd
        data={breadcrumbSchema([
          { name: "KROV", path: "/" },
          { name: landing.navLabel, path: landing.path },
        ])}
      />

      <div className="relative mx-auto max-w-7xl px-5 pb-24 pt-24 sm:px-8 md:pt-28">
        <header className="mb-5 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
          <h1
            className="text-2xl leading-tight text-krov-bone md:text-3xl"
            style={{ fontFamily: serif }}
          >
            {landing.heading}
          </h1>
          <nav aria-label="Migas" className="text-[10px] uppercase tracking-[0.24em] text-krov-dust">
            <ol className="flex items-center">
              <li>
                <Link href="/" className="transition-colors hover:text-krov-bone">
                  KROV
                </Link>
              </li>
              <li className="flex items-center">
                <span className="mx-2.5 text-krov-smoke" aria-hidden>
                  /
                </span>
                <span aria-current="page" className="text-krov-rose">
                  {landing.navLabel}
                </span>
              </li>
            </ol>
          </nav>
        </header>

        <CatalogToolbar filters={filters} variant="decants" />

        <CatalogResults
          result={result}
          filtered={hasActiveDecantFilters(filters)}
          view="decants"
          switchLink={<CatalogSwitchLink href="/products" label="Ver Perfumes" />}
        />

        {/* Secondary, visible context for shoppers new to decants (and for
            search engines). Never hidden: it simply comes after the products. */}
        <section aria-labelledby="sobre-los-decants" className="mt-20 border-t border-krov-smoke/60 pt-10">
          <h2 id="sobre-los-decants" className="krov-eyebrow">
            Sobre los decants
          </h2>
          <p className="mt-4 max-w-2xl text-sm leading-relaxed text-krov-ash">
            {landing.intro(landingContext(result))}
          </p>
        </section>

        <CatalogLinks
          heading="Sigue explorando"
          links={[
            ...landing.related.map((slug) => ({
              href: LANDINGS[slug].path,
              label: LANDINGS[slug].navLabel,
            })),
            { href: "/products", label: "Ver todo el catálogo" },
          ]}
        />
      </div>
    </div>
  );
}
