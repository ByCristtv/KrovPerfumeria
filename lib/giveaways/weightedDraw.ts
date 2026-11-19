/**
 * Weighted draw — the algorithm, as pure functions.
 *
 * PRODUCTION DRAWS DO NOT RUN HERE. The winner is picked inside the database
 * (admin_execute_giveaway_draw: pgcrypto CSPRNG + the same rejection sampling,
 * in the same transaction that freezes the snapshot), so no browser and no app
 * server ever chooses a ticket. This module mirrors that algorithm exactly so it
 * can be unit-tested with deterministic samples, and so the admin panel can
 * independently VERIFY a stored draw (ticket inside the winner's range, ranges
 * contiguous, totals consistent).
 *
 * Integers are BigInt end to end: no floating point touches a ticket.
 */

/** 2^48 — samples are 6 random bytes. Mirrors the SQL constant. */
export const SAMPLE_RANGE = BigInt(2) ** BigInt(48);

/**
 * Map a uniform sample x in [0, 2^48) to a uniform ticket in [0, total), or
 * `null` to ask for a new sample. Accepting only x below the largest multiple
 * of `total` that fits gives every ticket exactly the same number of preimages
 * — no modulo bias. Mirrors SQL `giveaway_ticket_from_bytes`.
 */
export function ticketFromSample(sample: bigint, total: bigint): bigint | null {
  if (total < BigInt(1) || total > SAMPLE_RANGE) throw new RangeError("total out of range");
  if (sample < BigInt(0) || sample >= SAMPLE_RANGE) throw new RangeError("sample out of range");
  const limit = SAMPLE_RANGE - (SAMPLE_RANGE % total);
  return sample >= limit ? null : sample % total;
}

/** 6 bytes, big-endian, as an unsigned integer (the SQL `bit(48)::bigint`). */
export function sampleFromBytes(bytes: Uint8Array): bigint {
  if (bytes.length !== 6) throw new RangeError("a sample is exactly 6 bytes");
  let value = BigInt(0);
  for (const byte of bytes) value = (value << BigInt(8)) | BigInt(byte);
  return value;
}

/** Source of 6-byte samples. Tests inject a deterministic one. */
export type SampleSource = () => Uint8Array;

/** Cryptographically secure source (Web Crypto). Never Math.random. */
export const cryptoSampleSource: SampleSource = () => {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
};

/** Draw a uniform ticket in [0, total) by rejection sampling. */
export function drawTicket(
  total: bigint,
  source: SampleSource = cryptoSampleSource,
  maxAttempts = 64
): { ticket: bigint; rejected: number } {
  for (let rejected = 0; rejected <= maxAttempts; rejected++) {
    const ticket = ticketFromSample(sampleFromBytes(source()), total);
    if (ticket !== null) return { ticket, rejected };
  }
  throw new Error("random source failed to produce an acceptable sample");
}

export interface WeightedEntry {
  /** Stable identity (e.g. "instagram:alpha"). Snapshot order = this order. */
  key: string;
  entries: number;
}

export interface TicketRange {
  ordinal: number;
  key: string;
  entries: number;
  /** Inclusive. */
  from: bigint;
  /** Exclusive. */
  to: bigint;
}

/**
 * Cumulative half-open ranges in identity-key order, exactly as the SQL
 * snapshot builds them. Entries must be positive integers; keys unique.
 */
export function buildTicketRanges(entries: readonly WeightedEntry[]): { ranges: TicketRange[]; total: bigint } {
  const sorted = [...entries].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const seen = new Set<string>();
  const ranges: TicketRange[] = [];
  let cursor = BigInt(0);

  sorted.forEach((entry, index) => {
    if (!Number.isSafeInteger(entry.entries) || entry.entries <= 0) {
      throw new RangeError(`entries for ${entry.key} must be a positive integer`);
    }
    if (seen.has(entry.key)) throw new RangeError(`duplicate identity ${entry.key}`);
    seen.add(entry.key);
    const from = cursor;
    cursor += BigInt(entry.entries);
    ranges.push({ ordinal: index + 1, key: entry.key, entries: entry.entries, from, to: cursor });
  });

  return { ranges, total: cursor };
}

/** The range owning `ticket` (binary search), or `null` if out of bounds. */
export function findTicketOwner(ranges: readonly TicketRange[], ticket: bigint): TicketRange | null {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid];
    if (ticket < range.from) hi = mid - 1;
    else if (ticket >= range.to) lo = mid + 1;
    else return range;
  }
  return null;
}

/** One weighted pick end to end (tests / simulations only). */
export function pickWeightedWinner(
  entries: readonly WeightedEntry[],
  source: SampleSource = cryptoSampleSource
): { winner: TicketRange; ticket: bigint; total: bigint } {
  const { ranges, total } = buildTicketRanges(entries);
  if (total === BigInt(0)) throw new RangeError("no entries to draw from");
  const { ticket } = drawTicket(total, source);
  const winner = findTicketOwner(ranges, ticket);
  if (!winner) throw new Error("ticket outside every range");
  return { winner, ticket, total };
}

export interface StoredDrawFacts {
  totalEntries: number;
  winningTicket: number;
  winnerEntries: number;
  winnerTicketFrom: number;
  winnerTicketTo: number;
  snapshotHash: string;
  snapshotHashCheck: string;
}

/** Independent consistency check of a stored draw, for the admin panel. */
export function verifyStoredDraw(facts: StoredDrawFacts): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  if (!(facts.winningTicket >= 0 && facts.winningTicket < facts.totalEntries)) {
    problems.push("El boleto ganador está fuera del total de participaciones.");
  }
  if (!(facts.winnerTicketFrom <= facts.winningTicket && facts.winningTicket < facts.winnerTicketTo)) {
    problems.push("El boleto ganador no pertenece al rango del ganador.");
  }
  if (facts.winnerTicketTo - facts.winnerTicketFrom !== facts.winnerEntries) {
    problems.push("El rango del ganador no coincide con sus participaciones.");
  }
  if (!facts.snapshotHash || facts.snapshotHash !== facts.snapshotHashCheck) {
    problems.push("La huella del snapshot no coincide con las filas guardadas.");
  }
  return { ok: problems.length === 0, problems };
}
