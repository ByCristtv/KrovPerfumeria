import { z } from "zod";
import { fromZonedInputValue } from "./datetime";
import { tierProblems } from "./purchaseTiers";
import type { GiveawaySavePayload } from "./types";

/**
 * The admin giveaway form: one zod schema used by the client form (instant
 * feedback) AND the server action (the untrusted body is parsed again). The
 * SQL function admin_save_giveaway re-validates everything a third time — its
 * limits are the ones mirrored here; change both together.
 *
 * Dates are `datetime-local` strings in Costa Rica time; `toSavePayload`
 * converts them to UTC instants.
 */

export const GIVEAWAY_IMAGE_URL_RE =
  /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/storage\/v1\/object\/public\/giveaway-images\/giveaways\/[A-Za-z0-9._/-]+$/;

const imageUrl = z
  .string()
  .max(1000)
  .regex(GIVEAWAY_IMAGE_URL_RE, "Sube la imagen desde este panel.")
  .nullable();

const optionalInt = (min: number, max: number, message: string) =>
  z.preprocess(
    (value) => (value === "" || value === null || value === undefined || Number.isNaN(value) ? null : value),
    z.number().int(message).min(min, message).max(max, message).nullable()
  );

const entries = z.number({ error: "Escribe un número." }).int("Un número entero.").min(1, "Mínimo 1.").max(1000, "Máximo 1000.");

const sourceSchema = z.object({ enabled: z.boolean(), baseEntries: entries });

export const giveawayFormSchema = z
  .object({
    title: z.string().trim().min(3, "Mínimo 3 caracteres.").max(120, "Máximo 120 caracteres."),
    slug: z
      .string()
      .trim()
      .min(3, "Mínimo 3 caracteres.")
      .max(80, "Máximo 80 caracteres.")
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Solo minúsculas, números y guiones."),
    shortDescription: z.string().max(280, "Máximo 280 caracteres."),
    description: z.string().max(10000, "Máximo 10 000 caracteres."),
    coverImageUrl: imageUrl,
    cardImageUrl: imageUrl,
    prizeTitle: z.string().trim().min(2, "Describe el premio.").max(120, "Máximo 120 caracteres."),
    prizeDescription: z.string().max(2000, "Máximo 2000 caracteres."),
    prizeValueCrc: optionalInt(1, 100_000_000, "Un monto entero en colones."),
    terms: z.string().max(20000, "Máximo 20 000 caracteres."),
    startsAt: z.string().min(1, "Elige la fecha de inicio."),
    endsAt: z.string().min(1, "Elige la fecha de cierre."),
    audience: z.enum(["public", "registered", "ranks"]),
    eligibleLevels: z.array(z.number().int().min(1)),
    requireVerifiedEmail: z.boolean(),
    displayOrder: z.number({ error: "Escribe un número." }).int().min(-1000).max(1000),
    sources: z.object({ krov: sourceSchema, instagram: sourceSchema, tiktok: sourceSchema }),
    purchase: z.object({
      enabled: z.boolean(),
      metric: z.enum(["order_count", "order_amount", "order_xp"]),
      period: z.enum(["all_time", "campaign", "custom"]),
      periodFrom: z.string(),
      periodTo: z.string(),
      eligibleStatuses: z.array(z.enum(["received", "shipped"])).min(1, "Elige al menos un estado.").max(2),
      countWholesaleOrders: z.boolean(),
      maxEntries: optionalInt(1, 100_000, "Un entero entre 1 y 100 000."),
      tiers: z.array(z.object({ minValue: z.number().int().min(1), entries: z.number().int().min(1).max(100_000) })).max(20),
    }),
    steps: z
      .array(
        z.object({
          title: z.string().trim().min(2, "Cada paso necesita un título.").max(120),
          description: z.string().max(1000, "Máximo 1000 caracteres."),
          imageUrl,
          isRequired: z.boolean(),
          validationMethod: z.enum(["none", "krov_account", "instagram_follower", "tiktok_follower", "purchase_history"]),
        })
      )
      .max(20, "Máximo 20 pasos."),
  })
  .superRefine((v, ctx) => {
    const starts = fromZonedInputValue(v.startsAt);
    const ends = fromZonedInputValue(v.endsAt);
    if (!starts) ctx.addIssue({ code: "custom", path: ["startsAt"], message: "Fecha no válida." });
    if (!ends) ctx.addIssue({ code: "custom", path: ["endsAt"], message: "Fecha no válida." });
    if (starts && ends && Date.parse(ends) <= Date.parse(starts)) {
      ctx.addIssue({ code: "custom", path: ["endsAt"], message: "El cierre debe ser posterior al inicio." });
    }

    const { krov, instagram, tiktok } = v.sources;
    if (!krov.enabled && !instagram.enabled && !tiktok.enabled) {
      ctx.addIssue({ code: "custom", path: ["sources"], message: "Activa al menos una fuente." });
    }
    if (v.audience !== "public" && (instagram.enabled || tiktok.enabled || !krov.enabled)) {
      ctx.addIssue({
        code: "custom",
        path: ["audience"],
        message: "Esta audiencia solo admite la fuente KROV: Instagram y TikTok no se vinculan a cuentas KROV.",
      });
    }
    if (v.audience === "ranks" && v.eligibleLevels.length === 0) {
      ctx.addIssue({ code: "custom", path: ["eligibleLevels"], message: "Elige al menos un rango." });
    }

    if (v.purchase.enabled) {
      if (!krov.enabled) {
        ctx.addIssue({
          code: "custom",
          path: ["purchase", "enabled"],
          message: "Las participaciones por compras requieren la fuente KROV.",
        });
      }
      if (v.purchase.tiers.length === 0) {
        ctx.addIssue({ code: "custom", path: ["purchase", "tiers"], message: "Agrega al menos un nivel." });
      }
    }
    const problems = tierProblems(v.purchase.tiers);
    if (problems.length > 0) {
      ctx.addIssue({ code: "custom", path: ["purchase", "tiers"], message: problems[0] });
    }
    if (v.purchase.period === "custom") {
      const from = fromZonedInputValue(v.purchase.periodFrom);
      const to = fromZonedInputValue(v.purchase.periodTo);
      if (!from || !to || Date.parse(to) <= Date.parse(from)) {
        ctx.addIssue({
          code: "custom",
          path: ["purchase", "periodTo"],
          message: "Elige un período válido (inicio antes que fin).",
        });
      }
    }

    v.steps.forEach((step, i) => {
      const linked =
        (step.validationMethod === "krov_account" && !krov.enabled) ||
        (step.validationMethod === "instagram_follower" && !instagram.enabled) ||
        (step.validationMethod === "tiktok_follower" && !tiktok.enabled) ||
        (step.validationMethod === "purchase_history" && !v.purchase.enabled);
      if (linked) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", i, "validationMethod"],
          message: "La fuente de esta validación está desactivada.",
        });
      }
    });
  });

