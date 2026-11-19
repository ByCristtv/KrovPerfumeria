import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Download } from "lucide-react";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";
import Pagination from "@/components/admin/ui/Pagination";
import GiveawayAdminNav from "@/components/admin/giveaways/GiveawayAdminNav";
import ImportPanel from "@/components/admin/giveaways/ImportPanel";
import ParticipantsFilters from "@/components/admin/giveaways/ParticipantsFilters";
import ParticipantsTable from "@/components/admin/giveaways/ParticipantsTable";
import RecalculateButton from "@/components/admin/giveaways/RecalculateButton";
import { Feedback, Panel, Stat, fmtDateTime, fmtInt, secondaryBtn } from "@/components/admin/giveaways/ui";
import {
  getDrawState,
  getParticipantsOverview,
  getParticipantsPage,
  type ParticipantFilters,
} from "@/features/giveaways/adminData";
import { IMPORT_STATUS_LABEL, SOURCE_LABEL } from "@/lib/giveaways/labels";
import { buildQuery, paginate, parsePage, parseParam, type RawSearchParams } from "@/lib/pagination";
import type { GiveawaySource, SocialPlatform } from "@/lib/giveaways/types";

export const metadata: Metadata = { title: "Participantes del sorteo — Admin" };
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES: GiveawaySource[] = ["krov", "instagram", "tiktok"];
const ELIGIBILITY = ["all", "eligible", "ineligible", "excluded", "inactive"] as const;

function parseFilters(sp: RawSearchParams): ParticipantFilters {
  const source = parseParam(sp, "source");
  const status = parseParam(sp, "status", "all");
  const min = Number.parseInt(parseParam(sp, "min"), 10);
  const search = parseParam(sp, "q");
  return {
    source: (SOURCES as string[]).includes(source) ? (source as GiveawaySource) : null,
    search: search ? search.slice(0, 100) : null,
    eligibility: (ELIGIBILITY as readonly string[]).includes(status) ? (status as ParticipantFilters["eligibility"]) : "all",
    minEntries: Number.isFinite(min) && min > 0 ? min : null,
    reason: parseParam(sp, "reason") === "purchase_bonus" ? "purchase_bonus" : null,
  };
}

