import { STATUS_LABEL } from "@/lib/giveaways/labels";
import type { GiveawayStatus } from "@/lib/giveaways/types";

const TONE: Record<GiveawayStatus, string> = {
  active: "border-krov-blood bg-krov-blood text-krov-void",
  scheduled: "border-krov-rose/60 text-krov-rose",
  ended: "border-krov-edge text-krov-ash",
  drawn: "border-krov-bone/50 text-krov-bone",
  cancelled: "border-krov-smoke text-krov-dust line-through decoration-1",
  draft: "border-dashed border-krov-edge text-krov-dust",
};

/** One status chip, shared by the storefront and the admin panel. */
export default function GiveawayStatusBadge({
  status,
  className = "",
}: {
  status: GiveawayStatus;
  className?: string;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 border px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.18em] ${TONE[status]} ${className}`}
    >
      {status === "active" && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-krov-void" />}
      {STATUS_LABEL[status]}
    </span>
  );
}
