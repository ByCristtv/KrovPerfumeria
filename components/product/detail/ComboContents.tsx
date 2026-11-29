import Link from "next/link";
import { productPath } from "@/lib/seo/product";
import type { ComboItem } from "@/types/product";

interface ComboContentsProps {
  items: ComboItem[];
  /** The selected combo size: the amount poured of EACH perfume. */
  sizeMl: number;
}

const serif = "var(--font-krov-display), 'Cormorant Garamond', Georgia, serif";

/**
 * What a decant combo contains, read before choosing a size.
 *
 * Every perfume is listed whatever its catalog visibility (a hidden perfume is
 * still poured into the combo), but only listed perfumes link to their page — a
 * link to a hidden one would 404. The ml line follows the selected size, so
 * "5 ml de cada perfume" always matches the chip that is pressed.
 */
export default function ComboContents({ items, sizeMl }: ComboContentsProps) {
  if (items.length === 0) return null;

  return (
    <section aria-label="Este combo incluye" className="border border-krov-smoke bg-krov-coal px-3.5 py-3 md:px-4 md:py-3.5">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[10px] uppercase tracking-[0.28em] text-krov-ash">Este combo incluye</h2>
        <span className="text-[11px] text-krov-dust">
          {sizeMl} ml de cada perfume
        </span>
      </div>
      <ul className="mt-2 divide-y divide-krov-smoke/70 md:mt-2.5">
        {items.map((item) => (
          <li key={item.productId} className="flex items-baseline gap-2 py-1.5 first:pt-0 last:pb-0">
            {item.brand && (
              <span className="shrink-0 text-[10px] uppercase tracking-[0.18em] text-krov-dust">
                {item.brand}
              </span>
            )}
            {item.isListed ? (
              <Link
                href={productPath(item.slug)}
                className="min-w-0 truncate text-sm text-krov-bone underline-offset-4 transition-colors hover:text-krov-rose hover:underline"
                style={{ fontFamily: serif }}
              >
                {item.name}
              </Link>
            ) : (
              <span className="min-w-0 truncate text-sm text-krov-bone" style={{ fontFamily: serif }}>
                {item.name}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
