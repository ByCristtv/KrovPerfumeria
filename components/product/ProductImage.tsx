"use client";

import Image, { type ImageProps } from "next/image";
import type { SyntheticEvent } from "react";

export const PLACEHOLDER_IMAGE = "/placeholder.png";

/**
 * Swaps a failed photograph for the next candidate straight on the element, so
 * a grid of cards pays for no extra state or re-render: first `fallbackSrc` (if
 * the caller gave one and it has not been tried), then the placeholder.
 *
 * Both swaps use the raw file rather than an optimizer URL, which keeps them
 * working when the failure IS the optimizer (a 402 once the transformation
 * allowance runs out). The fallback is tried once (`data-fallback-tried`), and
 * if the placeholder itself fails the path check stops here, so this can never
 * loop.
 */
function swapOnError(event: SyntheticEvent<HTMLImageElement>, fallbackSrc?: string) {
  const img = event.currentTarget;

  if (fallbackSrc && img.dataset.fallbackTried !== "1") {
    img.dataset.fallbackTried = "1";
    img.removeAttribute("srcset");
    img.src = fallbackSrc;
    return;
  }

  if (new URL(img.src, window.location.href).pathname === PLACEHOLDER_IMAGE) return;
  img.removeAttribute("srcset");
  img.src = PLACEHOLDER_IMAGE;
}

interface ProductImageProps extends ImageProps {
  /** Tried once, before the placeholder, if `src` fails to load. */
  fallbackSrc?: string;
}

/**
 * `next/image` for a product photograph on a light plate: falls back to
 * `fallbackSrc` and then the placeholder when it fails, and never spends a
 * transformation on the placeholder.
 */
export default function ProductImage({
  alt,
  unoptimized,
  fallbackSrc,
  ...props
}: ProductImageProps) {
  return (
    <Image
      {...props}
      alt={alt}
      unoptimized={unoptimized || props.src === PLACEHOLDER_IMAGE}
      onError={(event) => swapOnError(event, fallbackSrc)}
    />
  );
}
