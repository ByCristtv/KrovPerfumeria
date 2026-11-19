"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import {
  CheckCircle2,
  CircleAlert,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  Mail,
  Phone,
  RotateCcw,
  Shuffle,
  Trophy,
  UserCheck,
  UserX,
} from "lucide-react";
import Modal from "@/components/ui/Modal";
import {
  confirmWinnerAction,
  executeDrawAction,
  rejectCandidateAction,
  setResultPublishedAction,
} from "@/app/admin/giveaways/actions";
import { SOURCE_LABEL } from "@/lib/giveaways/labels";
import { verifyStoredDraw } from "@/lib/giveaways/weightedDraw";
import { formatDecimal } from "@/lib/giveaways/format";
import type { DrawAttempt, DrawDetail, DrawOutcome, DrawSummary } from "@/lib/giveaways/types";
import { Feedback, Panel, Stat, dangerBtn, fmtDateTime, fmtInt, inputCls, labelCls, primaryBtn, secondaryBtn } from "./ui";

type FeedbackState = { kind: "success" | "error"; message: string } | null;

const FIRST_CHECKS: { key: keyof DrawSummary["checks"]; label: string }[] = [
  { key: "published", label: "El sorteo está publicado (no borrador ni cancelado)" },
  { key: "ended", label: "La fecha de cierre ya pasó" },
  { key: "has_calculation", label: "Hay un cálculo de participantes" },
  { key: "config_current", label: "El cálculo usa la configuración vigente" },
  { key: "imports_current", label: "El cálculo usa los snapshots de importación vigentes" },
  { key: "no_pending_imports", label: "No hay importaciones sin confirmar o cancelar" },
  { key: "has_participants", label: "Hay participantes elegibles con participaciones" },
];

// After attempt 1 the list is frozen: only these can still fail.
const REDRAW_CHECKS: { key: keyof DrawSummary["checks"]; label: string }[] = [
  { key: "published", label: "El sorteo sigue publicado (no cancelado)" },
  { key: "no_pending_candidate", label: "No hay un candidato pendiente de confirmar" },
  { key: "has_participants", label: "Quedan participantes sin descartar" },
];

const OUTCOME_LABEL: Record<DrawOutcome, string> = {
  pending: "Pendiente",
  rejected: "Descartado",
  confirmed: "Ganador",
};

const OUTCOME_TONE: Record<DrawOutcome, string> = {
  pending: "border-amber-400/50 text-amber-200",
  rejected: "border-krov-edge text-krov-dust",
  confirmed: "border-emerald-500/50 text-emerald-200",
};

function OutcomeBadge({ outcome }: { outcome: DrawOutcome }) {
  return (
    <span className={`inline-flex border px-2 py-0.5 text-[10px] uppercase tracking-[0.16em] ${OUTCOME_TONE[outcome]}`}>
      {OUTCOME_LABEL[outcome]}
    </span>
  );
}

function probabilityOf(entries: number, total: number): string {
  return formatDecimal(total > 0 ? (entries / total) * 100 : 0);
}

