"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Ban, Eye, RotateCcw } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { getParticipantDetailAction, setParticipantExclusionAction } from "@/app/admin/giveaways/actions";
import { ineligibleReasonLabel, SOURCE_LABEL } from "@/lib/giveaways/labels";
import { formatColones, formatCount } from "@/lib/giveaways/format";
import type { ParticipantDetail, ParticipantRow } from "@/lib/giveaways/types";
import { Feedback, dangerBtn, fmtDateTime, fmtInt, inputCls, labelCls, secondaryBtn } from "./ui";

const LEDGER_REASON: Record<string, string> = {
  source_base: "Participación base de la fuente",
  purchase_bonus: "Participaciones extra por compras",
};
const VALIDATION: Record<string, string> = {
  verified_account: "Cuenta KROV verificada",
  verified_import: "Importación confirmada",
  verified_orders: "Pedidos verificados",
};

function identityLabel(row: Pick<ParticipantRow, "source" | "email" | "username" | "full_name">): string {
  if (row.source === "krov") return row.email ?? row.full_name ?? "Cuenta KROV";
  return row.username ? `@${row.username}` : "—";
}

function statusText(row: ParticipantRow): { text: string; tone: string } {
  if (row.excluded_at) return { text: "Excluido", tone: "text-krov-rose" };
  if (!row.is_active) return { text: ineligibleReasonLabel(row.ineligible_reason) || "Inactivo", tone: "text-krov-dust" };
  if (!row.is_eligible) return { text: ineligibleReasonLabel(row.ineligible_reason) || "No elegible", tone: "text-krov-ash" };
  return { text: "Elegible", tone: "text-emerald-300" };
}

function describeDetails(details: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof details.orders === "number") parts.push(`${details.orders} pedido(s)`);
  if (typeof details.amount_crc === "number") parts.push(formatColones(details.amount_crc));
  if (typeof details.xp === "number") parts.push(`${formatCount(details.xp)} XP`);
  if (typeof details.tier_min === "number") parts.push(`nivel desde ${formatCount(details.tier_min)}`);
  if (details.capped === true) parts.push("con tope aplicado");
  if (typeof details.rank_level === "number") parts.push(`rango nivel ${details.rank_level}`);
  return parts.join(" · ");
}

