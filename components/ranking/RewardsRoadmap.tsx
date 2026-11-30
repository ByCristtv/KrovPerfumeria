"use client";

import { useState } from "react";
import { formatXp } from "@/lib/format";
import type { UserRank } from "@/lib/rank";
import {
  NO_REWARD_DESCRIPTION,
  buildRewardsRoadmap,
  describeReward,
  summarizeRewards,
  type RewardRoadmapStep,
  type RewardsRoadmapViewer,
  type RoadmapStepStatus,
} from "@/lib/rewards";
import type { RewardsProgram } from "@/features/loyalty/getRewardsProgram";
import { TextBone } from "@/components/ui/Skeleton";
import RankBadge from "@/components/rank/RankBadge";

interface RewardsRoadmapProps {
  /**
   * The viewer's XP balance, or null when nobody is signed in. Null is a real
   * state, not an error: the ladder is a marketing artefact too, so a visitor
   * sees every tier and its reward — just none of them highlighted.
   */
  experiencePoints: number | null;
  /** The configured ladder and active rewards (public.levels + public.coupons). */
  program: RewardsProgram;
}

/**
 * The rewards progression timeline on /ranking.
 *
 * Presentation only. Every threshold, range and reward term comes from the
 * database (via `program`) through `buildRewardsRoadmap`, so this file contains
 * no XP number and no discount percentage — an admin changing the ladder or the
 * rewards in /admin/rewards never means editing a component.
 *
 * Layout is mobile-first and changes ORIENTATION rather than content: a vertical
 * stepper on a phone (where five tiers side by side would be unreadable) that
 * becomes a horizontal timeline from `md` up. The same list and the same nodes
 * serve both; only the connector and the flex direction flip, so there is one
 * DOM to reason about and nothing is rendered twice.
 *
 * The interaction is selection: tapping a tier opens its full terms in the panel
 * below the rail. It opens on the viewer's own rank, which is the tier they
 * actually care about, and falls back to the first tier that carries a reward
 * for a signed-out visitor.
 */