export type GiveawayFormValues = z.input<typeof giveawayFormSchema>;
export type GiveawayFormParsed = z.output<typeof giveawayFormSchema>;

/** U+0300–U+036F (accents left by NFD), built from codes: no invisible characters in source. */
const COMBINING_MARKS = new RegExp(`[${String.fromCharCode(0x300)}-${String.fromCharCode(0x36f)}]`, "g");

/** Slug suggestion from a title: "Sorteo de Navidad 2026" -> "sorteo-de-navidad-2026". */
export function slugify(title: string): string {
  return title
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

/** Parsed form -> the admin_save_giveaway JSON contract. */
export function toSavePayload(v: GiveawayFormParsed): GiveawaySavePayload {
  const custom = v.purchase.period === "custom";
  return {
    title: v.title.trim(),
    slug: v.slug.trim(),
    short_description: v.shortDescription.trim(),
    description: v.description.trim(),
    cover_image_url: v.coverImageUrl,
    card_image_url: v.cardImageUrl,
    prize_title: v.prizeTitle.trim(),
    prize_description: v.prizeDescription.trim(),
    prize_value_crc: v.prizeValueCrc,
    terms: v.terms.trim(),
    starts_at: fromZonedInputValue(v.startsAt)!,
    ends_at: fromZonedInputValue(v.endsAt)!,
    audience: v.audience,
    eligible_levels: v.audience === "ranks" ? [...new Set(v.eligibleLevels)].sort((a, b) => a - b) : [],
    require_verified_email: v.requireVerifiedEmail,
    display_order: v.displayOrder,
    sources: {
      krov: { enabled: v.sources.krov.enabled, base_entries: v.sources.krov.baseEntries },
      instagram: { enabled: v.sources.instagram.enabled, base_entries: v.sources.instagram.baseEntries },
      tiktok: { enabled: v.sources.tiktok.enabled, base_entries: v.sources.tiktok.baseEntries },
    },
    purchase: {
      enabled: v.purchase.enabled,
      metric: v.purchase.metric,
      period: v.purchase.period,
      period_from: custom ? fromZonedInputValue(v.purchase.periodFrom) : null,
      period_to: custom ? fromZonedInputValue(v.purchase.periodTo) : null,
      eligible_statuses: [...new Set(v.purchase.eligibleStatuses)],
      count_wholesale_orders: v.purchase.countWholesaleOrders,
      max_entries: v.purchase.maxEntries,
      tiers: [...v.purchase.tiers]
        .sort((a, b) => a.minValue - b.minValue)
        .map((t) => ({ min_value: t.minValue, entries: t.entries })),
    },
    steps: v.steps.map((s) => ({
      title: s.title.trim(),
      description: s.description.trim(),
      image_url: s.imageUrl,
      is_required: s.isRequired,
      validation_method: s.validationMethod,
    })),
  };
}

/** Defaults for a new giveaway: KROV-only, no purchase bonus, closes in 30 days. */
export function emptyGiveawayForm(now: Date = new Date()): GiveawayFormValues {
  return {
    title: "",
    slug: "",
    shortDescription: "",
    description: "",
    coverImageUrl: null,
    cardImageUrl: null,
    prizeTitle: "",
    prizeDescription: "",
    prizeValueCrc: null,
    terms: "",
    startsAt: "",
    endsAt: "",
    audience: "public",
    eligibleLevels: [],
    requireVerifiedEmail: true,
    displayOrder: 0,
    sources: {
      krov: { enabled: true, baseEntries: 1 },
      instagram: { enabled: false, baseEntries: 1 },
      tiktok: { enabled: false, baseEntries: 1 },
    },
    purchase: {
      enabled: false,
      metric: "order_count",
      period: "campaign",
      periodFrom: "",
      periodTo: "",
      eligibleStatuses: ["received", "shipped"],
      countWholesaleOrders: true,
      maxEntries: null,
      tiers: [],
    },
    steps: [],
    ...(now && {}),
  };
}
