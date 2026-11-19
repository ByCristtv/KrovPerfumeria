import type { Metadata } from "next";
import { notFound } from "next/navigation";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";
import DrawPanel from "@/components/admin/giveaways/DrawPanel";
import GiveawayAdminNav from "@/components/admin/giveaways/GiveawayAdminNav";
import { Feedback } from "@/components/admin/giveaways/ui";
import { getDrawDetail, getDrawSummary } from "@/features/giveaways/adminData";

export const metadata: Metadata = { title: "Ejecutar sorteo — Admin" };
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function GiveawayDrawPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();

  const [summary, draw] = await Promise.all([getDrawSummary(id), getDrawDetail(id)]);
  if (!summary.ok && summary.message === "El sorteo no existe.") notFound();

  return (
    <AdminContainer width="narrow">
      <AdminPageHeader
        eyebrow="Sorteos"
        title={summary.ok ? summary.data.giveaway.title : "Sorteo"}
        description="Sorteo ponderado: cada participación es un boleto. Se sortea un candidato; lo confirmas como ganador cuando responde a tu mensaje. Si no responde, lo descartas y vuelves a sortear."
        backHref="/admin/giveaways"
        backLabel="Volver a sorteos"
      />
      <GiveawayAdminNav giveawayId={id} current="draw" />
      {!summary.ok ? (
        <Feedback kind="error" message={summary.message} />
      ) : !draw.ok ? (
        <Feedback kind="error" message={draw.message} />
      ) : (
        <DrawPanel giveawayId={id} summary={summary.data} draw={draw.data} />
      )}
    </AdminContainer>
  );
}
