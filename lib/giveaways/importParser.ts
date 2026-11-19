import type { ImportFileReport, ImportIssue, SocialPlatform } from "./types";

/**
 * Instagram / TikTok follower export parser — pure, server-authoritative.
 *
 * Runs on the server (app/api/admin/giveaways/[id]/imports) over the files an
 * admin uploaded. It never discards data silently: every file gets a report,
 * every rejected record is counted (and the first ones are listed), and a file
 * whose STRUCTURE is not recognised fails as a whole — an import containing
 * such a file cannot be applied, so a malformed export can never shrink the
 * active snapshot.
 *
 * SUPPORTED STRUCTURES (verified against the official "Download your
 * information" exports; anything else is reported as unsupported):
 *
 *   Instagram  connections/followers_and_following/followers_N.json
 *              [ { "title": "", "string_list_data": [ { "href", "value", "timestamp" } ] }, … ]
 *              also a single such item, and { "relationships_followers": [ …items ] }.
 *              The username is `value`, else the item `title`, else the last
 *              path segment of `href` (newer exports moved it around).
 *              Files of OTHER lists ("relationships_following",
 *              "relationships_close_friends", …) are rejected by name: importing
 *              the accounts KROV follows instead of its followers would be a
 *              silent, serious mistake.
 *
 *   TikTok     user_data_tiktok.json (or an extract of it)
 *              { "Activity": { "Follower List": { "FansList": [ { "Date", "UserName" } ] } } }
 *              { "Your Activity": { "Follower": { "FansList": [ … ] } } }
 *              or a bare { "FansList": [ … ] }. Only FansList (followers) is
 *              read — never "Following".
 *
 * IDENTITY: one record per normalized username per import (first occurrence
 * wins; later ones are counted as duplicates). Normalization = NFKC, trim,
 * strip a leading "@", lower-case. Never linked across platforms.
 */

export const MAX_FILES_PER_IMPORT = 10;
/** Decompressed bytes per file (a TikTok export holds far more than followers). */
export const MAX_FILE_BYTES = 40 * 1024 * 1024;
/** Unique records per import — mirrors the SQL CHECK on expected_records. */
export const MAX_RECORDS_PER_IMPORT = 200_000;
/** How many rejected records are listed (all are counted). */
export const MAX_LISTED_ISSUES = 50;

const USERNAME_RE = /^[a-z0-9._]{1,30}$/;

export interface ImportFileInput {
  name: string;
  size: number;
  text: string;
  /** Set when the bytes could not even be read (too large, bad compression). */
  readError?: string;
}

/** A follower, normalized, as stored by admin_append_giveaway_import_records. */
export interface NormalizedFollower {
  /** Stable per-platform identity. */
  normalized: string;
  /** As exported (case kept), only when it still lower-cases to `normalized`. */
  display: string;
  profileUrl: string | null;
  /** ISO 8601, or null when the export carried none / an invalid one. */
  timestamp: string | null;
}

