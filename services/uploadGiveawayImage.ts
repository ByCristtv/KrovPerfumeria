import { supabase } from "@/lib/supabase/client";
import { compressImage } from "@/services/imageCompression";

/**
 * Giveaway images (cover, card, step illustrations) -> the public
 * `giveaway-images` bucket (migration 20261118000100).
 *
 * Same pipeline as product images: compressed in the browser by the shared
 * `compressImage`, uploaded as the signed-in admin (storage RLS allows writes
 * only when public.is_admin()). The object name is generated here — never the
 * uploaded file's name — so the URL always matches the pattern the database
 * accepts for giveaway images (`giveaways/<uuid>.<ext>`).
 */
const BUCKET = "giveaway-images";
const EXTENSION: Record<string, string> = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/avif": "avif",
};
/** Mirrors the bucket's file_size_limit. */
export const GIVEAWAY_IMAGE_MAX_BYTES = 3 * 1024 * 1024;

export async function uploadGiveawayImage(file: File): Promise<string> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") {
    throw new Error("Sube una imagen JPG, PNG, WebP o AVIF.");
  }
  const optimized = await compressImage(file);
  const ext = EXTENSION[optimized.type];
  if (!ext) throw new Error("Formato de imagen no admitido.");
  if (optimized.size > GIVEAWAY_IMAGE_MAX_BYTES) throw new Error("La imagen supera 3 MB incluso optimizada.");

  const path = `giveaways/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(path, optimized, { cacheControl: "31536000", contentType: optimized.type });
  if (error) throw new Error(`No se pudo subir la imagen: ${error.message}`);

  return supabase.storage.from(BUCKET).getPublicUrl(path).data.publicUrl;
}
