import type { Metadata } from "next";
import Link from "next/link";
import { Plus } from "lucide-react";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";
import Pagination from "@/components/admin/ui/Pagination";
import GiveawayStatusBadge from "@/components/giveaways/GiveawayStatusBadge";
import { Feedback, fmtDateTime, primaryBtn } from "@/components/admin/giveaways/ui";
import { getAdminGiveawaysPage } from "@/features/giveaways/adminData";
import { paginate, parsePage, type RawSearchParams } from "@/lib/pagination";

export const metadata: Metadata = { title: "Sorteos — Admin" };
export const dynamic = "force-dynamic";

/**
 * Admin → Sorteos. Every campaign, newest first. Auth: proxy.ts (pages) +
 * RLS (admins read the giveaway tables) + is_admin() in every RPC.
 */
export default async function AdminGiveawaysPage({ searchParams }: { searchParams: Promise<RawSearchParams> }) {
  const page = parsePage(await searchParams);
  const result = await getAdminGiveawaysPage(page);

  return (
    <AdminContainer>
      <AdminPageHeader
        eyebrow="Promociones"
        title="Sorteos"
        description="Crea campañas, configura quién participa y cómo, importa seguidores, revisa participantes y ejecuta un sorteo ponderado y auditable."
        actions={
          <Link href="/admin/giveaways/new" className={primaryBtn}>
            <Plus size={14} aria-hidden /> Nuevo sorteo
          </Link>
        }
      />

      {!result.ok ? (
        <Feedback kind="error" message={result.message} />
      ) : result.data.rows.length === 0 ? (
        <p className="border border-krov-smoke bg-krov-coal p-10 text-center text-sm text-krov-ash">
          Todavía no hay sorteos. Crea el primero con «Nuevo sorteo».
        </p>
      ) : (
        <>
          <p className="mb-4 text-xs uppercase tracking-[0.2em] text-krov-ash">
            {(() => {
              const { from, to } = paginate(result.data.total, result.data.currentPage, result.data.pageSize);
              return `Mostrando ${from}–${to} de ${result.data.total}`;
            })()}
          </p>
          <div className="overflow-x-auto border border-krov-smoke">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead className="bg-krov-coal text-[10px] uppercase tracking-[0.16em] text-krov-dust">
                <tr>
                  <th className="px-4 py-3 font-normal">Sorteo</th>
                  <th className="px-4 py-3 font-normal">Estado</th>
                  <th className="px-4 py-3 font-normal">Inicio</th>
                  <th className="px-4 py-3 font-normal">Cierre</th>
                  <th className="px-4 py-3 text-right font-normal">Prioridad</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-krov-smoke">
                {result.data.rows.map((g) => (
                  <tr key={g.id} className="hover:bg-krov-coal/60">
                    <td className="px-4 py-3">
                      <Link href={`/admin/giveaways/${g.id}`} className="text-krov-bone hover:text-krov-rose">
                        {g.title}
                      </Link>
                      <span className="block text-xs text-krov-dust">/sorteos/{g.slug}</span>
                    </td>
                    <td className="px-4 py-3">
                      <GiveawayStatusBadge status={g.status} />
                      {g.storedStatus === "published" && g.publishedAt && g.status !== "draft" && (
                        <span className="mt-1 block text-[11px] text-krov-dust">Publicado: {fmtDateTime(g.publishedAt)}</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-krov-ash">{fmtDateTime(g.startsAt)}</td>
                    <td className="px-4 py-3 text-krov-ash">{fmtDateTime(g.endsAt)}</td>
                    <td className="px-4 py-3 text-right tabular-nums text-krov-ash">{g.displayOrder}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination currentPage={result.data.currentPage} totalPages={result.data.totalPages} label="Paginación de sorteos" />
        </>
      )}
    </AdminContainer>
  );
}