export interface ParsedImport {
  platform: SocialPlatform;
  records: NormalizedFollower[];
  fileReports: ImportFileReport[];
  issues: ImportIssue[];
  totals: {
    total: number;
    valid: number;
    invalid: number;
    duplicates: number;
    unique: number;
  };
  /** Files that could not be read at all. Non-empty = the import cannot be applied. */
  fileErrors: { name: string; error: string }[];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isObject(value: unknown): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** NFKC + trim + no leading "@" + lower-case. */
export function normalizeUsername(raw: string): string {
  return raw.normalize("NFKC").trim().replace(/^@+/, "").toLowerCase();
}

/** Why a raw username is unusable, or null when it is valid. */
export function usernameProblem(normalized: string): string | null {
  if (normalized.length === 0) return "usuario vacío";
  if (normalized.length > 30) return "usuario de más de 30 caracteres";
  if (!USERNAME_RE.test(normalized)) return "caracteres no permitidos en el usuario";
  return null;
}

function displayFor(raw: string, normalized: string): string {
  const display = raw.normalize("NFKC").trim().replace(/^@+/, "");
  return display.toLowerCase() === normalized ? display : normalized;
}

function isoFromEpochSeconds(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  // Instagram uses seconds; a value this large can only be milliseconds.
  const ms = value > 1e12 ? value : value * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** TikTok "YYYY-MM-DD HH:mm:ss", in UTC. */
function isoFromTikTokDate(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return Number.isNaN(date.getTime()) || date.getUTCMonth() !== mo - 1 ? null : date.toISOString();
}

function instagramProfileUrl(href: unknown, normalized: string): string | null {
  if (typeof href === "string" && /^https:\/\/(www\.)?instagram\.com\//i.test(href) && href.length <= 300) {
    return href;
  }
  return `https://www.instagram.com/${normalized}`;
}

function lastPathSegment(href: unknown): string | null {
  if (typeof href !== "string") return null;
  try {
    const url = new URL(href);
    const segments = url.pathname.split("/").filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : null;
  } catch {
    return null;
  }
}

/** A raw candidate extracted from a file, before validation. */
interface RawCandidate {
  username: unknown;
  href?: unknown;
  timestamp: string | null;
}

type Extraction = { ok: true; candidates: RawCandidate[] } | { ok: false; error: string };

// ── Instagram ────────────────────────────────────────────────────────────────

function instagramItemCandidates(item: unknown): RawCandidate[] | null {
  if (!isObject(item) || !Array.isArray(item.string_list_data)) return null;
  const title = typeof item.title === "string" && item.title.trim() ? item.title : null;
  return item.string_list_data.map((entry) => {
    if (!isObject(entry)) return { username: undefined, timestamp: null };
    const value = typeof entry.value === "string" && entry.value.trim() ? entry.value : null;
    return {
      username: value ?? title ?? lastPathSegment(entry.href),
      href: entry.href,
      timestamp: isoFromEpochSeconds(entry.timestamp),
    };
  });
}

function extractInstagram(root: unknown): Extraction {
  let items: unknown[] | null = null;

  if (Array.isArray(root)) {
    items = root;
  } else if (isObject(root)) {
    const relationshipKeys = Object.keys(root).filter((key) => key.startsWith("relationships_"));
    const foreign = relationshipKeys.filter((key) => key !== "relationships_followers");
    if (foreign.length > 0) {
      return {
        ok: false,
        error: `El archivo contiene «${foreign[0]}», no la lista de seguidores. Usa los archivos followers_*.json.`,
      };
    }
    if (Array.isArray(root.relationships_followers)) items = root.relationships_followers;
    else if (Array.isArray(root.string_list_data)) items = [root];
  }

  if (!items) {
    return { ok: false, error: "Estructura de Instagram no reconocida (se esperaba una lista con string_list_data)." };
  }

  const candidates: RawCandidate[] = [];
  let recognised = 0;
  for (const item of items) {
    const fromItem = instagramItemCandidates(item);
    if (fromItem) {
      recognised++;
      candidates.push(...fromItem);
    } else {
      candidates.push({ username: undefined, timestamp: null });
    }
  }
  if (items.length > 0 && recognised === 0) {
    return { ok: false, error: "Ningún elemento del archivo tiene el formato de seguidor de Instagram." };
  }
  return { ok: true, candidates };
}

// ── TikTok ───────────────────────────────────────────────────────────────────

const TIKTOK_FOLLOWER_PATHS: readonly (readonly string[])[] = [
  ["Activity", "Follower List", "FansList"],
  ["Your Activity", "Follower", "FansList"],
  ["Your Activity", "Follower List", "FansList"],
  ["Activity", "Follower", "FansList"],
  ["Follower List", "FansList"],
  ["Follower", "FansList"],
  ["FansList"],
];

function readPath(root: unknown, path: readonly string[]): unknown {
  let node: unknown = root;
  for (const key of path) {
    if (!isObject(node)) return undefined;
    node = node[key];
  }
  return node;
}

function extractTikTok(root: unknown): Extraction {
  let list: unknown = undefined;
  for (const path of TIKTOK_FOLLOWER_PATHS) {
    const found = readPath(root, path);
    if (found !== undefined && found !== null) {
      list = found;
      break;
    }
  }

  if (list === undefined) {
    return {
      ok: false,
      error: "No se encontró la lista de seguidores de TikTok (FansList) en el archivo.",
    };
  }
  if (!Array.isArray(list)) {
    return { ok: false, error: "La lista de seguidores de TikTok (FansList) no tiene el formato esperado." };
  }

  return {
    ok: true,
    candidates: list.map((entry) => {
      if (!isObject(entry)) return { username: undefined, timestamp: null };
      const username = entry.UserName ?? entry.userName ?? entry.username ?? entry.Username;
      return { username, timestamp: isoFromTikTokDate(entry.Date ?? entry.date) };
    }),
  };
}

// ── Entry point ──────────────────────────────────────────────────────────────

function safeSnippet(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // Admin-only report; still keep it short and printable. (Char codes, not a
  // control-character regex: bundlers have emitted such literals raw before.)
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) out += ch;
    if (out.length >= 40) break;
  }
  return out;
}