export default function ParticipantsTable({
  giveawayId,
  rows,
  locked,
}: {
  giveawayId: string;
  rows: ParticipantRow[];
  /** Drawn or cancelled: exclusions can no longer change. */
  locked: boolean;
}) {
  const router = useRouter();
  const [detail, setDetail] = useState<ParticipantDetail | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [exclusion, setExclusion] = useState<{ row: ParticipantRow; exclude: boolean } | null>(null);
  const [reason, setReason] = useState("");
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  const openDetail = (row: ParticipantRow) => {
    setDetailError(null);
    setLoadingId(row.id);
    startTransition(async () => {
      const result = await getParticipantDetailAction(row.id);
      setLoadingId(null);
      if (result.ok && result.data) setDetail(result.data);
      else setDetailError(result.message);
    });
  };

  const submitExclusion = () => {
    if (!exclusion) return;
    startTransition(async () => {
      const result = await setParticipantExclusionAction({
        giveawayId,
        participantId: exclusion.row.id,
        excluded: exclusion.exclude,
        reason,
      });
      setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
      if (result.ok) {
        setExclusion(null);
        setReason("");
        router.refresh();
      }
    });
  };

  if (rows.length === 0) {
    return (
      <p className="border border-krov-smoke bg-krov-coal p-8 text-center text-sm text-krov-ash">
        No hay participantes con estos filtros. Si acabas de configurar el sorteo, pulsa «Recalcular participantes».
      </p>
    );
  }

  return (
    <div className="space-y-3">
      {feedback && <Feedback kind={feedback.kind} message={feedback.message} />}
      {detailError && <Feedback kind="error" message={detailError} />}
      <div className="overflow-x-auto border border-krov-smoke">
        <table className="w-full min-w-[760px] text-left text-sm">
          <thead className="bg-krov-coal text-[10px] uppercase tracking-[0.16em] text-krov-dust">
            <tr>
              <th className="px-4 py-3 font-normal">Participante</th>
              <th className="px-4 py-3 font-normal">Fuente</th>
              <th className="px-4 py-3 text-right font-normal">Base</th>
              <th className="px-4 py-3 text-right font-normal">Compras</th>
              <th className="px-4 py-3 text-right font-normal">Total</th>
              <th className="px-4 py-3 font-normal">Estado</th>
              <th className="px-4 py-3 font-normal">
                <span className="sr-only">Acciones</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-krov-smoke">
            {rows.map((row) => {
              const status = statusText(row);
              return (
                <tr key={row.id} className={row.is_active ? "" : "opacity-60"}>
                  <td className="px-4 py-3">
                    <span className="block max-w-[260px] truncate text-krov-bone" title={identityLabel(row)}>
                      {identityLabel(row)}
                    </span>
                    {row.source === "krov" && row.full_name && row.email && (
                      <span className="block truncate text-xs text-krov-dust">{row.full_name}</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-krov-ash">{SOURCE_LABEL[row.source]}</td>
                  <td className="px-4 py-3 text-right tabular-nums text-krov-ash">{fmtInt(row.base_entries)}</td>
                  <td className="px-4 py-3 text-right tabular-nums text-krov-ash">{fmtInt(row.bonus_entries)}</td>
                  <td className="px-4 py-3 text-right tabular-nums text-krov-bone">{fmtInt(row.total_entries)}</td>
                  <td className={`px-4 py-3 text-xs ${status.tone}`}>{status.text}</td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => openDetail(row)}
                        disabled={isPending}
                        aria-label={`Ver desglose de ${identityLabel(row)}`}
                        className="flex h-9 w-9 items-center justify-center border border-krov-smoke text-krov-ash hover:text-krov-bone"
                      >
                        <Eye size={15} aria-hidden className={loadingId === row.id ? "animate-pulse" : ""} />
                      </button>
                      {!locked && (
                        <button
                          type="button"
                          onClick={() => {
                            setReason("");
                            setExclusion({ row, exclude: !row.excluded_at });
                          }}
                          aria-label={row.excluded_at ? `Reincorporar a ${identityLabel(row)}` : `Excluir a ${identityLabel(row)}`}
                          className="flex h-9 w-9 items-center justify-center border border-krov-smoke text-krov-ash hover:text-krov-rose"
                        >
                          {row.excluded_at ? <RotateCcw size={15} aria-hidden /> : <Ban size={15} aria-hidden />}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <Modal
        open={detail !== null}
        onClose={() => setDetail(null)}
        title="Desglose de participaciones"
        subtitle={detail ? `${SOURCE_LABEL[detail.participant.source]} · ${detail.participant.identity_key}` : undefined}
        maxWidthClassName="max-w-xl"
      >
        {detail && (
          <div className="space-y-5 text-sm">
            <dl className="grid grid-cols-2 gap-3">
              <div>
                <dt className={labelCls}>Identidad</dt>
                <dd className="break-all text-krov-bone">
                  {detail.participant.source === "krov"
                    ? detail.email ?? detail.full_name ?? "Cuenta KROV"
                    : `@${detail.participant.username ?? detail.participant.normalized_username}`}
                </dd>
                {detail.participant.profile_url && (
                  <a href={detail.participant.profile_url} target="_blank" rel="noreferrer noopener" className="text-xs text-krov-rose underline">
                    Ver perfil
                  </a>
                )}
              </div>
              <div>
                <dt className={labelCls}>Total actual</dt>
                <dd className="text-2xl tabular-nums text-krov-bone">{fmtInt(detail.participant.total_entries)}</dd>
              </div>
              <div>
                <dt className={labelCls}>Estado</dt>
                <dd className="text-krov-ash">
                  {detail.participant.excluded_at
                    ? `Excluido: ${detail.participant.exclusion_reason}`
                    : detail.participant.is_eligible
                      ? "Elegible"
                      : ineligibleReasonLabel(detail.participant.ineligible_reason)}
                </dd>
              </div>
              <div>
                <dt className={labelCls}>Primera vez visto</dt>
                <dd className="text-krov-ash">{fmtDateTime(detail.participant.first_seen_at)}</dd>
              </div>
            </dl>

            <div>
              <h3 className={labelCls}>Por qué tiene estas participaciones</h3>
              {detail.ledger.length === 0 ? (
                <p className="text-krov-dust">Ninguna en el cálculo actual.</p>
              ) : (
                <ul className="divide-y divide-krov-smoke border border-krov-smoke">
                  {detail.ledger.map((entry) => (
                    <li key={entry.reason} className="flex items-start justify-between gap-4 px-3 py-2">
                      <div>
                        <p className="text-krov-bone">{LEDGER_REASON[entry.reason] ?? entry.reason}</p>
                        <p className="text-xs text-krov-dust">
                          {VALIDATION[entry.validation_status] ?? entry.validation_status}
                          {describeDetails(entry.details) && ` · ${describeDetails(entry.details)}`}
                          {` · configuración v${entry.config_version}`}
                        </p>
                      </div>
                      <span className="shrink-0 tabular-nums text-krov-bone">+{entry.entries}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {detail.history.length > 0 && (
              <div>
                <h3 className={labelCls}>Historial de cálculos</h3>
                <ul className="space-y-1 text-xs text-krov-ash">
                  {detail.history.map((h) => (
                    <li key={h.calculation_id}>
                      {fmtDateTime(h.calculated_at)} · v{h.config_version} · {fmtInt(h.entries)} participaciones
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {detail.audit.length > 0 && (
              <div>
                <h3 className={labelCls}>Exclusiones</h3>
                <ul className="space-y-1 text-xs text-krov-ash">
                  {detail.audit.map((a, i) => (
                    <li key={`${a.created_at}-${i}`}>
                      {fmtDateTime(a.created_at)} · {a.action === "participant.exclude" ? "Excluido" : "Reincorporado"} por{" "}
                      {a.actor_name ?? "un administrador"}: {String(a.details.reason ?? "")}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={exclusion !== null}
        onClose={() => !isPending && setExclusion(null)}
        title={exclusion?.exclude ? "Excluir participante" : "Reincorporar participante"}
        subtitle={
          exclusion?.exclude
            ? "No podrá ganar este sorteo. Sus participaciones calculadas se conservan para la auditoría."
            : "Volverá a poder ganar si sigue siendo elegible."
        }
        closeOnBackdrop={!isPending}
      >
        {exclusion && (
          <div className="space-y-4">
            <p className="text-sm text-krov-bone">{identityLabel(exclusion.row)}</p>
            <div>
              <label htmlFor="exclusion-reason" className={labelCls}>
                Motivo (obligatorio, queda registrado con tu usuario)
              </label>
              <textarea
                id="exclusion-reason"
                rows={3}
                maxLength={500}
                className={inputCls}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className={secondaryBtn} onClick={() => setExclusion(null)} disabled={isPending}>
                Volver
              </button>
              <button
                type="button"
                className={dangerBtn}
                onClick={submitExclusion}
                disabled={isPending || reason.trim().length < 5}
              >
                {exclusion.exclude ? "Excluir" : "Reincorporar"}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
