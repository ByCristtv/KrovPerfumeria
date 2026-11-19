import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SAMPLE_RANGE,
  buildTicketRanges,
  cryptoSampleSource,
  drawTicket,
  findTicketOwner,
  pickWeightedWinner,
  sampleFromBytes,
  ticketFromSample,
  verifyStoredDraw,
  type SampleSource,
} from "./weightedDraw";

const B = (n: number | string) => BigInt(n);
const bytes = (...values: number[]) => new Uint8Array(values);
/** A deterministic source that replays fixed 6-byte samples. */
const replay = (...samples: Uint8Array[]): SampleSource => {
  let i = 0;
  return () => samples[i++ % samples.length];
};

afterEach(() => vi.restoreAllMocks());

describe("ticketFromSample — the same vectors as the SQL suite (G8)", () => {
  it("maps accepted samples with mod", () => {
    expect(ticketFromSample(B(0), B(3))).toBe(B(0));
    expect(ticketFromSample(B(5), B(3))).toBe(B(2));
  });

  it("rejects the biased tail: 2^48 mod 3 = 1, so only the top value is rejected", () => {
    expect(ticketFromSample(SAMPLE_RANGE - B(1), B(3))).toBeNull();
    expect(ticketFromSample(SAMPLE_RANGE - B(2), B(3))).toBe(B(2));
  });

  it("total 1 never rejects; total 2^48 is the identity", () => {
    expect(ticketFromSample(SAMPLE_RANGE - B(1), B(1))).toBe(B(0));
    expect(ticketFromSample(SAMPLE_RANGE - B(1), SAMPLE_RANGE)).toBe(SAMPLE_RANGE - B(1));
  });

  it("every accepted residue has exactly the same number of preimages (no modulo bias)", () => {
    // Exhaustive over a scaled-down range (2^12) with the same rule.
    const RANGE = 4096;
    for (const total of [1, 3, 7, 50, 1000, 4095, 4096]) {
      const limit = RANGE - (RANGE % total);
      const counts = new Array(total).fill(0);
      for (let x = 0; x < RANGE; x++) if (x < limit) counts[x % total]++;
      expect(new Set(counts).size).toBe(1);
    }
  });

  it("refuses out-of-range inputs", () => {
    expect(() => ticketFromSample(B(0), B(0))).toThrow(RangeError);
    expect(() => ticketFromSample(SAMPLE_RANGE, B(3))).toThrow(RangeError);
    expect(() => ticketFromSample(B(-1), B(3))).toThrow(RangeError);
  });
});

describe("sampleFromBytes", () => {
  it("reads 6 bytes big-endian, like bit(48)::bigint", () => {
    expect(sampleFromBytes(bytes(0, 0, 0, 0, 0, 5))).toBe(B(5));
    expect(sampleFromBytes(bytes(255, 255, 255, 255, 255, 255))).toBe(SAMPLE_RANGE - B(1));
    expect(sampleFromBytes(bytes(1, 0, 0, 0, 0, 0))).toBe(B(2) ** B(40));
  });

  it("refuses any other width", () => {
    expect(() => sampleFromBytes(bytes(1, 2))).toThrow(RangeError);
  });
});

describe("drawTicket", () => {
  it("retries after a rejected sample and reports it", () => {
    const top = bytes(255, 255, 255, 255, 255, 255);
    const five = bytes(0, 0, 0, 0, 0, 5);
    expect(drawTicket(B(3), replay(top, five))).toEqual({ ticket: B(2), rejected: 1 });
  });

  it("gives up on a broken source", () => {
    const top = bytes(255, 255, 255, 255, 255, 255);
    expect(() => drawTicket(B(3), replay(top), 3)).toThrow(/random source/);
  });

  it("the production source is Web Crypto, never Math.random", () => {
    const random = vi.spyOn(Math, "random");
    const getRandomValues = vi.spyOn(globalThis.crypto, "getRandomValues");
    const { ticket } = drawTicket(B(50));
    expect(ticket >= B(0) && ticket < B(50)).toBe(true);
    expect(getRandomValues).toHaveBeenCalled();
    expect(random).not.toHaveBeenCalled();
    expect(cryptoSampleSource()).toHaveLength(6);
  });
});

