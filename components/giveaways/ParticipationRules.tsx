import Image from "next/image";
import Link from "next/link";
import { CheckCircle2, Info } from "lucide-react";
import { describeTierRange, tierRanges } from "@/lib/giveaways/purchaseTiers";
import { formatCount } from "@/lib/giveaways/format";
import { formatGiveawayDate } from "@/lib/giveaways/datetime";
import { METRIC_LABEL, SOURCE_LABEL, SOURCE_PUBLIC_DESCRIPTION, VALIDATION_PUBLIC } from "@/lib/giveaways/labels";
import type { GiveawayStep, PublicGiveawayDetail } from "@/lib/giveaways/types";

const serif = "var(--font-krov-display), 'Cormorant Garamond', Georgia, serif";

function plural(n: number, one: string, many: string) {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

/** A step's participation value, read from the rule it is linked to (never stored twice). */
export function stepValue(step: GiveawayStep, giveaway: PublicGiveawayDetail): string | null {
  const base = (source: "krov" | "instagram" | "tiktok") =>
    giveaway.sourceRules.find((r) => r.source === source)?.baseEntries ?? null;
  switch (step.validationMethod) {
    case "krov_account": {
      const n = base("krov");
      return n === null ? null : `+${plural(n, "participación", "participaciones")}`;
    }
    case "instagram_follower": {
      const n = base("instagram");
      return n === null ? null : `+${plural(n, "participación", "participaciones")}`;
    }
    case "tiktok_follower": {
      const n = base("tiktok");
      return n === null ? null : `+${plural(n, "participación", "participaciones")}`;
    }
    case "purchase_history": {
      const rule = giveaway.purchaseRule;
      if (!rule || rule.tiers.length === 0) return null;
      const top = Math.max(...rule.tiers.map((t) => t.entries));
      const max = rule.maxEntries === null ? top : Math.min(top, rule.maxEntries);
      return `Hasta +${plural(max, "participación", "participaciones")}`;
    }
    default:
      return null;
  }
}

function periodText(giveaway: PublicGiveawayDetail): string {
  const rule = giveaway.purchaseRule!;
  if (rule.period === "campaign") {
    return `compras hechas entre el ${formatGiveawayDate(giveaway.startsAt)} y el cierre del sorteo`;
  }
  if (rule.period === "custom" && rule.periodFrom && rule.periodTo) {
    return `compras hechas entre el ${formatGiveawayDate(rule.periodFrom)} y el ${formatGiveawayDate(rule.periodTo)}`;
  }
  return "todas tus compras hasta el cierre del sorteo";
}

/**
 * How participation works, in plain language. States only what the engine
 * does: no enrollment, sources as configured, separate identities, and the
 * purchase rule exactly as it is applied.
 */
export default function ParticipationRules({ giveaway }: { giveaway: PublicGiveawayDetail }) {
  const rule = giveaway.purchaseRule;
  const hasKrov = giveaway.sourceRules.some((r) => r.source === "krov");
  const hasSocial = giveaway.sourceRules.some((r) => r.source !== "krov");

  return (
    <div className="space-y-10">
      <section aria-labelledby="como-participar">
        <h2 id="como-participar" className="text-2xl text-krov-bone md:text-3xl" style={{ fontFamily: serif }}>
          ¿Cómo participo?
        </h2>
        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-krov-ash md:text-base">
          No tienes que inscribirte ni llenar ningún formulario. KROV arma automáticamente la lista de participantes con
          las fuentes de este sorteo:
        </p>
        <ul className="mt-5 grid gap-3 sm:grid-cols-2">
          {giveaway.sourceRules.map((r) => (
            <li key={r.source} className="border border-krov-smoke bg-krov-coal p-4">
              <p className="flex items-center justify-between gap-3 text-krov-bone">
                {SOURCE_LABEL[r.source]}
                <span className="text-sm text-krov-rose">+{plural(r.baseEntries, "participación", "participaciones")}</span>
              </p>
              <p className="mt-1 text-sm text-krov-ash">{SOURCE_PUBLIC_DESCRIPTION[r.source]}</p>
            </li>
          ))}
        </ul>
        <ul className="mt-5 space-y-2 text-sm text-krov-ash">
          {giveaway.audience === "registered" && (
            <li className="flex gap-2">
              <Info size={15} className="mt-0.5 shrink-0 text-krov-dust" aria-hidden />
              Exclusivo para clientes con cuenta KROV.
            </li>
          )}
          {giveaway.audience === "ranks" && (
            <li className="flex gap-2">
              <Info size={15} className="mt-0.5 shrink-0 text-krov-dust" aria-hidden />
              Exclusivo para clientes KROV con rango {giveaway.eligibleRanks.map((r) => r.name).join(", ")} al momento del
              cálculo de participantes.
            </li>
          )}
          {hasKrov && giveaway.requireVerifiedEmail && (
            <li className="flex gap-2">
              <Info size={15} className="mt-0.5 shrink-0 text-krov-dust" aria-hidden />
              Tu cuenta KROV debe tener el correo confirmado y haberse creado antes del cierre.
            </li>
          )}
          {hasSocial && (
            <li className="flex gap-2">
              <Info size={15} className="mt-0.5 shrink-0 text-krov-dust" aria-hidden />
              Cada plataforma cuenta por separado: tu cuenta KROV, tu Instagram y tu TikTok son participaciones
              independientes. No se vinculan entre sí.
            </li>
          )}
        </ul>
        {hasKrov && (
          <p className="mt-4 text-sm text-krov-dust">
            ¿Aún no tienes cuenta?{" "}
            <Link href="/register" className="krov-underline text-krov-rose">
              Regístrate en KROV
            </Link>
            .
          </p>
        )}
      </section>

      {rule && rule.tiers.length > 0 && (
        <section aria-labelledby="por-compras">
          <h2 id="por-compras" className="text-2xl text-krov-bone md:text-3xl" style={{ fontFamily: serif }}>
            Participaciones extra por tus compras
          </h2>
          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-krov-ash">
            Solo para cuentas KROV. Se calcula con {METRIC_LABEL[rule.metric].toLowerCase()} de {periodText(giveaway)}.
            Cuentan los pedidos {rule.eligibleStatuses.map((s) => (s === "received" ? "recibidos" : "enviados")).join(" y ")}
            {rule.countWholesaleOrders ? "" : " (sin pedidos mayoristas)"}; nunca los pendientes, cancelados, rechazados o
            reembolsados. Recibes un solo nivel, el que corresponda a tu total.
          </p>
          <table className="mt-5 w-full max-w-md text-left text-sm">
            <thead className="text-[10px] uppercase tracking-[0.18em] text-krov-dust">
              <tr>
                <th className="py-2 font-normal">{METRIC_LABEL[rule.metric]}</th>
                <th className="py-2 text-right font-normal">Participaciones extra</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-krov-smoke">
              {tierRanges(rule.tiers).map((range) => (
                <tr key={range.from}>
                  <td className="py-2.5 text-krov-bone">{describeTierRange(rule.metric, range)}</td>
                  <td className="py-2.5 text-right tabular-nums text-krov-rose">
                    +{rule.maxEntries === null ? range.entries : Math.min(range.entries, rule.maxEntries)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rule.maxEntries !== null && (
            <p className="mt-2 text-xs text-krov-dust">Máximo {plural(rule.maxEntries, "participación", "participaciones")} por compras.</p>
          )}
        </section>
      )}

      {giveaway.steps.length > 0 && (
        <section aria-labelledby="pasos">
          <h2 id="pasos" className="text-2xl text-krov-bone md:text-3xl" style={{ fontFamily: serif }}>
            Pasos
          </h2>
          <ol className="mt-5 space-y-4">
            {giveaway.steps.map((step, i) => {
              const value = stepValue(step, giveaway);
              return (
                <li key={i} className="flex gap-4 border border-krov-smoke bg-krov-coal p-4">
                  {step.imageUrl ? (
                    <div className="relative h-16 w-16 shrink-0 overflow-hidden bg-krov-ink sm:h-20 sm:w-20">
                      <Image src={step.imageUrl} alt="" fill sizes="80px" className="object-cover" />
                    </div>
                  ) : (
                    <span
                      aria-hidden
                      className="flex h-10 w-10 shrink-0 items-center justify-center border border-krov-blood/50 text-krov-rose"
                      style={{ fontFamily: serif }}
                    >
                      {i + 1}
                    </span>
                  )}
                  <div className="min-w-0">
                    <p className="flex flex-wrap items-center gap-2 text-krov-bone">
                      <span className="sr-only">Paso {i + 1}: </span>
                      {step.title}
                      <span
                        className={`border px-2 py-0.5 text-[10px] uppercase tracking-[0.16em] ${
                          step.isRequired ? "border-krov-blood/60 text-krov-rose" : "border-krov-smoke text-krov-dust"
                        }`}
                      >
                        {step.isRequired ? "Obligatorio" : "Opcional"}
                      </span>
                      {value && <span className="text-sm text-krov-rose">{value}</span>}
                    </p>
                    {step.description && <p className="mt-1 text-sm text-krov-ash">{step.description}</p>}
                    <p className="mt-1.5 flex items-center gap-1.5 text-xs text-krov-dust">
                      <CheckCircle2 size={13} aria-hidden /> {VALIDATION_PUBLIC[step.validationMethod]}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      )}
    </div>
  );
}
