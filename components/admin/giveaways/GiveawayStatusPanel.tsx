"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { CalendarClock, Eye, EyeOff, Send, XCircle } from "lucide-react";
import Modal from "@/components/ui/Modal";
import GiveawayStatusBadge from "@/components/giveaways/GiveawayStatusBadge";
import { setGiveawayStatusAction } from "@/app/admin/giveaways/actions";
import type { PublicationState } from "@/lib/giveaways/status";
import type { GiveawayStatus, GiveawayStoredStatus } from "@/lib/giveaways/types";
import { NO_DRAW, type DrawState } from "@/lib/giveaways/drawState";
import { Feedback, Panel, dangerBtn, fmtDateTime, inputCls, labelCls, primaryBtn, secondaryBtn } from "./ui";

interface Props {
  giveawayId: string;
  slug: string;
  storedStatus: GiveawayStoredStatus;
  status: GiveawayStatus;
  publishedAt: string | null;
  /** Computed on the server at request time (lib/giveaways/status.ts). */
  publication: PublicationState;
  cancelReason: string | null;
  /** After the first drawn candidate: no unpublishing; no cancelling while a candidate is pending. */
  drawState?: DrawState;
}

/** Lifecycle controls. Every change goes through admin_set_giveaway_status. */
export default function GiveawayStatusPanel({
  giveawayId,
  slug,
  storedStatus,
  status,
  publishedAt,
  publication,
  cancelReason,
  drawState = NO_DRAW,
}: Props) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; message: string } | null>(null);
  const [publishAt, setPublishAt] = useState("");
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState("");

  const { visible, scheduledPublication, canPublish, ended } = publication;

  function run(action: "publish" | "unpublish" | "cancel", extra: { publishAt?: string; reason?: string } = {}) {
    setFeedback(null);
    startTransition(async () => {
      const result = await setGiveawayStatusAction({ giveawayId, action, ...extra });
      setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
      if (result.ok) {
        setCancelOpen(false);
        setReason("");
        router.refresh();
      }
    });
  }

  return (
    <Panel
      title="Estado y publicación"
      description={
        visible ? (
          <>
            Público en{" "}
            <a href={`/sorteos/${slug}`} target="_blank" rel="noreferrer" className="text-krov-rose underline">
              /sorteos/{slug}
            </a>
            .
          </>
        ) : scheduledPublication ? (
          `Publicación programada para el ${fmtDateTime(publishedAt)}.`
        ) : storedStatus === "draft" ? (
          "Borrador: nadie fuera del panel lo ve."
        ) : undefined
      }
      actions={<GiveawayStatusBadge status={status} />}
    >
      <div className="space-y-4">
        {storedStatus === "cancelled" && cancelReason && (
          <Feedback kind="info" message={`Cancelado: ${cancelReason}`} />
        )}
        {storedStatus === "published" && drawState.pendingCandidate && (
          <Feedback
            kind="info"
            message="Hay un candidato sorteado esperando confirmación. Contáctalo y confírmalo o descártalo en la pestaña Sorteo."
          />
        )}

        {canPublish && !ended && (
          <div className="grid gap-3 md:grid-cols-[1fr_auto_auto] md:items-end">
            <div>
              <label htmlFor="gw-publish-at" className={labelCls}>
                Programar publicación (opcional, hora de Costa Rica)
              </label>
              <input
                id="gw-publish-at"
                type="datetime-local"
                className={inputCls}
                value={publishAt}
                onChange={(e) => setPublishAt(e.target.value)}
                disabled={isPending}
              />
            </div>
            <button type="button" className={secondaryBtn} disabled={isPending || !publishAt} onClick={() => run("publish", { publishAt })}>
              <CalendarClock size={14} aria-hidden /> Programar
            </button>
            <button type="button" className={primaryBtn} disabled={isPending} onClick={() => run("publish")}>
              <Send size={14} aria-hidden /> Publicar ahora
            </button>
          </div>
        )}
        {canPublish && ended && (
          <Feedback kind="info" message="La fecha de cierre ya pasó: ajusta las fechas antes de publicar." />
        )}

        <div className="flex flex-wrap gap-2">
          {storedStatus === "published" && !drawState.started && (
            <button type="button" className={secondaryBtn} disabled={isPending} onClick={() => run("unpublish")}>
              {visible ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />} Volver a borrador
            </button>
          )}
          {(storedStatus === "draft" || storedStatus === "published") && !drawState.pendingCandidate && !drawState.confirmed && (
            <button type="button" className={dangerBtn} disabled={isPending} onClick={() => setCancelOpen(true)}>
              <XCircle size={14} aria-hidden /> Cancelar sorteo
            </button>
          )}
        </div>

        {feedback && <Feedback kind={feedback.kind} message={feedback.message} />}
      </div>

      <Modal
        open={cancelOpen}
        onClose={() => !isPending && setCancelOpen(false)}
        title="Cancelar sorteo"
        subtitle="Es definitivo: un sorteo cancelado no se puede volver a publicar ni sortear."
        closeOnBackdrop={!isPending}
      >
        <div className="space-y-4">
          <div>
            <label htmlFor="gw-cancel-reason" className={labelCls}>
              Motivo (se guarda en el historial)
            </label>
            <textarea
              id="gw-cancel-reason"
              rows={3}
              className={inputCls}
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className={secondaryBtn} onClick={() => setCancelOpen(false)} disabled={isPending}>
              Volver
            </button>
            <button
              type="button"
              className={dangerBtn}
              disabled={isPending || reason.trim().length < 5}
              onClick={() => run("cancel", { reason })}
            >
              Confirmar cancelación
            </button>
          </div>
        </div>
      </Modal>
    </Panel>
  );
}