describe("weighted ranges — the 5 / 15 / 30 example", () => {
  const entries = [
    { key: "c:participant", entries: 30 },
    { key: "a:participant", entries: 5 },
    { key: "b:participant", entries: 15 },
  ];

  it("orders by identity key and builds contiguous half-open ranges", () => {
    const { ranges, total } = buildTicketRanges(entries);
    expect(total).toBe(B(50));
    expect(ranges.map((r) => [r.key, Number(r.from), Number(r.to)])).toEqual([
      ["a:participant", 0, 5],
      ["b:participant", 5, 20],
      ["c:participant", 20, 50],
    ]);
  });

  it("boundaries map to the right owner", () => {
    const { ranges } = buildTicketRanges(entries);
    const owner = (t: number) => findTicketOwner(ranges, B(t))?.key ?? null;
    expect([0, 4, 5, 19, 20, 49].map(owner)).toEqual([
      "a:participant",
      "a:participant",
      "b:participant",
      "b:participant",
      "c:participant",
      "c:participant",
    ]);
    expect(owner(50)).toBeNull();
    expect(owner(-1)).toBeNull();
  });

  it("probabilities are exactly 10 % / 30 % / 60 %: every ticket counted once", () => {
    const { ranges, total } = buildTicketRanges(entries);
    const wins = new Map<string, number>();
    for (let t = 0; t < Number(total); t++) {
      const key = findTicketOwner(ranges, B(t))!.key;
      wins.set(key, (wins.get(key) ?? 0) + 1);
    }
    expect(Object.fromEntries(wins)).toEqual({ "a:participant": 5, "b:participant": 15, "c:participant": 30 });
  });

  it("a deterministic sample picks the expected winner end to end", () => {
    // sample 25 -> ticket 25 (total 50) -> c
    expect(pickWeightedWinner(entries, replay(bytes(0, 0, 0, 0, 0, 25))).winner.key).toBe("c:participant");
    // sample 7 -> ticket 7 -> b
    expect(pickWeightedWinner(entries, replay(bytes(0, 0, 0, 0, 0, 7))).winner.key).toBe("b:participant");
  });

  it("rejects bad weights and duplicate identities", () => {
    expect(() => buildTicketRanges([{ key: "x", entries: 0 }])).toThrow(RangeError);
    expect(() => buildTicketRanges([{ key: "x", entries: 1.5 }])).toThrow(RangeError);
    expect(() => buildTicketRanges([{ key: "x", entries: 1 }, { key: "x", entries: 2 }])).toThrow(/duplicate/);
    expect(() => pickWeightedWinner([])).toThrow(/no entries/);
  });

  it("handles totals beyond 2^32 with exact integers", () => {
    const big = [{ key: "a", entries: Number.MAX_SAFE_INTEGER }];
    const { total } = buildTicketRanges(big);
    expect(total).toBe(B(Number.MAX_SAFE_INTEGER));
  });
});

describe("verifyStoredDraw", () => {
  const good = {
    totalEntries: 35,
    winningTicket: 12,
    winnerEntries: 15,
    winnerTicketFrom: 5,
    winnerTicketTo: 20,
    snapshotHash: "abc",
    snapshotHashCheck: "abc",
  };

  it("accepts a consistent draw", () => {
    expect(verifyStoredDraw(good)).toEqual({ ok: true, problems: [] });
  });

  it("flags a ticket outside the winner's range, a range/entries mismatch and a hash mismatch", () => {
    const bad = verifyStoredDraw({ ...good, winningTicket: 25, winnerTicketTo: 21, snapshotHashCheck: "zzz" });
    expect(bad.ok).toBe(false);
    expect(bad.problems).toHaveLength(3);
  });
});
