"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { Controller, useFieldArray, useForm, useWatch, type FieldErrors } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { saveGiveawayAction } from "@/app/admin/giveaways/actions";
import { describeTierRange, tierRanges } from "@/lib/giveaways/purchaseTiers";
import {
  AUDIENCE_LABEL,
  METRIC_LABEL,
  PERIOD_LABEL,
  SOURCE_LABEL,
  VALIDATION_LABEL,
} from "@/lib/giveaways/labels";
import {
  giveawayFormSchema,
  slugify,
  type GiveawayFormParsed,
  type GiveawayFormValues,
} from "@/lib/giveaways/schema";
import type { GiveawaySource, StepValidationMethod } from "@/lib/giveaways/types";
import ImageField from "./ImageField";
import { Feedback, Panel, errorCls, hintCls, inputCls, labelCls, primaryBtn, secondaryBtn } from "./ui";

interface GiveawayFormProps {
  giveawayId: string | null;
  initialValues: GiveawayFormValues;
  /** updated_at the form was loaded with (optimistic lock). */
  expectedUpdatedAt: string | null;
  ranks: { level: number; name: string }[];
  /** After the draw only presentation may change; the engine fields are frozen. */
  engineLocked?: boolean;
  readOnly?: boolean;
}

const SOURCES: GiveawaySource[] = ["krov", "instagram", "tiktok"];
const METHODS: StepValidationMethod[] = ["none", "krov_account", "instagram_follower", "tiktok_follower", "purchase_history"];

function FieldError({ message }: { message?: string }) {
  return message ? <p className={errorCls}>{message}</p> : null;
}

function Field({ label, htmlFor, hint, error, children }: {
  label: string;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className={labelCls}>
        {label}
      </label>
      {children}
      {hint && <p className={hintCls}>{hint}</p>}
      <FieldError message={error} />
    </div>
  );
}

function firstError(errors: FieldErrors<GiveawayFormValues>): string | null {
  const walk = (node: unknown): string | null => {
    if (!node || typeof node !== "object") return null;
    const record = node as Record<string, unknown>;
    if (typeof record.message === "string" && record.message) return record.message;
    for (const value of Object.values(record)) {
      if (value && typeof value === "object" && value !== record.ref) {
        const found = walk(value);
        if (found) return found;
      }
    }
    return null;
  };
  return walk(errors);
}

/**
 * Create / edit a giveaway. Client validation (same zod schema as the server
 * action) only gives instant feedback; the server action and the SQL function
 * re-validate everything. Publishing is NOT done here — see GiveawayStatusPanel.
 */
