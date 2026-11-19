"use client";

import Image from "next/image";
import { useId, useRef, useState } from "react";
import { ImagePlus, Loader2, X } from "lucide-react";
import { uploadGiveawayImage } from "@/services/uploadGiveawayImage";
import { errorCls, hintCls, labelCls } from "./ui";

interface ImageFieldProps {
  label: string;
  hint?: string;
  value: string | null;
  onChange: (url: string | null) => void;
  /** Tailwind aspect class of the preview, e.g. "aspect-[16/9]". */
  aspectClassName?: string;
  disabled?: boolean;
}

/**
 * Upload one giveaway image to Storage and hand back its public URL. The URL
 * is stored with the giveaway only when the form is saved; an abandoned
 * upload leaves an unreferenced object (harmless, like product images).
 */
export default function ImageField({
  label,
  hint,
  value,
  onChange,
  aspectClassName = "aspect-[16/9]",
  disabled = false,
}: ImageFieldProps) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    setUploading(true);
    try {
      onChange(await uploadGiveawayImage(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo subir la imagen.");
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div>
      <span className={labelCls} id={`${id}-label`}>
        {label}
      </span>
      <div
        className={`relative w-full overflow-hidden border border-dashed border-krov-edge bg-krov-void ${aspectClassName}`}
      >
        {value ? (
          <Image src={value} alt="" fill sizes="(max-width: 768px) 100vw, 480px" className="object-cover" />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-krov-dust">
            <ImagePlus size={28} strokeWidth={1.25} aria-hidden />
          </div>
        )}
        {uploading && (
          <div className="absolute inset-0 flex items-center justify-center bg-krov-void/70">
            <Loader2 className="animate-spin text-krov-rose" aria-label="Subiendo imagen" />
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={disabled || uploading}
          onClick={() => inputRef.current?.click()}
          aria-describedby={`${id}-label`}
          className="inline-flex min-h-10 items-center gap-2 border border-krov-edge px-3 text-xs uppercase tracking-[0.14em] text-krov-bone hover:border-krov-blood/60 disabled:opacity-50"
        >
          <ImagePlus size={14} aria-hidden /> {value ? "Reemplazar" : "Subir imagen"}
        </button>
        {value && (
          <button
            type="button"
            disabled={disabled || uploading}
            onClick={() => onChange(null)}
            className="inline-flex min-h-10 items-center gap-2 border border-krov-smoke px-3 text-xs uppercase tracking-[0.14em] text-krov-ash hover:text-krov-rose disabled:opacity-50"
          >
            <X size={14} aria-hidden /> Quitar
          </button>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/avif"
        className="sr-only"
        tabIndex={-1}
        aria-hidden
        onChange={(e) => onFile(e.target.files?.[0])}
      />
      {hint && <p className={hintCls}>{hint}</p>}
      {error && <p className={errorCls}>{error}</p>}
    </div>
  );
}
