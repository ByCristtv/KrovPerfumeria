import type { Metadata } from "next";
import { notFound } from "next/navigation";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";
import GiveawayAdminNav from "@/components/admin/giveaways/GiveawayAdminNav";
import GiveawayForm from "@/components/admin/giveaways/GiveawayForm";
import GiveawayStatusPanel from "@/components/admin/giveaways/GiveawayStatusPanel";
import { Feedback, Panel, fmtDateTime } from "@/components/admin/giveaways/ui";
import { getAdminGiveawayForEdit, getDrawState, getGiveawayAudit } from "@/features/giveaways/adminData";
import { getRankLadderSafe } from "@/features/loyalty/rankLadder";
import { publicationState } from "@/lib/giveaways/status";

export const metadata: Metadata = { title: "Sorteo — Admin" };
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AUDIT_LABEL: Record<string, string> = {
  "giveaway.create": "Creado",
  "giveaway.update": "Configuración editada",
  "giveaway.publish": "Publicado / programado",
  "giveaway.unpublish": "Vuelto a borrador",
  "giveaway.cancel": "Cancelado",
  "import.apply": "Importación confirmada",
  "import.cancel": "Importación cancelada",
  "import.failed": "Importación fallida",
  "participants.recalculate": "Participantes recalculados",
  "participant.exclude": "Participante excluido",
  "participant.reinstate": "Participante reincorporado",
  "draw.execute": "Candidato sorteado",
  "draw.reject": "Candidato descartado",
  "draw.confirm": "Ganador confirmado",
  "draw.publish": "Resultado publicado",
  "draw.unpublish": "Resultado ocultado",
};

function requestTime(): number {
  return Date.now();
}

export default async function AdminGiveawayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();

  const [result, audit, ladder, drawState] = await Promise.all([
    getAdminGiveawayForEdit(id),
    getGiveawayAudit(id),
    getRankLadderSafe(),
    getDrawState(id),
  ]);
  if (result.ok && !result.data) notFound();

  if (!result.ok || !result.data) {
    return (
      <AdminContainer width="narrow">
        <AdminPageHeader eyebrow="Sorteos" title="Sorteo" backHref="/admin/giveaways" backLabel="Volver a sorteos" />
        <Feedback kind="error" message={result.ok ? "No encontrado." : result.message} />
      </AdminContainer>
    );
  }

  const { meta, form } = result.data;
  const ranks = (ladder ?? []).map((tier) => ({ level: tier.level, name: tier.rank }));

  return (
    <AdminContainer width="narrow">
      <AdminPageHeader
        eyebrow="Sorteos"
        title={meta.title}
        description={`Configuración v${meta.configVersion} · /sorteos/${meta.slug}`}
        backHref="/admin/giveaways"
        backLabel="Volver a sorteos"
      />
      <GiveawayAdminNav giveawayId={id} current="config" />

      <div className="space-y-6">
        <GiveawayStatusPanel
          giveawayId={id}
          slug={meta.slug}
          storedStatus={meta.storedStatus}
          status={meta.status}
          publishedAt={meta.publishedAt}
          publication={publicationState(meta.storedStatus, meta.publishedAt, meta.endsAt, requestTime())}
          cancelReason={meta.cancelReason}
          drawState={drawState}
        />

        <GiveawayForm
          giveawayId={id}
          initialValues={form}
          expectedUpdatedAt={meta.updatedAt}
          ranks={ranks}
          engineLocked={meta.storedStatus === "drawn" || drawState.started}
          readOnly={meta.storedStatus === "cancelled"}
        />

        <Panel title="Historial" description="Cada cambio queda registrado con su autor.">
          {!audit.ok ? (
            <Feedback kind="error" message={audit.message} />
          ) : audit.data.length === 0 ? (
            <p className="text-sm text-krov-dust">Sin cambios registrados.</p>
          ) : (
            <ul className="divide-y divide-krov-smoke text-sm">
              {audit.data.map((entry) => (
                <li key={entry.id} className="flex flex-col gap-0.5 py-2 sm:flex-row sm:justify-between">
                  <span className="text-krov-bone">{AUDIT_LABEL[entry.action] ?? entry.action}</span>
                  <span className="text-xs text-krov-dust">
                    {entry.actorName ?? "Administrador"} · {fmtDateTime(entry.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>
    </AdminContainer>
  );
}
