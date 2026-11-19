import type { Metadata } from "next";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";
import GiveawayForm from "@/components/admin/giveaways/GiveawayForm";
import { getRankLadderSafe } from "@/features/loyalty/rankLadder";
import { emptyGiveawayForm } from "@/lib/giveaways/schema";

export const metadata: Metadata = { title: "Nuevo sorteo — Admin" };
export const dynamic = "force-dynamic";

export default async function NewGiveawayPage() {
  const ladder = await getRankLadderSafe();
  const ranks = (ladder ?? []).map((tier) => ({ level: tier.level, name: tier.rank }));

  return (
    <AdminContainer width="narrow">
      <AdminPageHeader
        eyebrow="Sorteos"
        title="Nuevo sorteo"
        description="Se guarda como borrador. Podrás publicarlo, programarlo e importar seguidores después."
        backHref="/admin/giveaways"
        backLabel="Volver a sorteos"
      />
      <GiveawayForm giveawayId={null} initialValues={emptyGiveawayForm()} expectedUpdatedAt={null} ranks={ranks} />
    </AdminContainer>
  );
}
