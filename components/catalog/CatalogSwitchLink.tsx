import Link from "next/link";
import { ArrowRight } from "lucide-react";

/**
 * The one-tap route between the two catalogues: "Ver decants" on /products,
 * "Ver Perfumes" on /decants. Same shape on both so the pair reads as one
 * control.
 *
 * Styled after the toolbar's "Filtros" button (thin red border, rose uppercase
 * label) so it reads as navigation, not as a product action, and it keeps a
 * 44px touch target. Colour-only hover: no motion over a scrolling grid.
 * Server component.
 */
export default function CatalogSwitchLink({
  href,
  label,
}: {
  href: string;
  label: string;
}) {
  return (
    <Link
      href={href}
      className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg border border-krov-blood/40 px-4 text-[11px] uppercase tracking-[0.18em] text-krov-rose transition-colors duration-300 hover:border-krov-blood hover:text-krov-bone focus-visible:border-krov-blood"
    >
      {label}
      <ArrowRight size={14} aria-hidden />
    </Link>
  );
}