export default async function GiveawayParticipantsPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<RawSearchParams>;
}) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const sp = await searchParams;
  const filters = parseFilters(sp);
  const page = parsePage(sp);

  const [overview, list, drawState] = await Promise.all([
    getParticipantsOverview(id),
    getParticipantsPage(id, filters, page),
    getDrawState(id),
  ]);

  if (!overview.ok) {
    if (overview.message === "El sorteo no existe.") notFound();
    return (
      <AdminContainer>
        <AdminPageHeader eyebrow="Sorteos" title="Participantes" backHref="/admin/giveaways" backLabel="Volver a sorteos" />
        <GiveawayAdminNav giveawayId={id} current="participants" />
        <Feedback kind="error" message={overview.message} />
      </AdminContainer>
    );
  }

  // A stale ?page= past the end: back to page 1 with the same filters.
  if (list.ok && list.data.rows.length === 0 && page > 1) {
    const current = new URLSearchParams();
    for (const [key, value] of Object.entries(sp)) if (typeof value === "string") current.set(key, value);
    redirect(`/admin/giveaways/${id}/participants${buildQuery(current, { page: undefined })}`);
  }

  const o = overview.data;
  const enabledPlatforms = (["instagram", "tiktok"] as SocialPlatform[]).filter((p) => o.sources[p]?.enabled);
  // The first drawn candidate freezes the list (the database refuses changes too).
  const frozen = drawState.started && o.giveaway.status !== "drawn" && o.giveaway.status !== "cancelled";
  const locked = o.giveaway.status === "drawn" || o.giveaway.status === "cancelled" || drawState.started;
  const calc = o.calculation;
  const range = list.ok ? paginate(list.data.total, list.data.currentPage, list.data.pageSize) : null;

  return (
    <AdminContainer>
      <AdminPageHeader
        eyebrow="Sorteos"
        title="Participantes"
        description="Generados automáticamente de las fuentes activas. Cada identidad es independiente: KROV, Instagram y TikTok nunca se fusionan."
        backHref="/admin/giveaways"
        backLabel="Volver a sorteos"
        actions={<RecalculateButton giveawayId={id} disabled={!o.giveaway.recalculation_open || drawState.started} />}
      />
      <GiveawayAdminNav giveawayId={id} current="participants" />

      <div className="space-y-6">
        {frozen && (
          <Feedback
            kind="info"
            message={
              drawState.pendingCandidate
                ? "Ya se sorteó un candidato: la lista quedó congelada. Confírmalo o descártalo en la pestaña Sorteo."
                : "Ya se sorteó al menos un candidato: la lista quedó congelada para los siguientes sorteos."
            }
          />
        )}
        {calc && (calc.stale_config || calc.stale_imports) && !locked && (
          <Feedback
            kind="info"
            message="La configuración o las importaciones cambiaron desde el último cálculo. Recalcula para ver los totales vigentes."
          />
        )}
        {!calc && <Feedback kind="info" message="Todavía no hay cálculo. Pulsa «Recalcular participantes»." />}

        <div className="grid grid-cols-2 gap-2 md:grid-cols-4 lg:grid-cols-8">
          <Stat label="Identidades activas" value={fmtInt(o.totals.identities)} />
          <Stat label="Elegibles" value={fmtInt(o.totals.eligible)} />
          <Stat label="Participaciones" value={fmtInt(o.totals.entries)} hint="Elegibles, sin excluidos" />
          <Stat label="KROV" value={fmtInt(o.totals.krov)} />
          <Stat label="Instagram" value={fmtInt(o.totals.instagram)} />
          <Stat label="TikTok" value={fmtInt(o.totals.tiktok)} />
          <Stat label="No elegibles" value={fmtInt(o.totals.ineligible)} />
          <Stat label="Excluidos" value={fmtInt(o.totals.excluded)} />
        </div>
        <p className="text-xs text-krov-dust">
          Último recálculo: {calc ? `${fmtDateTime(calc.calculated_at)} (confirmado ${fmtDateTime(calc.last_confirmed_at)})` : "—"} ·
          Inválidos importados:{" "}
          {enabledPlatforms
            .map((p) => `${SOURCE_LABEL[p]} ${fmtInt(o.imports[p].active?.invalid_records ?? 0)}`)
            .join(" · ") || "—"}{" "}
          · Duplicados importados:{" "}
          {enabledPlatforms
            .map((p) => `${SOURCE_LABEL[p]} ${fmtInt(o.imports[p].active?.duplicate_records ?? 0)}`)
            .join(" · ") || "—"}
        </p>

        <ImportPanel
          giveawayId={id}
          importsOpen={o.giveaway.imports_open}
          enabledPlatforms={enabledPlatforms}
          imports={o.imports}
        />

        <Panel
          title="Lista de participantes"
          description="Los correos solo son visibles para administradores. Ordenado por participaciones."
          actions={
            <a href={`/api/admin/giveaways/${id}/participants/export`} className={secondaryBtn}>
              <Download size={14} aria-hidden /> Exportar CSV
            </a>
          }
        >
          <div className="space-y-5">
            <ParticipantsFilters />
            {!list.ok ? (
              <Feedback kind="error" message={list.message} />
            ) : (
              <>
                {range && (
                  <p className="text-xs uppercase tracking-[0.2em] text-krov-ash">
                    {list.data.total === 0 ? "Sin resultados" : `Mostrando ${range.from}–${range.to} de ${fmtInt(list.data.total)}`}
                  </p>
                )}
                <ParticipantsTable giveawayId={id} rows={list.data.rows} locked={locked} />
                <Pagination
                  currentPage={list.data.currentPage}
                  totalPages={list.data.totalPages}
                  label="Paginación de participantes"
                />
              </>
            )}
          </div>
        </Panel>

        {o.history.length > 0 && (
          <Panel title="Historial de importaciones" description="Nunca se borra: las importaciones reemplazadas, canceladas o fallidas quedan para auditoría.">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-left text-sm">
                <thead className="text-[10px] uppercase tracking-[0.16em] text-krov-dust">
                  <tr>
                    <th className="py-2 pr-3 font-normal">Fecha</th>
                    <th className="py-2 pr-3 font-normal">Plataforma</th>
                    <th className="py-2 pr-3 font-normal">Estado</th>
                    <th className="py-2 pr-3 text-right font-normal">Únicos</th>
                    <th className="py-2 pr-3 text-right font-normal">+ / −</th>
                    <th className="py-2 font-normal">Archivos</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-krov-smoke text-krov-ash">
                  {o.history.map((b) => (
                    <tr key={b.id}>
                      <td className="py-2 pr-3">{fmtDateTime(b.created_at)}</td>
                      <td className="py-2 pr-3">{SOURCE_LABEL[b.platform]}</td>
                      <td className="py-2 pr-3">
                        {IMPORT_STATUS_LABEL[b.status] ?? b.status}
                        {b.failure_reason && <span className="block text-xs text-krov-dust">{b.failure_reason}</span>}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums">{fmtInt(b.unique_records)}</td>
                      <td className="py-2 pr-3 text-right tabular-nums">
                        {b.added === null ? "—" : `+${fmtInt(b.added)} / −${fmtInt(b.deactivated)}`}
                      </td>
                      <td className="py-2 text-xs">{b.file_reports.map((f) => f.name).join(", ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        )}
      </div>
    </AdminContainer>
  );
}