export default function GiveawayForm({
  giveawayId,
  initialValues,
  expectedUpdatedAt,
  ranks,
  engineLocked = false,
  readOnly = false,
}: GiveawayFormProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const [updatedAt, setUpdatedAt] = useState(expectedUpdatedAt);
  const [slugTouched, setSlugTouched] = useState(Boolean(giveawayId));

  const form = useForm<GiveawayFormValues, unknown, GiveawayFormParsed>({
    resolver: zodResolver(giveawayFormSchema),
    defaultValues: initialValues,
    mode: "onBlur",
  });
  const { register, control, handleSubmit, setValue, formState } = form;
  const errors = formState.errors;
  const steps = useFieldArray({ control, name: "steps" });
  const tiers = useFieldArray({ control, name: "purchase.tiers" });

  const audience = useWatch({ control, name: "audience" });
  const sources = useWatch({ control, name: "sources" });
  const purchase = useWatch({ control, name: "purchase" });

  const disabled = readOnly || isPending;
  const engineDisabled = disabled || engineLocked;

  const onValid = (values: GiveawayFormParsed) => {
    setFeedback(null);
    startTransition(async () => {
      const result = await saveGiveawayAction({ giveawayId, values, expectedUpdatedAt: updatedAt });
      if (!result.ok || !result.data) {
        setFeedback({ kind: "error", message: result.message });
        return;
      }
      if (!giveawayId) {
        router.push(`/admin/giveaways/${result.data.id}`);
        return;
      }
      setUpdatedAt(result.data.updatedAt);
      setFeedback({ kind: "success", message: result.message });
      router.refresh();
    });
  };

  const onInvalid = (errs: FieldErrors<GiveawayFormValues>) => {
    setFeedback({ kind: "error", message: firstError(errs) ?? "Revisa los campos marcados." });
  };

  const audienceRestricted = audience !== "public";

  return (
    <form onSubmit={handleSubmit(onValid, onInvalid)} noValidate className="space-y-6" aria-label="Configuración del sorteo">
      {engineLocked && (
        <Feedback
          kind="info"
          message="El sorteo ya se realizó: puedes corregir textos, imágenes y pasos, pero no fechas, audiencia, fuentes ni reglas."
        />
      )}

      {/* ── Contenido ─────────────────────────────────────────────────────── */}
      <Panel title="Contenido" description="Lo que ven los visitantes en la tarjeta y en la página del sorteo.">
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Título" htmlFor="gw-title" error={errors.title?.message}>
            <input
              id="gw-title"
              className={inputCls}
              disabled={disabled}
              {...register("title", {
                onChange: (e) => {
                  if (!slugTouched) setValue("slug", slugify(e.target.value), { shouldValidate: false });
                },
              })}
            />
          </Field>
          <Field
            label="URL (slug)"
            htmlFor="gw-slug"
            hint={<>Se publica en /sorteos/<strong>{form.getValues("slug") || "…"}</strong></>}
            error={errors.slug?.message}
          >
            <input
              id="gw-slug"
              className={inputCls}
              disabled={disabled}
              {...register("slug", { onChange: () => setSlugTouched(true) })}
            />
          </Field>
          <div className="md:col-span-2">
            <Field
              label="Descripción corta"
              htmlFor="gw-short"
              hint="Para la tarjeta del listado y el carrusel (máximo 280 caracteres)."
              error={errors.shortDescription?.message}
            >
              <textarea id="gw-short" rows={2} className={inputCls} disabled={disabled} {...register("shortDescription")} />
            </Field>
          </div>
          <div className="md:col-span-2">
            <Field
              label="Descripción completa"
              htmlFor="gw-description"
              hint="Texto plano: una línea en blanco separa párrafos; las líneas que empiezan con «- » forman una lista."
              error={errors.description?.message}
            >
              <textarea id="gw-description" rows={6} className={inputCls} disabled={disabled} {...register("description")} />
            </Field>
          </div>
          <Controller
            control={control}
            name="coverImageUrl"
            render={({ field }) => (
              <ImageField
                label="Imagen de portada"
                hint="Página del sorteo. Recomendado 1600×900."
                value={field.value}
                onChange={field.onChange}
                disabled={disabled}
              />
            )}
          />
          <Controller
            control={control}
            name="cardImageUrl"
            render={({ field }) => (
              <ImageField
                label="Imagen de tarjeta"
                hint="Listado y carrusel. Si falta, se usa la portada."
                value={field.value}
                onChange={field.onChange}
                aspectClassName="aspect-[4/5]"
                disabled={disabled}
              />
            )}
          />
        </div>
      </Panel>

      {/* ── Premio ────────────────────────────────────────────────────────── */}
      <Panel title="Premio" description="Cada sorteo define su propio premio y condiciones.">
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Premio" htmlFor="gw-prize" error={errors.prizeTitle?.message}>
            <input
              id="gw-prize"
              className={inputCls}
              placeholder="Ej.: Un perfume a elección"
              disabled={disabled}
              {...register("prizeTitle")}
            />
          </Field>
          <Field
            label="Valor de referencia (₡, opcional)"
            htmlFor="gw-prize-value"
            hint="Solo informativo, p. ej. «valorado en hasta ₡50 000»."
            error={errors.prizeValueCrc?.message}
          >
            <input
              id="gw-prize-value"
              type="number"
              inputMode="numeric"
              min={1}
              className={inputCls}
              disabled={disabled}
              {...register("prizeValueCrc", { setValueAs: (v) => (v === "" || v === null ? null : Number(v)) })}
            />
          </Field>
          <div className="md:col-span-2">
            <Field label="Detalle del premio" htmlFor="gw-prize-desc" error={errors.prizeDescription?.message}>
              <textarea id="gw-prize-desc" rows={3} className={inputCls} disabled={disabled} {...register("prizeDescription")} />
            </Field>
          </div>
        </div>
      </Panel>

      {/* ── Fechas ────────────────────────────────────────────────────────── */}
      <Panel
        title="Fechas y prioridad"
        description="Hora de Costa Rica. El estado (próximamente, activo, finalizado) sale de estas fechas; el cierre detiene las importaciones, pero el ganador solo se elige cuando un administrador ejecuta el sorteo."
      >
        <div className="grid gap-5 md:grid-cols-3">
          <Field label="Inicio" htmlFor="gw-starts" error={errors.startsAt?.message}>
            <input id="gw-starts" type="datetime-local" className={inputCls} disabled={engineDisabled} {...register("startsAt")} />
          </Field>
          <Field label="Cierre" htmlFor="gw-ends" error={errors.endsAt?.message}>
            <input id="gw-ends" type="datetime-local" className={inputCls} disabled={engineDisabled} {...register("endsAt")} />
          </Field>
          <Field
            label="Prioridad de visualización"
            htmlFor="gw-order"
            hint="Menor número = aparece primero (−1000 a 1000)."
            error={errors.displayOrder?.message}
          >
            <input
              id="gw-order"
              type="number"
              className={inputCls}
              disabled={disabled}
              {...register("displayOrder", { valueAsNumber: true })}
            />
          </Field>
        </div>
      </Panel>

      {/* ── Audiencia ─────────────────────────────────────────────────────── */}
      <Panel
        title="Audiencia"
        description="Todos los sorteos son visibles para cualquier visitante. La audiencia decide quién puede participar."
      >
        <fieldset disabled={engineDisabled} className="space-y-4">
          <legend className="sr-only">Audiencia</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {(["public", "registered", "ranks"] as const).map((value) => (
              <label
                key={value}
                className={`flex cursor-pointer items-center gap-3 border px-4 py-3 text-sm ${
                  audience === value ? "border-krov-blood bg-krov-blood/10 text-krov-bone" : "border-krov-smoke text-krov-ash"
                }`}
              >
                <input type="radio" value={value} {...register("audience")} className="accent-krov-blood" />
                {AUDIENCE_LABEL[value]}
              </label>
            ))}
          </div>
          <FieldError message={errors.audience?.message} />
          {audienceRestricted && (
            <p className={hintCls}>
              Solo la fuente KROV puede usarse: las identidades de Instagram y TikTok no se vinculan a cuentas KROV, así
              que no tienen registro ni rango.
            </p>
          )}

          {audience === "ranks" && (
            <div>
              <span className={labelCls}>Rangos que participan</span>
              <Controller
                control={control}
                name="eligibleLevels"
                render={({ field }) => (
                  <div className="flex flex-wrap gap-2">
                    {ranks.map((rank) => {
                      const checked = field.value.includes(rank.level);
                      return (
                        <label
                          key={rank.level}
                          className={`flex cursor-pointer items-center gap-2 border px-3 py-2 text-sm ${
                            checked ? "border-krov-blood text-krov-bone" : "border-krov-smoke text-krov-ash"
                          }`}
                        >
                          <input
                            type="checkbox"
                            className="accent-krov-blood"
                            checked={checked}
                            onChange={(e) =>
                              field.onChange(
                                e.target.checked
                                  ? [...field.value, rank.level]
                                  : field.value.filter((l: number) => l !== rank.level)
                              )
                            }
                          />
                          {rank.name}
                        </label>
                      );
                    })}
                    {ranks.length === 0 && <p className={errorCls}>No se pudieron cargar los rangos.</p>}
                  </div>
                )}
              />
              <FieldError message={errors.eligibleLevels?.message} />
            </div>
          )}

          <label className="flex items-start gap-3 text-sm text-krov-ash">
            <input type="checkbox" className="mt-1 accent-krov-blood" {...register("requireVerifiedEmail")} />
            <span>
              Las cuentas KROV deben tener el correo confirmado.
              <span className="block text-xs text-krov-dust">
                Además, nunca participan cuentas de administrador, suspendidas, eliminadas o creadas después del cierre.
              </span>
            </span>
          </label>
        </fieldset>
      </Panel>

      {/* ── Fuentes ───────────────────────────────────────────────────────── */}
      <Panel
        title="Fuentes de participantes"
        description="Nadie se inscribe: los participantes se generan de las fuentes activas. Cada fuente es una identidad separada (la misma persona en Instagram y TikTok cuenta como dos identidades)."
      >
        <fieldset disabled={engineDisabled} className="grid gap-4 md:grid-cols-3">
          <legend className="sr-only">Fuentes</legend>
          {SOURCES.map((source) => {
            const enabled = sources?.[source]?.enabled;
            const blocked = audienceRestricted && source !== "krov";
            return (
              <div key={source} className={`border p-4 ${enabled ? "border-krov-blood/60" : "border-krov-smoke"}`}>
                <label className="flex items-center justify-between gap-3 text-sm text-krov-bone">
                  {SOURCE_LABEL[source]}
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-krov-blood"
                    disabled={blocked && !enabled}
                    {...register(`sources.${source}.enabled`)}
                  />
                </label>
                <p className="mt-1 text-xs text-krov-dust">
                  {source === "krov"
                    ? "Clientes registrados, filtrados por la audiencia."
                    : `Seguidores de la última importación de ${SOURCE_LABEL[source]} confirmada.`}
                </p>
                <div className="mt-3">
                  <label htmlFor={`gw-src-${source}`} className={labelCls}>
                    Participaciones base
                  </label>
                  <input
                    id={`gw-src-${source}`}
                    type="number"
                    min={1}
                    max={1000}
                    className={inputCls}
                    disabled={!enabled || engineDisabled}
                    {...register(`sources.${source}.baseEntries`, { valueAsNumber: true })}
                  />
                  <FieldError message={errors.sources?.[source]?.baseEntries?.message} />
                </div>
              </div>
            );
          })}
        </fieldset>
        <FieldError message={(errors.sources as { message?: string } | undefined)?.message} />
      </Panel>

      {/* ── Compras ───────────────────────────────────────────────────────── */}
      <Panel
        title="Participaciones extra por compras"
        description="Solo para identidades KROV. Se elige UN nivel por persona según el criterio, sin sumar niveles ni contar dos veces la misma compra. Nunca cuentan pedidos pendientes, cancelados, rechazados, fallidos o reembolsados."
      >
        <fieldset disabled={engineDisabled} className="space-y-5">
          <legend className="sr-only">Compras</legend>
          <label className="flex items-center gap-3 text-sm text-krov-bone">
            <input type="checkbox" className="h-4 w-4 accent-krov-blood" {...register("purchase.enabled")} />
            Activar participaciones por compras
          </label>
          <FieldError message={errors.purchase?.enabled?.message} />

          {purchase?.enabled && (
            <>
              <div className="grid gap-5 md:grid-cols-3">
                <Field label="Criterio" htmlFor="gw-metric">
                  <select id="gw-metric" className={inputCls} {...register("purchase.metric")}>
                    {(Object.keys(METRIC_LABEL) as (keyof typeof METRIC_LABEL)[]).map((m) => (
                      <option key={m} value={m}>
                        {METRIC_LABEL[m]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Período de compras" htmlFor="gw-period">
                  <select id="gw-period" className={inputCls} {...register("purchase.period")}>
                    {(Object.keys(PERIOD_LABEL) as (keyof typeof PERIOD_LABEL)[]).map((p) => (
                      <option key={p} value={p}>
                        {PERIOD_LABEL[p]}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field
                  label="Máximo de participaciones por compras"
                  htmlFor="gw-max"
                  hint="Opcional."
                  error={errors.purchase?.maxEntries?.message}
                >
                  <input
                    id="gw-max"
                    type="number"
                    min={1}
                    className={inputCls}
                    {...register("purchase.maxEntries", { setValueAs: (v) => (v === "" || v === null ? null : Number(v)) })}
                  />
                </Field>
              </div>

              {purchase.period === "custom" && (
                <div className="grid gap-5 md:grid-cols-2">
                  <Field label="Desde" htmlFor="gw-pfrom">
                    <input id="gw-pfrom" type="datetime-local" className={inputCls} {...register("purchase.periodFrom")} />
                  </Field>
                  <Field label="Hasta" htmlFor="gw-pto" error={errors.purchase?.periodTo?.message}>
                    <input id="gw-pto" type="datetime-local" className={inputCls} {...register("purchase.periodTo")} />
                  </Field>
                </div>
              )}

              <div className="grid gap-5 md:grid-cols-2">
                <div>
                  <span className={labelCls}>Estados de pedido que cuentan</span>
                  <div className="flex flex-wrap gap-3 text-sm text-krov-ash">
                    {(
                      [
                        ["received", "Recibido (pago confirmado)"],
                        ["shipped", "Enviado"],
                      ] as const
                    ).map(([value, label]) => (
                      <label key={value} className="flex items-center gap-2">
                        <input type="checkbox" value={value} className="accent-krov-blood" {...register("purchase.eligibleStatuses")} />
                        {label}
                      </label>
                    ))}
                  </div>
                  <FieldError message={errors.purchase?.eligibleStatuses?.message} />
                </div>
                <label className="flex items-start gap-3 self-end text-sm text-krov-ash">
                  <input type="checkbox" className="mt-1 accent-krov-blood" {...register("purchase.countWholesaleOrders")} />
                  Contar pedidos mayoristas
                </label>
              </div>

              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span className={labelCls}>Niveles (desde → participaciones)</span>
                  <button
                    type="button"
                    className={secondaryBtn}
                    onClick={() => {
                      const last = purchase.tiers?.[purchase.tiers.length - 1];
                      tiers.append({ minValue: last ? last.minValue + 1 : 1, entries: last ? last.entries + 1 : 1 });
                    }}
                  >
                    <Plus size={14} aria-hidden /> Nivel
                  </button>
                </div>
                <div className="space-y-2">
                  {tiers.fields.map((tier, i) => (
                    <div key={tier.id} className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
                      <div>
                        <label htmlFor={`gw-tier-min-${i}`} className="sr-only">
                          Desde (nivel {i + 1})
                        </label>
                        <input
                          id={`gw-tier-min-${i}`}
                          type="number"
                          min={1}
                          className={inputCls}
                          placeholder="Desde"
                          {...register(`purchase.tiers.${i}.minValue`, { valueAsNumber: true })}
                        />
                      </div>
                      <div>
                        <label htmlFor={`gw-tier-entries-${i}`} className="sr-only">
                          Participaciones (nivel {i + 1})
                        </label>
                        <input
                          id={`gw-tier-entries-${i}`}
                          type="number"
                          min={1}
                          className={inputCls}
                          placeholder="Participaciones"
                          {...register(`purchase.tiers.${i}.entries`, { valueAsNumber: true })}
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => tiers.remove(i)}
                        aria-label={`Quitar nivel ${i + 1}`}
                        className="flex h-11 w-11 items-center justify-center border border-krov-smoke text-krov-ash hover:text-krov-rose"
                      >
                        <Trash2 size={15} aria-hidden />
                      </button>
                    </div>
                  ))}
                </div>
                <FieldError message={(errors.purchase?.tiers as { message?: string } | undefined)?.message} />
                {(purchase.tiers?.length ?? 0) > 0 && (
                  <ul className="mt-3 space-y-1 text-xs text-krov-ash">
                    {tierRanges(
                      (purchase.tiers ?? []).filter((t) => Number.isFinite(t.minValue) && Number.isFinite(t.entries))
                    ).map((range) => (
                      <li key={range.from}>
                        {describeTierRange(purchase.metric, range)} → +{range.entries} participaciones
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </fieldset>
      </Panel>

      {/* ── Pasos ─────────────────────────────────────────────────────────── */}
      <Panel
        title="Pasos de participación"
        description="Se muestran en la página pública, en este orden. Los pasos vinculados a una fuente toman su valor de esa fuente; los informativos no se verifican ni suman participaciones."
        actions={
          <button
            type="button"
            className={secondaryBtn}
            disabled={disabled || steps.fields.length >= 20}
            onClick={() =>
              steps.append({ title: "", description: "", imageUrl: null, isRequired: false, validationMethod: "none" })
            }
          >
            <Plus size={14} aria-hidden /> Paso
          </button>
        }
      >
        {steps.fields.length === 0 && <p className="text-sm text-krov-dust">Sin pasos todavía.</p>}
        <ol className="space-y-4">
          {steps.fields.map((step, i) => {
            const method = form.getValues(`steps.${i}.validationMethod`);
            return (
              <li key={step.id} className="border border-krov-smoke bg-krov-void p-4">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="text-xs uppercase tracking-[0.18em] text-krov-dust">Paso {i + 1}</span>
                  <div className="flex gap-1">
                    <button
                      type="button"
                      aria-label={`Subir paso ${i + 1}`}
                      disabled={disabled || i === 0}
                      onClick={() => steps.move(i, i - 1)}
                      className="flex h-10 w-10 items-center justify-center border border-krov-smoke text-krov-ash hover:text-krov-bone disabled:opacity-30"
                    >
                      <ArrowUp size={15} aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label={`Bajar paso ${i + 1}`}
                      disabled={disabled || i === steps.fields.length - 1}
                      onClick={() => steps.move(i, i + 1)}
                      className="flex h-10 w-10 items-center justify-center border border-krov-smoke text-krov-ash hover:text-krov-bone disabled:opacity-30"
                    >
                      <ArrowDown size={15} aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label={`Eliminar paso ${i + 1}`}
                      disabled={disabled}
                      onClick={() => steps.remove(i)}
                      className="flex h-10 w-10 items-center justify-center border border-krov-smoke text-krov-ash hover:text-krov-rose"
                    >
                      <Trash2 size={15} aria-hidden />
                    </button>
                  </div>
                </div>
                <div className="grid gap-4 md:grid-cols-[1fr_200px]">
                  <div className="space-y-4">
                    <Field label="Título" htmlFor={`gw-step-title-${i}`} error={errors.steps?.[i]?.title?.message}>
                      <input id={`gw-step-title-${i}`} className={inputCls} disabled={disabled} {...register(`steps.${i}.title`)} />
                    </Field>
                    <Field label="Descripción" htmlFor={`gw-step-desc-${i}`} error={errors.steps?.[i]?.description?.message}>
                      <textarea
                        id={`gw-step-desc-${i}`}
                        rows={2}
                        className={inputCls}
                        disabled={disabled}
                        {...register(`steps.${i}.description`)}
                      />
                    </Field>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field
                        label="Validación"
                        htmlFor={`gw-step-method-${i}`}
                        error={errors.steps?.[i]?.validationMethod?.message}
                        hint={
                          method === "krov_account" || method === "instagram_follower" || method === "tiktok_follower"
                            ? `Valor: ${
                                sources?.[
                                  method === "krov_account" ? "krov" : method === "instagram_follower" ? "instagram" : "tiktok"
                                ]?.baseEntries ?? "—"
                              } participación(es), tomado de la fuente.`
                            : method === "purchase_history"
                              ? "Valor: según los niveles de compras."
                              : "No suma participaciones."
                        }
                      >
                        <select
                          id={`gw-step-method-${i}`}
                          className={inputCls}
                          disabled={disabled}
                          {...register(`steps.${i}.validationMethod`)}
                        >
                          {METHODS.map((m) => (
                            <option key={m} value={m}>
                              {VALIDATION_LABEL[m]}
                            </option>
                          ))}
                        </select>
                      </Field>
                      <label className="flex items-center gap-3 self-center text-sm text-krov-ash">
                        <input type="checkbox" className="accent-krov-blood" disabled={disabled} {...register(`steps.${i}.isRequired`)} />
                        Obligatorio
                      </label>
                    </div>
                  </div>
                  <Controller
                    control={control}
                    name={`steps.${i}.imageUrl`}
                    render={({ field }) => (
                      <ImageField
                        label="Imagen"
                        value={field.value}
                        onChange={field.onChange}
                        aspectClassName="aspect-square"
                        disabled={disabled}
                      />
                    )}
                  />
                </div>
              </li>
            );
          })}
        </ol>
      </Panel>

      {/* ── Términos ──────────────────────────────────────────────────────── */}
      <Panel title="Términos y condiciones">
        <Field label="Términos" htmlFor="gw-terms" error={errors.terms?.message}>
          <textarea id="gw-terms" rows={8} className={inputCls} disabled={disabled} {...register("terms")} />
        </Field>
      </Panel>

      <div className="sticky bottom-0 z-10 -mx-1 flex flex-col gap-3 border-t border-krov-smoke bg-krov-void/95 px-1 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-h-5 flex-1">{feedback && <Feedback kind={feedback.kind} message={feedback.message} />}</div>
        {!readOnly && (
          <button type="submit" className={primaryBtn} disabled={disabled}>
            {isPending ? "Guardando…" : giveawayId ? "Guardar cambios" : "Crear borrador"}
          </button>
        )}
      </div>
    </form>
  );
}
