"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { RefreshCw } from "lucide-react";
import { recalculateGiveawayAction } from "@/app/admin/giveaways/actions";
import { Feedback, primaryBtn } from "./ui";

/** Re-run the participation engine. Idempotent: unchanged inputs write nothing. */
export default function RecalculateButton({ giveawayId, disabled }: { giveawayId: string; disabled?: boolean }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; message: string } | null>(null);

  return (
    <div className="flex flex-col items-stretch gap-2 sm:items-end">
      <button
        type="button"
        className={primaryBtn}
        disabled={disabled || isPending}
        onClick={() =>
          startTransition(async () => {
            setFeedback(null);
            const result = await recalculateGiveawayAction(giveawayId);
            setFeedback({ kind: result.ok ? "success" : "error", message: result.message });
            if (result.ok) router.refresh();
          })
        }
      >
        <RefreshCw size={14} aria-hidden className={isPending ? "animate-spin" : ""} />
        {isPending ? "Recalculando…" : "Recalcular participantes"}
      </button>
      {feedback && <Feedback kind={feedback.kind} message={feedback.message} />}
    </div>
  );
}
