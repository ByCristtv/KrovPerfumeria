/**
 * Where a giveaway's draw stands, for the admin screens that lock with it.
 * The database enforces the same rules (migration 20261119000100); this only
 * keeps the UI from offering actions it would refuse.
 */
export interface DrawState {
  /** A candidate was drawn: the participant list and what defines entries are frozen. */
  started: boolean;
  /** A drawn candidate is waiting to be confirmed or rejected. */
  pendingCandidate: boolean;
  confirmed: boolean;
}

export const NO_DRAW: DrawState = { started: false, pendingCandidate: false, confirmed: false };

/** From the outcomes of a giveaway's attempts (giveaway_draws.outcome). */
export function drawStateFromOutcomes(outcomes: readonly unknown[]): DrawState {
  return {
    started: outcomes.length > 0,
    pendingCandidate: outcomes.includes("pending"),
    confirmed: outcomes.includes("confirmed"),
  };
}