/**
 * Parse the files of ONE import operation (one platform, several files).
 * Pure: no I/O, no clock.
 */
export function parseFollowerFiles(platform: SocialPlatform, files: readonly ImportFileInput[]): ParsedImport {
  const records: NormalizedFollower[] = [];
  const seen = new Set<string>();
  const fileReports: ImportFileReport[] = [];
  const issues: ImportIssue[] = [];
  const fileErrors: { name: string; error: string }[] = [];
  const totals = { total: 0, valid: 0, invalid: 0, duplicates: 0, unique: 0 };

  const fail = (file: ImportFileInput, error: string) => {
    fileErrors.push({ name: file.name, error });
    fileReports.push({ name: file.name, size: file.size, records: 0, valid: 0, invalid: 0, duplicates: 0, error });
  };

  for (const file of files) {
    if (file.readError) {
      fail(file, file.readError);
      continue;
    }
    if (!/\.json$/i.test(file.name)) {
      fail(file, "Solo se aceptan archivos .json.");
      continue;
    }
    if (file.text.length === 0) {
      fail(file, "El archivo está vacío.");
      continue;
    }

    let root: unknown;
    try {
      root = JSON.parse(file.text);
    } catch {
      fail(file, "El archivo no es un JSON válido (puede estar dañado o incompleto).");
      continue;
    }

    const extraction = platform === "instagram" ? extractInstagram(root) : extractTikTok(root);
    if (!extraction.ok) {
      fail(file, extraction.error);
      continue;
    }

    const report: ImportFileReport = {
      name: file.name,
      size: file.size,
      records: extraction.candidates.length,
      valid: 0,
      invalid: 0,
      duplicates: 0,
      error: null,
    };

    extraction.candidates.forEach((candidate, index) => {
      totals.total++;
      if (typeof candidate.username !== "string") {
        report.invalid++;
        totals.invalid++;
        if (issues.length < MAX_LISTED_ISSUES) {
          issues.push({ file: file.name, index, reason: "registro sin nombre de usuario" });
        }
        return;
      }

      const normalized = normalizeUsername(candidate.username);
      const problem = usernameProblem(normalized);
      if (problem) {
        report.invalid++;
        totals.invalid++;
        if (issues.length < MAX_LISTED_ISSUES) {
          issues.push({ file: file.name, index, reason: problem, value: safeSnippet(candidate.username) });
        }
        return;
      }

      report.valid++;
      totals.valid++;
      if (seen.has(normalized)) {
        report.duplicates++;
        totals.duplicates++;
        return;
      }
      seen.add(normalized);
      records.push({
        normalized,
        display: displayFor(candidate.username, normalized),
        profileUrl:
          platform === "instagram"
            ? instagramProfileUrl(candidate.href, normalized)
            : `https://www.tiktok.com/@${normalized}`,
        timestamp: candidate.timestamp,
      });
    });

    fileReports.push(report);
  }

  totals.unique = records.length;
  return { platform, records, fileReports, issues, totals, fileErrors };
}

/** Why the parsed import cannot be staged as a preview, or null. */
export function importBlocker(parsed: ParsedImport): string | null {
  if (parsed.fileErrors.length > 0) {
    return parsed.fileErrors.length === 1
      ? `«${parsed.fileErrors[0].name}»: ${parsed.fileErrors[0].error}`
      : `${parsed.fileErrors.length} archivos no se pudieron leer.`;
  }
  if (parsed.records.length === 0) return "La importación no contiene seguidores válidos.";
  if (parsed.records.length > MAX_RECORDS_PER_IMPORT) {
    return `La importación supera el máximo de ${MAX_RECORDS_PER_IMPORT.toLocaleString("es-CR")} seguidores.`;
  }
  return null;
}