/** How to reach the person drawn (admin-only data captured at draw time). */
function ContactDetails({ draw }: { draw: DrawDetail }) {
  const c = draw.winner_contact;
  const items: { key: string; node: ReactNode }[] = [];
  if (c.full_name) items.push({ key: "name", node: <span className="text-krov-bone">{c.full_name}</span> });
  if (c.email) {
    items.push({
      key: "email",
      node: (
        <a href={`mailto:${c.email}`} className="inline-flex items-center gap-1.5 break-all text-krov-rose underline">
          <Mail size={14} aria-hidden /> {c.email}
        </a>
      ),
    });
  }
  if (c.phone) {
    items.push({
      key: "phone",
      node: (
        <a href={`tel:${c.phone.replace(/[^\d+]/g, "")}`} className="inline-flex items-center gap-1.5 text-krov-rose underline">
          <Phone size={14} aria-hidden /> {c.phone}
        </a>
      ),
    });
  }
  if (c.profile_url) {
    items.push({
      key: "profile",
      node: (
        <a
          href={c.profile_url}
          target="_blank"
          rel="noreferrer noopener"
          className="inline-flex items-center gap-1.5 break-all text-krov-rose underline"
        >
          <ExternalLink size={14} aria-hidden /> {c.username ? `@${c.username}` : "Perfil"} en {SOURCE_LABEL[draw.winner_source]}
        </a>
      ),
    });
  } else if (c.username) {
    items.push({ key: "username", node: <span className="text-krov-bone">@{c.username}</span> });
  }

  return (
    <div className="mt-3 border-t border-krov-smoke pt-3">
      <p className="text-[10px] uppercase tracking-[0.2em] text-krov-dust">Contacto · solo administradores</p>
      {items.length === 0 ? (
        <p className="mt-1 text-sm text-krov-ash">Sin datos de contacto guardados para esta identidad.</p>
      ) : (
        <ul className="mt-1.5 space-y-1 text-sm">
          {items.map((item) => (
            <li key={item.key}>{item.node}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PersonCard({ draw, heading, tone }: { draw: DrawDetail; heading: string; tone: "pending" | "winner" }) {
  const border = tone === "winner" ? "border-krov-blood/50 bg-krov-blood/[0.05]" : "border-amber-400/40 bg-amber-400/[0.04]";
  const Icon = tone === "winner" ? Trophy : Shuffle;
  return (
    <div className={`flex items-start gap-4 border p-5 ${border}`}>
      <Icon className={`mt-1 shrink-0 ${tone === "winner" ? "text-krov-rose" : "text-amber-200"}`} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-xs uppercase tracking-[0.2em] text-krov-dust">
          {heading} · {SOURCE_LABEL[draw.winner_source]} · intento {draw.draw_number}
        </p>
        <p className="mt-1 break-all text-2xl text-krov-bone">{draw.winner_public_label}</p>
        <p className="mt-1 text-sm text-krov-ash">
          {draw.winner_identity_key} · {fmtInt(draw.winner_entries)} participaciones (
          {probabilityOf(draw.winner_entries, draw.total_entries)} % de probabilidad en este intento)
        </p>
        <ContactDetails draw={draw} />
      </div>
    </div>
  );
}

/** Independent check of the stored attempt (no trust in the server's own claim). */
function Verification({ draw }: { draw: DrawDetail }) {
  const verification = verifyStoredDraw({
    totalEntries: draw.total_entries,
    winningTicket: draw.winning_ticket,
    winnerEntries: draw.winner_entries,
    winnerTicketFrom: draw.winner_ticket_from,
    winnerTicketTo: draw.winner_ticket_to,
    snapshotHash: draw.snapshot_hash,
    snapshotHashCheck: draw.snapshot_hash_check,
  });
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Stat label="Participaciones en juego" value={fmtInt(draw.total_entries)} />
        <Stat label="Participantes en juego" value={fmtInt(draw.participant_count)} />
        <Stat
          label="Boleto sorteado"
          value={fmtInt(draw.winning_ticket)}
          hint={`Rango de la persona: ${fmtInt(draw.winner_ticket_from)}–${fmtInt(draw.winner_ticket_to - 1)}`}
        />
        <Stat label="Muestras rechazadas" value={fmtInt(draw.rejected_samples)} hint="Muestreo por rechazo (sin sesgo)" />
      </div>
      <div className={`border p-4 text-sm ${verification.ok ? "border-emerald-500/40 text-emerald-200" : "border-red-500/40 text-red-200"}`}>
        <p className="flex items-center gap-2">
          {verification.ok ? <CheckCircle2 size={16} aria-hidden /> : <CircleAlert size={16} aria-hidden />}
          {verification.ok ? "Verificación independiente correcta." : "La verificación encontró problemas:"}
        </p>
        {!verification.ok && (
          <ul className="mt-2 list-disc pl-6">
            {verification.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        )}
        <p className="mt-2 break-all text-xs text-krov-dust">
          Huella del snapshot (SHA-256): {draw.snapshot_hash} · Fuente aleatoria: {draw.random_source} · Muestra:{" "}
          {draw.random_sample_hex}
        </p>
      </div>
    </div>
  );
}

function AttemptHistory({ attempts }: { attempts: DrawAttempt[] }) {
  if (attempts.length === 0) return null;
  return (
    <Panel
      title="Intentos"
      description="Cada vez que se sortea queda registrado. Un candidato descartado nunca vuelve a entrar en los siguientes intentos."
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left text-sm">
          <thead className="text-[10px] uppercase tracking-[0.16em] text-krov-dust">
            <tr>
              <th className="py-2 pr-3 font-normal">#</th>
              <th className="py-2 pr-3 font-normal">Candidato</th>
              <th className="py-2 pr-3 text-right font-normal">Participaciones</th>
              <th className="py-2 pr-3 font-normal">Resultado</th>
              <th className="py-2 font-normal">Decisión</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-krov-smoke text-krov-ash">
            {attempts.map((a) => (
              <tr key={a.id} className="align-top">
                <td className="py-2.5 pr-3 tabular-nums text-krov-bone">{a.draw_number}</td>
                <td className="py-2.5 pr-3">
                  <span className="break-all text-krov-bone">{a.winner_public_label}</span>
                  <span className="block text-xs text-krov-dust">
                    {SOURCE_LABEL[a.winner_source]} · sorteado {fmtDateTime(a.executed_at)}
                  </span>
                </td>
                <td className="py-2.5 pr-3 text-right tabular-nums">
                  {fmtInt(a.winner_entries)} / {fmtInt(a.total_entries)}
                </td>
                <td className="py-2.5 pr-3">
                  <OutcomeBadge outcome={a.outcome} />
                </td>
                <td className="py-2.5 text-xs">
                  {a.decided_at ? (
                    <>
                      <span className="text-krov-ash">
                        {fmtDateTime(a.decided_at)} · {a.decided_by_name ?? "Administrador"}
                      </span>
                      {a.decision_note && <span className="mt-0.5 block text-krov-bone">«{a.decision_note}»</span>}
                    </>
                  ) : (
                    <span className="text-krov-dust">Esperando respuesta</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/** Attempt 1, or a new attempt after rejections. One request id per mounted form. */
function DrawForm({ giveawayId, summary }: { giveawayId: string; summary: DrawSummary }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [acknowledged, setAcknowledged] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  // A double click or a retried request returns the SAME attempt. The form is
  // keyed by the attempt count, so the next attempt gets a fresh id.
  const [requestId] = useState(() => crypto.randomUUID());

  const redraw = summary.mode === "redraw";
  const checks = redraw ? REDRAW_CHECKS : FIRST_CHECKS;
  const ready = checks.every(({ key }) => summary.checks[key]) && summary.checks.ended;

  return (
    <div className="space-y-6">
      <Panel
        title={redraw ? "Volver a sortear" : "Requisitos"}
        description={
          redraw
            ? `Se sortea con la misma lista congelada en el intento 1, sin ${
                summary.rejected_count === 1 ? "el candidato descartado" : `los ${fmtInt(summary.rejected_count)} candidatos descartados`
              }. Nadie se agrega, se recalcula ni cambia de participaciones entre intentos.`
            : "El candidato se elige en la base de datos con aleatoriedad criptográfica, ponderado por participaciones, en la misma transacción que congela la lista. Nada se decide en el navegador."
        }
      >
        <ul className="space-y-2 text-sm">
          {checks.map(({ key, label }) => (
            <li key={key} className={`flex items-center gap-2 ${summary.checks[key] ? "text-krov-bone" : "text-krov-rose"}`}>
              {summary.checks[key] ? <CheckCircle2 size={15} aria-hidden /> : <CircleAlert size={15} aria-hidden />}
              {label}
            </li>
          ))}
        </ul>
        {!redraw && summary.calculation && (
          <p className="mt-4 text-xs text-krov-dust">
            Último cálculo: {fmtDateTime(summary.calculation.calculated_at)} · confirmado sin cambios por última vez el{" "}
            {fmtDateTime(summary.calculation.last_confirmed_at)}. Recalcula justo antes de sortear: si algo cambió (un
            reembolso, una cuenta suspendida), el sorteo se negará a usar un cálculo desactualizado. Después del primer
            sorteo la lista queda congelada.
          </p>
        )}
      </Panel>

      <Panel title={redraw ? "Lista para el nuevo intento" : "Resumen que vas a confirmar"}>
        <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
          <Stat label={redraw ? "Participantes restantes" : "Participantes elegibles"} value={fmtInt(summary.eligible_participants)} />
          <Stat label="Participaciones" value={fmtInt(summary.eligible_entries)} />
          <Stat label="Cierre" value={<span className="text-base">{fmtDateTime(summary.giveaway.ends_at)}</span>} />
        </div>
        {summary.top.length > 0 && (
          <div className="mt-5 overflow-x-auto">
            <table className="w-full min-w-[420px] text-left text-sm">
              <caption className="mb-2 text-left text-[10px] uppercase tracking-[0.16em] text-krov-dust">
                Mayores probabilidades
              </caption>
              <tbody className="divide-y divide-krov-smoke text-krov-ash">
                {summary.top.map((t, i) => (
                  <tr key={`${t.label}-${i}`}>
                    <td className="py-2 pr-3 text-krov-bone">{t.label}</td>
                    <td className="py-2 pr-3">{SOURCE_LABEL[t.source]}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(t.entries)}</td>
                    <td className="py-2 text-right tabular-nums">{formatDecimal(Number(t.probability_pct))} %</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div className="mt-6 space-y-4 border-t border-krov-smoke pt-5">
          <label className="flex items-start gap-3 text-sm text-krov-bone">
            <input
              type="checkbox"
              className="mt-1 accent-krov-blood"
              checked={acknowledged}
              disabled={!ready || isPending}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
            <span>
              Confirmo {fmtInt(summary.eligible_participants)} participantes y {fmtInt(summary.eligible_entries)}{" "}
              participaciones. Saldrá un <strong>candidato</strong>: lo contactaré y solo lo confirmaré como ganador si
              responde.
            </span>
          </label>
          <button
            type="button"
            className={primaryBtn}
            disabled={!ready || !acknowledged || isPending || !summary.calculation}
            onClick={() =>
              startTransition(async () => {
                setFeedback(null);
                const result = await executeDrawAction({
                  giveawayId,
                  calculationId: summary.calculation!.id,
                  expectedEntries: summary.eligible_entries,
                  expectedParticipants: summary.eligible_participants,
                  requestId,
                });
                setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
                router.refresh();
              })
            }
          >
            {redraw ? <RotateCcw size={14} aria-hidden /> : <Shuffle size={14} aria-hidden />}
            {isPending ? "Sorteando…" : redraw ? "Sortear nuevo candidato" : "Sortear candidato"}
          </button>
          {feedback && <Feedback kind={feedback.kind} message={feedback.message} />}
        </div>
      </Panel>
    </div>
  );
}

/** A candidate is drawn: contact them, then confirm (answered) or reject (no answer / not valid). */
function CandidateView({ giveawayId, draw, remaining }: { giveawayId: string; draw: DrawDetail; remaining: number }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [dialog, setDialog] = useState<"confirm" | "reject" | null>(null);
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  const othersLeft = Math.max(remaining - 1, 0);

  function close() {
    if (!isPending) setDialog(null);
  }

  function confirm() {
    startTransition(async () => {
      setFeedback(null);
      const result = await confirmWinnerAction({ giveawayId, drawId: draw.id, note: note.trim() || null });
      setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
      if (result.ok) {
        setDialog(null);
        router.refresh();
      }
    });
  }

  function reject() {
    startTransition(async () => {
      setFeedback(null);
      const result = await rejectCandidateAction({ giveawayId, drawId: draw.id, reason });
      setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
      if (result.ok) {
        setDialog(null);
        router.refresh();
      }
    });
  }

  return (
    <Panel
      title="Candidato pendiente de confirmación"
      description={`Sorteado el ${fmtDateTime(draw.executed_at)} por ${draw.executed_by_name ?? "un administrador"}. Todavía no es el ganador: nada se muestra en la página pública.`}
    >
      <div className="space-y-5">
        <PersonCard draw={draw} heading="Candidato" tone="pending" />

        <ol className="space-y-1.5 border border-krov-smoke bg-krov-void p-4 text-sm text-krov-ash">
          <li>
            <span className="text-krov-bone">1.</span>{" "}
            {draw.winner_source === "krov"
              ? "Escríbele al correo o al teléfono de su cuenta KROV."
              : `Escríbele por mensaje directo en ${SOURCE_LABEL[draw.winner_source]}.`}
          </li>
          <li>
            <span className="text-krov-bone">2.</span> Si responde y la cuenta es real, <strong className="text-krov-bone">confírmalo como ganador</strong>: el
            sorteo queda finalizado.
          </li>
          <li>
            <span className="text-krov-bone">3.</span> Si no responde o es un bot, <strong className="text-krov-bone">descártalo</strong> con un motivo y
            vuelve a sortear. No podrá volver a salir.
          </li>
        </ol>

        <div className="flex flex-wrap gap-2">
          <button type="button" className={primaryBtn} disabled={isPending} onClick={() => setDialog("confirm")}>
            <UserCheck size={14} aria-hidden /> Confirmar ganador
          </button>
          <button type="button" className={dangerBtn} disabled={isPending} onClick={() => setDialog("reject")}>
            <UserX size={14} aria-hidden /> Descartar y volver a sortear
          </button>
          <a className={secondaryBtn} href={`/api/admin/giveaways/${giveawayId}/participants/export?scope=draw`}>
            <Download size={14} aria-hidden /> Snapshot de este intento (CSV)
          </a>
        </div>
        {feedback && <Feedback kind={feedback.kind} message={feedback.message} />}

        <details className="group">
          <summary className="cursor-pointer text-xs uppercase tracking-[0.16em] text-krov-dust hover:text-krov-bone">
            Prueba de imparcialidad de este intento
          </summary>
          <div className="mt-3">
            <Verification draw={draw} />
          </div>
        </details>
      </div>

      <Modal
        open={dialog === "confirm"}
        onClose={close}
        title="Confirmar ganador"
        subtitle={`${draw.winner_public_label} será el ganador definitivo. No se puede deshacer ni volver a sortear.`}
        closeOnBackdrop={!isPending}
      >
        <div className="space-y-4">
          <div>
            <label htmlFor="gw-confirm-note" className={labelCls}>
              ¿Cómo lo verificaste? (opcional, queda en el historial)
            </label>
            <textarea
              id="gw-confirm-note"
              rows={3}
              className={inputCls}
              value={note}
              maxLength={500}
              placeholder="Ej.: respondió por DM de Instagram el 20/11"
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className={secondaryBtn} onClick={close} disabled={isPending}>
              Volver
            </button>
            <button type="button" className={primaryBtn} disabled={isPending} onClick={confirm}>
              <UserCheck size={14} aria-hidden /> {isPending ? "Confirmando…" : "Confirmar ganador"}
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={dialog === "reject"}
        onClose={close}
        title="Descartar candidato"
        subtitle={
          othersLeft > 0
            ? `${draw.winner_public_label} sale del sorteo para siempre. ${
                othersLeft === 1 ? "Quedará 1 participante" : `Quedarán ${fmtInt(othersLeft)} participantes`
              } para el siguiente intento.`
            : `${draw.winner_public_label} sale del sorteo para siempre. Era el último participante: no quedará nadie por sortear.`
        }
        closeOnBackdrop={!isPending}
      >
        <div className="space-y-4">
          <div>
            <label htmlFor="gw-reject-reason" className={labelCls}>
              Motivo (obligatorio, queda en el historial)
            </label>
            <textarea
              id="gw-reject-reason"
              rows={3}
              className={inputCls}
              value={reason}
              maxLength={500}
              placeholder="Ej.: no respondió en 48 horas por correo ni DM"
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className={secondaryBtn} onClick={close} disabled={isPending}>
              Volver
            </button>
            <button type="button" className={dangerBtn} disabled={isPending || reason.trim().length < 5} onClick={reject}>
              <UserX size={14} aria-hidden /> {isPending ? "Descartando…" : "Descartar candidato"}
            </button>
          </div>
        </div>
      </Modal>
    </Panel>
  );
}

function ResultView({ giveawayId, draw }: { giveawayId: string; draw: DrawDetail }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  const published = draw.result_published_at !== null;

  return (
    <Panel
      title="Ganador confirmado"
      description={`Confirmado el ${fmtDateTime(draw.decided_at)} por ${draw.decided_by_name ?? "un administrador"}${
        draw.decision_note ? ` · «${draw.decision_note}»` : ""
      }. El sorteo quedó finalizado y el resultado es inmutable.`}
    >
      <div className="space-y-5">
        <PersonCard draw={draw} heading="Ganador" tone="winner" />
        <Verification draw={draw} />

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={published ? secondaryBtn : primaryBtn}
            disabled={isPending}
            onClick={() =>
              startTransition(async () => {
                const result = await setResultPublishedAction({ giveawayId, published: !published });
                setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
                if (result.ok) router.refresh();
              })
            }
          >
            {published ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
            {published ? "Ocultar resultado" : "Publicar resultado"}
          </button>
          <a className={secondaryBtn} href={`/api/admin/giveaways/${giveawayId}/participants/export?scope=draw`}>
            <Download size={14} aria-hidden /> Descargar snapshot (CSV)
          </a>
        </div>
        <p className="text-xs text-krov-dust">
          Público: solo se muestra «{draw.winner_public_label}» y la plataforma; nunca correos, datos de contacto ni los
          candidatos descartados.
        </p>
        {feedback && <Feedback kind={feedback.kind} message={feedback.message} />}
      </div>
    </Panel>
  );
}

export default function DrawPanel({
  giveawayId,
  summary,
  draw,
}: {
  giveawayId: string;
  summary: DrawSummary;
  /** The current attempt (pending, else confirmed, else the latest rejected one). */
  draw: DrawDetail | null;
}) {
  const current = draw && (draw.outcome === "pending" || draw.outcome === "confirmed") ? draw : null;

  return (
    <div className="space-y-6">
      {summary.mode === "confirmed" && current ? (
        <ResultView giveawayId={giveawayId} draw={current} />
      ) : summary.mode === "pending" && current ? (
        <CandidateView giveawayId={giveawayId} draw={current} remaining={summary.eligible_participants} />
      ) : (
        <DrawForm key={`attempt-${summary.attempts.length}`} giveawayId={giveawayId} summary={summary} />
      )}
      <AttemptHistory attempts={summary.attempts} />
    </div>
  );
}
