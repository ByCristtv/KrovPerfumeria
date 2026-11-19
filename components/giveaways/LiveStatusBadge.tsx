"use client";

import GiveawayStatusBadge from "./GiveawayStatusBadge";
import { useMinuteClock } from "./useMinuteClock";
import { currentStatus } from "@/lib/giveaways/status";
import type { GiveawayStatus } from "@/lib/giveaways/types";

/** Status chip that turns "Finalizado" by itself when the end time passes. */
export default function LiveStatusBadge({
  status,
  endsAt,
  className,
}: {
  status: GiveawayStatus;
  endsAt: string;
  className?: string;
}) {
  const now = useMinuteClock();
  const shown = now === null ? status : currentStatus({ status, endsAt }, now);
  return <GiveawayStatusBadge status={shown} className={className} />;
}
