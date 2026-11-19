import { describe, expect, it } from "vitest";
import {
  importBlocker,
  normalizeUsername,
  parseFollowerFiles,
  usernameProblem,
  type ImportFileInput,
} from "./importParser";

const file = (name: string, content: unknown): ImportFileInput => {
  const text = typeof content === "string" ? content : JSON.stringify(content);
  return { name, size: text.length, text };
};

const igItem = (value: string, extra: Record<string, unknown> = {}) => ({
  title: "",
  media_list_data: [],
  string_list_data: [{ href: `https://www.instagram.com/${value}`, value, timestamp: 1788820488, ...extra }],
});

describe("normalizeUsername / usernameProblem", () => {
  it("lower-cases, trims and strips a leading @", () => {
    expect(normalizeUsername("  @Cristian_Sol29 ")).toBe("cristian_sol29");
  });

  it("applies NFKC (full-width letters become ASCII)", () => {
    const fullWidthA = String.fromCharCode(0xff21); // "Ａ"
    expect(normalizeUsername(`${fullWidthA}na`)).toBe("ana");
  });

  it("rejects what a platform username cannot contain", () => {
    expect(usernameProblem("")).toMatch(/vacío/);
    expect(usernameProblem("a".repeat(31))).toMatch(/30/);
    expect(usernameProblem("bad name!")).toMatch(/caracteres/);
    expect(usernameProblem("ok.user_1")).toBeNull();
  });
});

describe("Instagram exports", () => {
  it("parses the official followers_1.json shape", () => {
    const parsed = parseFollowerFiles("instagram", [file("followers_1.json", [igItem("cristian_sol29"), igItem("Maria.Rojas")])]);
    expect(parsed.fileErrors).toEqual([]);
    expect(parsed.records).toEqual([
      {
        normalized: "cristian_sol29",
        display: "cristian_sol29",
        profileUrl: "https://www.instagram.com/cristian_sol29",
        timestamp: new Date(1788820488 * 1000).toISOString(),
      },
      {
        normalized: "maria.rojas",
        display: "Maria.Rojas",
        profileUrl: "https://www.instagram.com/Maria.Rojas",
        timestamp: new Date(1788820488 * 1000).toISOString(),
      },
    ]);
    expect(parsed.totals).toEqual({ total: 2, valid: 2, invalid: 0, duplicates: 0, unique: 2 });
  });

  it("accepts the single-item shape from the spec", () => {
    const parsed = parseFollowerFiles("instagram", [file("followers.json", igItem("cristian_sol29"))]);
    expect(parsed.records.map((r) => r.normalized)).toEqual(["cristian_sol29"]);
  });

  it("accepts { relationships_followers: [...] }", () => {
    const parsed = parseFollowerFiles("instagram", [
      file("followers.json", { relationships_followers: [igItem("a_one"), igItem("b_two")] }),
    ]);
    expect(parsed.records).toHaveLength(2);
  });

  it("falls back to the item title, then to the href, when value is missing", () => {
    const parsed = parseFollowerFiles("instagram", [
      file("followers_1.json", [
        { title: "from_title", string_list_data: [{ href: "https://www.instagram.com/_u/from_title", timestamp: 1 }] },
        { title: "", string_list_data: [{ href: "https://www.instagram.com/_u/from_href", timestamp: 1 }] },
      ]),
    ]);
    expect(parsed.records.map((r) => r.normalized)).toEqual(["from_title", "from_href"]);
  });

  it("merges several numbered files into ONE import, deduplicating across them", () => {
    const parsed = parseFollowerFiles("instagram", [
      file("followers_1.json", [igItem("alpha"), igItem("beta")]),
      file("followers_2.json", [igItem("BETA"), igItem("gamma")]),
    ]);
    expect(parsed.records.map((r) => r.normalized)).toEqual(["alpha", "beta", "gamma"]);
    expect(parsed.totals).toEqual({ total: 4, valid: 4, invalid: 0, duplicates: 1, unique: 3 });
    expect(parsed.fileReports.map((r) => [r.name, r.records, r.duplicates])).toEqual([
      ["followers_1.json", 2, 0],
      ["followers_2.json", 2, 1],
    ]);
  });

  it("counts duplicates within one file and keeps the first occurrence", () => {
    const parsed = parseFollowerFiles("instagram", [file("followers_1.json", [igItem("Same"), igItem("same"), igItem("@same")])]);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.records[0].display).toBe("Same");
    expect(parsed.totals.duplicates).toBe(2);
  });

  it("reports invalid records instead of dropping them silently", () => {
    const parsed = parseFollowerFiles("instagram", [
      file("followers_1.json", [igItem("good_one"), igItem("bad name!"), { title: "", string_list_data: [{}] }, 42]),
    ]);
    expect(parsed.records.map((r) => r.normalized)).toEqual(["good_one"]);
    expect(parsed.totals.invalid).toBe(3);
    expect(parsed.issues.map((i) => i.reason)).toEqual([
      "caracteres no permitidos en el usuario",
      "registro sin nombre de usuario",
      "registro sin nombre de usuario",
    ]);
    expect(parsed.issues[0]).toMatchObject({ file: "followers_1.json", index: 1, value: "bad name!" });
    expect(parsed.fileErrors).toEqual([]);
  });

  it("refuses the FOLLOWING list (accounts KROV follows) by name", () => {
    const parsed = parseFollowerFiles("instagram", [
      file("following.json", { relationships_following: [igItem("someone")] }),
    ]);
    expect(parsed.records).toEqual([]);
    expect(parsed.fileErrors[0].error).toMatch(/relationships_following/);
    expect(importBlocker(parsed)).toMatch(/following\.json/);
  });

  it("an unknown structure fails the file", () => {
    const parsed = parseFollowerFiles("instagram", [file("followers_1.json", { users: ["a", "b"] })]);
    expect(parsed.fileErrors[0].error).toMatch(/no reconocida/);
  });
});

