import type { ProductCardData } from "@/types/product";

type GalleryImages = ProductCardData["product_images"];

function usable(url: string | null | undefined): url is string {
  return typeof url === "string" && url.trim() !== "";
}

/**
 * The URLs a card should try, in order: the image at `index` of the product's
 * gallery (sorted by `position`, the order the product page shows it), then the
 * gallery's first image as the fallback.
 *
 * The index is taken from the gallery as it is, so an image at `index` with no
 * usable URL falls back to the FIRST image — it never shifts to the next one.
 * `src` is `null` when the gallery has no usable image at all (the caller draws
 * its placeholder); `fallback` is `undefined` when it would repeat `src`. The
 * gallery itself is never reordered or modified.
 */
export function pickCardImage(
  images: GalleryImages | null | undefined,
  index: number
): { src: string | null; fallback: string | undefined } {
  const gallery = [...(images ?? [])].sort((a, b) => a.position - b.position);

  const first = gallery.map((img) => img.url).find(usable) ?? null;
  const preferred = index > 0 ? gallery[index]?.url : undefined;

  if (usable(preferred) && preferred !== first) {
    return { src: preferred, fallback: first ?? undefined };
  }
  return { src: first, fallback: undefined };
}