export default function RewardsRoadmap({
  experiencePoints,
  program,
}: RewardsRoadmapProps) {
  const { steps, viewer } = buildRewardsRoadmap(
    experiencePoints,
    program.ladder,
    program.rewardsByLevel
  );

  const [selectedRank, setSelectedRank] = useState<UserRank>(() =>
    initialSelection(steps, viewer)
  );

  // Resolved during render rather than trusted blindly: if the ladder ever
  // changes under a stale selection, this falls back instead of rendering
  // nothing.
  const selected = steps.find((step) => step.rank === selectedRank) ?? steps[0];

  return (
    <section aria-labelledby="rewards-roadmap-heading" className="w-full">
      {/* Identical in the skeleton, so it is NOT animated — only what was a
          placeholder a moment ago rises in. */}
      <RoadmapHeader />

      {viewer && (
        <div className="krov-enter">
          <ViewerProgress viewer={viewer} />
        </div>
      )}

      {/* ──────── The rail ──────── */}
      <ol className="krov-enter-stagger mt-10 md:grid md:grid-cols-5 md:gap-2">
        {steps.map((step, index) => (
          <TimelineStep
            key={step.rank}
            step={step}
            isLast={index === steps.length - 1}
            selected={step.rank === selected.rank}
            onSelect={() => setSelectedRank(step.rank)}
          />
        ))}
      </ol>

      {/*
        ──────── Detail for the selected tier ────────

        The region is NAMED, not left bare: the roadmap itself is already
        exposed as a landmark, and two unlabelled regions nested inside one
        another are indistinguishable to anyone navigating by landmark.
      */}
      <div
        id="rewards-roadmap-detail"
        role="region"
        aria-label="Detalle de la recompensa"
        aria-live="polite"
        className="mt-8 border border-krov-smoke bg-krov-coal p-5 sm:p-6"
      >
        <p className="text-[10px] uppercase tracking-[0.24em] text-krov-dust tabular-nums">
          {rangeLabel(selected)} XP
        </p>
        <div className="mt-2 flex items-center gap-3">
          <RankBadge rank={selected.rank} size="lg" decorative />
          <h3
            className="krov-display text-xl text-krov-bone sm:text-2xl"
            data-testid="roadmap-detail-rank"
          >
            {selected.rank}
          </h3>
        </div>
        {selected.rewards.length === 0 ? (
          <p className="mt-3 text-sm leading-relaxed text-krov-ash">{NO_REWARD_DESCRIPTION}</p>
        ) : (
          <ul className="mt-3 space-y-2 text-sm leading-relaxed text-krov-ash">
            {selected.rewards.map((reward) => (
              <li key={reward.id}>{describeReward(reward)}</li>
            ))}
          </ul>
        )}
        {selected.status === "locked" && viewer && (
          <p className="mt-3 text-xs leading-relaxed text-krov-dust">
            Te faltan{" "}
            <strong className="text-krov-rose tabular-nums">
              {formatXp(selected.minXP - viewer.currentXP)} XP
            </strong>{" "}
            para llegar a {selected.rank}.
          </p>
        )}
      </div>
    </section>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * One node on the rail.
 *
 * The connector is drawn by this step and points at the NEXT one, which is why
 * the last step draws none — it keeps the line inside the list instead of
 * needing a container that knows how tall or wide the rail ended up.
 */
function TimelineStep({
  step,
  isLast,
  selected,
  onSelect,
}: {
  step: RewardRoadmapStep;
  isLast: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  const tone = STATUS_TONE[step.status];

  return (
    <li className="relative flex gap-4 pb-7 last:pb-0 md:flex-col md:gap-0 md:pb-0">
      {!isLast && (
        <span
          aria-hidden
          className={`absolute left-[19.5px] top-11 h-[calc(100%-2.75rem)] w-px md:left-[calc(50%+24px)] md:top-[19.5px] md:h-px md:w-[calc(100%-40px)] ${tone.connector}`}
        />
      )}

      <button
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        aria-controls="rewards-roadmap-detail"
        aria-current={step.status === "current" ? "step" : undefined}
        className={`group flex flex-1 items-start gap-4 text-left transition-opacity md:flex-col md:items-center md:gap-0 md:text-center ${
          selected ? "opacity-100" : "opacity-80 hover:opacity-100"
        }`}
      >
        {/* Node: the tier's badge in a fixed 40px box, so the connector can be
            pinned to its centre at both orientations with one offset. Status
            reads from the treatment (locked tiers are desaturated) and from the
            text badge below; the name is printed beside it, so it's decorative. */}
        <span
          className={`relative flex size-10 shrink-0 items-center justify-center rounded-full transition-[filter,opacity] ${
            tone.node
          } ${
            selected
              ? "ring-2 ring-krov-blood/50 ring-offset-2 ring-offset-krov-void"
              : ""
          }`}
        >
          <RankBadge rank={step.rank} size="md" decorative />
        </span>

        <span className="min-w-0 md:mt-4">
          <span className={`block text-sm font-medium tracking-wide ${tone.title}`}>
            {step.rank}
          </span>
          <span className="mt-1 block text-[10px] uppercase tracking-[0.18em] text-krov-dust tabular-nums">
            {rangeLabel(step)} XP
          </span>
          <span className="mt-2 block text-xs leading-relaxed text-krov-ash">
            {summarizeRewards(step.rewards)}
          </span>
          {tone.badge && (
            <span
              className={`mt-2.5 inline-block px-2 py-0.5 text-[9px] uppercase tracking-[0.2em] ${tone.badgeClass}`}
            >
              {tone.badge}
            </span>
          )}
        </span>
      </button>
    </li>
  );
}

/** Where the viewer stands, and what the next reward costs them. */
function ViewerProgress({ viewer }: { viewer: RewardsRoadmapViewer }) {
  const atTop = viewer.nextRank === null;

  return (
    <div
      data-testid="viewer-progress"
      className="mt-8 border border-krov-blood/30 bg-krov-blood/[0.06] p-5"
    >
      <div className="flex items-end justify-between gap-3">
        <div>
          <p className="text-[10px] uppercase tracking-[0.24em] text-krov-dust">
            Tu rango
          </p>
          <p className="krov-display mt-1 flex items-center gap-2.5 text-2xl text-krov-rose">
            <RankBadge rank={viewer.currentRank} size="md" decorative />
            {viewer.currentRank}
          </p>
        </div>
        <p className="text-sm text-krov-bone tabular-nums">
          {formatXp(viewer.currentXP)}{" "}
          <span className="text-[10px] uppercase tracking-[0.18em] text-krov-dust">
            XP
          </span>
        </p>
      </div>

      <div
        className="mt-4 h-1.5 w-full overflow-hidden bg-white/10"
        role="progressbar"
        aria-valuenow={viewer.progressPercent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={
          atTop ? "Rango máximo alcanzado" : `Progreso hacia ${viewer.nextRank}`
        }
      >
        <div
          className="h-full bg-gradient-to-r from-krov-blood/70 to-krov-blood transition-[width] duration-700 ease-out"
          style={{ width: `${viewer.progressPercent}%` }}
        />
      </div>

      <p className="mt-3 text-xs leading-relaxed text-krov-ash">
        {atTop ? (
          <>
            Alcanzaste el rango máximo.
            {viewer.currentRewards.length > 0 && (
              <>
                {" "}
                {summarizeRewards(viewer.currentRewards)}{" "}
                {viewer.currentRewards.length > 1 ? "te esperan" : "te espera"}.
              </>
            )}
          </>
        ) : (
          <>
            Te faltan{" "}
            <strong className="text-krov-rose tabular-nums">
              {formatXp(viewer.xpRemaining)} XP
            </strong>{" "}
            para {viewer.nextRank}
            {viewer.nextRewards && viewer.nextRewards.length > 0 && (
              <> y {lowerFirst(summarizeRewards(viewer.nextRewards))}</>
            )}
            .
          </>
        )}
      </p>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────

/** Visual vocabulary per status. One table, so no status gets styled ad hoc. */
const STATUS_TONE: Record<
  RoadmapStepStatus,
  {
    node: string;
    connector: string;
    title: string;
    badge: string | null;
    badgeClass: string;
  }
> = {
  unlocked: {
    node: "",
    connector: "bg-krov-rose/50",
    title: "text-krov-bone",
    badge: "Desbloqueado",
    badgeClass: "border border-krov-rose/40 text-krov-rose",
  },
  current: {
    node: "shadow-[0_0_18px_-2px_rgba(255,11,85,0.55)]",
    connector: "bg-krov-smoke",
    title: "text-krov-rose",
    badge: "Tu rango",
    badgeClass: "border border-krov-blood bg-krov-blood/15 text-krov-rose",
  },
  locked: {
    node: "opacity-45 grayscale",
    connector: "bg-krov-smoke",
    title: "text-krov-ash",
    badge: "Bloqueado",
    badgeClass: "border border-krov-smoke text-krov-dust",
  },
  unknown: {
    node: "",
    connector: "bg-krov-smoke",
    title: "text-krov-bone",
    badge: null,
    badgeClass: "",
  },
};

/** Mid-sentence use of a headline ("Cupones de…" → "cupones de…"). */
function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** "1,000 – 4,999", or "18,000+" for the open-ended top tier. */
function rangeLabel(step: RewardRoadmapStep): string {
  if (step.maxXP === null) return `${formatXp(step.minXP)}+`;
  return `${formatXp(step.minXP)} – ${formatXp(step.maxXP)}`;
}

/**
 * Which tier the panel opens on: the viewer's own rank, or — with no viewer —
 * the first tier that actually carries a reward, since opening on "Sin
 * recompensa" would be the least useful thing to show a prospective customer.
 */
function initialSelection(
  steps: RewardRoadmapStep[],
  viewer: RewardsRoadmapViewer | null
): UserRank {
  if (viewer) return viewer.currentRank;
  return steps.find((step) => step.rewards.length > 0)?.rank ?? steps[0].rank;
}

/** The roadmap's static masthead — shared with the skeleton so the two match. */
function RoadmapHeader() {
  return (
    <header className="text-center">
      <p className="krov-eyebrow mb-4">Premios</p>
      <h2
        id="rewards-roadmap-heading"
        className="krov-display text-2xl text-krov-bone sm:text-3xl"
      >
        Ruta de recompensas
      </h2>
      <p className="mx-auto mt-4 max-w-md text-sm leading-relaxed text-krov-ash">
        Al alcanzar cada rango, sus cupones se agregan solos a tu cuenta, listos
        para tu siguiente compra. La experiencia se gana con cada pedido recibido.
      </p>
    </header>
  );
}

/**
 * The roadmap while the viewer's XP resolves, sized to the real thing so
 * /ranking doesn't jump on load.
 *
 * It renders the REAL header (static copy, known before any query) plus bones
 * for the rail and the detail panel. The previous version was the rail alone,
 * so the header and detail panel (~300px together) appeared on resolve and
 * pushed the rail down. The one height it cannot know is the signed-in
 * progress card, which only exists once the query answers.
 *
 * Pulses as one region (`krov-skeleton`); the bones themselves are static.
 */
export function RewardsRoadmapSkeleton() {
  return (
    <div className="w-full">
      <RoadmapHeader />

      <div className="krov-skeleton" aria-hidden>
        <div className="mt-10 md:grid md:grid-cols-5 md:gap-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <div
              key={i}
              className="flex gap-4 pb-7 last:pb-0 md:flex-col md:items-center md:pb-0"
            >
              <div className="size-10 shrink-0 rounded-full bg-white/10" />
              <div className="w-full md:mt-4">
                <div className="h-4 w-20 bg-white/10 md:mx-auto" />
                <div className="mt-2 h-2.5 w-28 bg-white/[0.06] md:mx-auto" />
                <div className="mt-3 h-3 w-32 bg-white/[0.06] md:mx-auto" />
              </div>
            </div>
          ))}
        </div>

        {/* Detail panel — same shell and type rhythm as the real one. */}
        <div className="mt-8 border border-krov-smoke bg-krov-coal p-5 sm:p-6">
          <TextBone className="text-[10px]" width="6rem" />
          <div className="mt-2 flex items-center gap-3">
            <div className="size-16 shrink-0 rounded-full bg-white/10" />
            <TextBone className="text-xl sm:text-2xl" width="9rem" strong />
          </div>
          <TextBone className="mt-3 text-sm leading-relaxed" width="85%" />
        </div>
      </div>
    </div>
  );
}