describe("TikTok exports", () => {
  it("parses Activity > Follower List > FansList", () => {
    const parsed = parseFollowerFiles("tiktok", [
      file("user_data_tiktok.json", {
        Activity: {
          "Follower List": { FansList: [{ Date: "2026-09-01 12:30:00", UserName: "Cristian_Sol29" }] },
          "Following List": { Following: [{ Date: "2026-09-01 12:30:00", UserName: "not_a_follower" }] },
        },
      }),
    ]);
    expect(parsed.records).toEqual([
      {
        normalized: "cristian_sol29",
        display: "Cristian_Sol29",
        profileUrl: "https://www.tiktok.com/@cristian_sol29",
        timestamp: "2026-09-01T12:30:00.000Z",
      },
    ]);
  });

  it("parses the newer Your Activity > Follower > FansList and never reads Following", () => {
    const parsed = parseFollowerFiles("tiktok", [
      file("user_data_tiktok.json", {
        "Your Activity": {
          Follower: { FansList: [{ Date: "bad date", UserName: "fan_one" }, { UserName: "fan_two" }] },
          Following: { Following: [{ UserName: "followed" }] },
        },
      }),
    ]);
    expect(parsed.records.map((r) => r.normalized)).toEqual(["fan_one", "fan_two"]);
    expect(parsed.records[0].timestamp).toBeNull();
  });

  it("a TikTok file without a follower list fails instead of importing nothing silently", () => {
    const parsed = parseFollowerFiles("tiktok", [file("user_data_tiktok.json", { Profile: { "Profile Info": {} } })]);
    expect(parsed.fileErrors[0].error).toMatch(/FansList/);
  });
});

describe("file-level failures", () => {
  it("malformed JSON fails that file and blocks the import", () => {
    const parsed = parseFollowerFiles("instagram", [
      file("followers_1.json", [igItem("ok_user")]),
      file("followers_2.json", '[{"string_list_data": [ {"value": "cut'),
    ]);
    expect(parsed.fileErrors).toEqual([{ name: "followers_2.json", error: expect.stringMatching(/JSON válido/) }]);
    expect(importBlocker(parsed)).toMatch(/followers_2\.json/);
    // The readable file is still reported (nothing silently discarded).
    expect(parsed.fileReports[0]).toMatchObject({ name: "followers_1.json", valid: 1 });
  });

  it("an empty import is blocked", () => {
    expect(importBlocker(parseFollowerFiles("instagram", [file("followers_1.json", [])]))).toMatch(/no contiene/);
    expect(parseFollowerFiles("instagram", [file("followers_1.json", "")]).fileErrors[0].error).toMatch(/vacío/);
  });

  it("only .json files are accepted", () => {
    expect(parseFollowerFiles("instagram", [file("followers.txt", [igItem("a_b")])]).fileErrors[0].error).toMatch(/\.json/);
  });

  it("a read error from the upload layer is reported as such", () => {
    const parsed = parseFollowerFiles("tiktok", [{ name: "big.json", size: 1, text: "", readError: "demasiado grande" }]);
    expect(parsed.fileErrors).toEqual([{ name: "big.json", error: "demasiado grande" }]);
  });

  it("a clean import has no blocker", () => {
    expect(importBlocker(parseFollowerFiles("instagram", [file("followers_1.json", [igItem("x_y")])]))).toBeNull();
  });
});

describe("platform separation", () => {
  it("the same handle parsed for Instagram and TikTok yields separate, platform-specific records", () => {
    const ig = parseFollowerFiles("instagram", [file("followers_1.json", [igItem("cristian_sol29")])]);
    const tt = parseFollowerFiles("tiktok", [file("u.json", { FansList: [{ UserName: "cristian_sol29" }] })]);
    expect(ig.platform).toBe("instagram");
    expect(tt.platform).toBe("tiktok");
    expect(ig.records[0].profileUrl).toContain("instagram.com");
    expect(tt.records[0].profileUrl).toContain("tiktok.com");
  });
});
