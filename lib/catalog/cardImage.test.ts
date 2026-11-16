import { describe, expect, it } from "vitest";
import { pickCardImage } from "./cardImage";

const img = (url: string, position: number) => ({ url, position });

describe("pickCardImage", () => {
  it("index 0 is the gallery's first image by position, not by array order", () => {
    const images = [img("b.avif", 1), img("a.avif", 0)];
    expect(pickCardImage(images, 0)).toEqual({ src: "a.avif", fallback: undefined });
  });

  it("index 1 is the second image, with the first as its fallback", () => {
    const images = [img("c.avif", 2), img("b.avif", 1), img("a.avif", 0)];
    expect(pickCardImage(images, 1)).toEqual({ src: "b.avif", fallback: "a.avif" });
  });

  it("falls back to the first image when there is no second one", () => {
    expect(pickCardImage([img("a.avif", 0)], 1)).toEqual({ src: "a.avif", fallback: undefined });
  });

  it("an unusable second image falls back to the first, never to the third", () => {
    const images = [img("a.avif", 0), img("  ", 1), img("c.avif", 2)];
    expect(pickCardImage(images, 1)).toEqual({ src: "a.avif", fallback: undefined });
  });

  it("skips an unusable first image when choosing the fallback", () => {
    const images = [img("", 0), img("b.avif", 1), img("c.avif", 2)];
    // gallery[1] is b; the first USABLE image is also b, so nothing to fall back to.
    expect(pickCardImage(images, 1)).toEqual({ src: "b.avif", fallback: undefined });
  });

  it("returns null when the gallery has no usable image", () => {
    expect(pickCardImage([], 1)).toEqual({ src: null, fallback: undefined });
    expect(pickCardImage(null, 0)).toEqual({ src: null, fallback: undefined });
    expect(pickCardImage([img("", 0)], 1)).toEqual({ src: null, fallback: undefined });
  });

  it("does not reorder the gallery it was given", () => {
    const images = [img("b.avif", 1), img("a.avif", 0)];
    pickCardImage(images, 1);
    expect(images.map((i) => i.url)).toEqual(["b.avif", "a.avif"]);
  });
});
