/**
 * Supplier inventory integration — shared contracts.
 *
 * The integration is split so the SUPPLIER-SPECIFIC part (how to reach a portal
 * and read its catalog) can be replaced without touching KROV's inventory,
 * cart, checkout or order logic:
 *
 *   SupplierCatalogSource   supplier-specific: fetch + parse (lib/suppliers/eclipse)
 *   validateSnapshot        supplier-agnostic: is this catalog safe to apply?
 *   runSupplierSync         supplier-agnostic orchestration (lease, apply, alerts)
 *   SupplierSyncStore       the database contract (RPCs of 20261130000200)
 *
 * Everything KROV's storefront knows about supplier stock comes from the
 * database (get_supplier_offers), never from this module.
 */

/** One catalog row, normalized, as it is sent to apply_supplier_snapshot. */
export interface SupplierCatalogItem {
  /** The supplier's own identifier, preserved verbatim (trimmed). */
  external_id: string;
  name: string;
  brand: string | null;
  /** Presentation as the supplier writes it ("100ml"). */
  presentation: string | null;
  /** Parsed from the presentation; null when it is not a plain ml amount. */
  size_ml: number | null;
  image_url: string | null;
  gender: string | null;
  release_year: number | null;
  category_group: string | null;
  /** The supplier's wholesale price (KROV's cost). Admin-only, never public. */
  cost_price: number | null;
  /**
   * The supplier-reported quantity. Its exact meaning (stock vs. a per-account
   * purchase limit) is NOT verified, so KROV treats it conservatively: it is
   * only an upper bound, reduced by a safety buffer and capped, never sold 1:1.
   */
  reported_qty: number;
}

export type ParseIssueCode =
  | "missing_id"
  | "invalid_id"
  | "missing_name"
  | "missing_quantity"
  | "invalid_quantity"
  | "quantity_too_large"
  | "invalid_price"
  | "malformed_row";

export interface ParseIssue {
  /** 1-based position of the row in the page. */
  row: number;
  external_id: string | null;
  code: ParseIssueCode;
}

/** Signals about the page itself, independent of its rows. */
export interface PageSignals {
  /** The page shows the login form (session missing or expired). */
  loginForm: boolean;
  /** A bot challenge / interstitial (Cloudflare or similar) is shown. */
  challenge: boolean;
  /** The document ends properly (`</html>`); false suggests a truncated body. */
  complete: boolean;
  /** Marker raw-text occurrences of the row class, to detect unparsed rows. */
  rowMarkerCount: number;
  /** Byte length of the HTML. */
  bytes: number;
}

export interface ParsedCatalog {
  items: SupplierCatalogItem[];
  issues: ParseIssue[];
  /** Rows recognized as catalog rows (valid + invalid). */
  rowsFound: number;
  /** External ids that appear more than once (each listed once). */
  duplicateIds: string[];
  signals: PageSignals;
  /**
   * Structure report for discovery / dry runs: which data-* attributes the rows
   * carry and how often, plus the quantity distribution. Contains NO names, ids
   * or prices, so it is safe to store and show.
   */
  structure: CatalogStructure;
}

export interface CatalogStructure {
  attributeCoverage: Record<string, number>;
  quantity: {
    zero: number;
    min: number | null;
    max: number | null;
    distinctValues: number;
    /** Counts per bucket: "0", "1", "2-5", "6-10", "11-50", "51+". */
    buckets: Record<string, number>;
  };
  sizesParsed: number;
  pricesParsed: number;
}

/** What the database returns from begin_supplier_sync when a run starts. */
export interface SyncConfig {
  min_catalog_rows: number;
  max_catalog_drop_pct: number;
  max_catalog_growth_pct: number;
  max_mapped_zeroed_pct: number;
  max_zero_share_increase_pts: number;
  max_reported_qty: number;
  max_invalid_row_pct: number;
  max_snapshot_age_minutes: number;
}

export interface PreviousSnapshotItem {
  external_id: string;
  qty: number;
  mapped: boolean;
}

export interface PreviousSnapshot {
  row_count: number | null;
  items: PreviousSnapshotItem[];
}

export type SyncTrigger = "cron" | "manual" | "dry_run" | "checkout";

export type BeginSyncResult =
  | {
      started: true;
      run_id: string;
      supplier_id: string;
      trigger: SyncTrigger;
      config: SyncConfig;
      previous: PreviousSnapshot;
    }
  | {
      started: false;
      reason:
        | "unknown_supplier"
        | "disabled"
        | "sync_disabled"
        | "paused"
        | "already_running"
        | "not_due"
        | "rate_limited"
        /** checkout only: supplier selling is not live, a sync would not help. */
        | "not_selling"
        /** checkout only: the applied catalog is recent enough already. */
        | "fresh";
      paused_reason?: string;
    };

export type QuarantineReason =
  | "duplicate_ids"
  | "empty_catalog"
  | "invalid_rows"
  | "catalog_too_small"
  | "catalog_shrank"
  | "catalog_grew"
  | "zero_share_jump"
  | "mapped_mass_zero";

/** Outcome of a fetch attempt, before any parsing. */
export type FetchOutcome =
  | {
      kind: "ok";
      html: string;
      httpStatus: number;
      /** True when the stored session was accepted (no login this run). */
      sessionReused: boolean;
      /** The session to store for the next run (null = nothing to store). */
      session: StoredSession | null;
    }
  | {
      kind: "auth_failed" | "blocked" | "network" | "unexpected" | "not_configured";
      httpStatus?: number;
      /** Sanitized, credential-free description. */
      detail: string;
      /** The stored session was rejected and must be discarded. */
      discardSession?: boolean;
    };

/** A portal session as KROV keeps it: cookie pairs and the earliest expiry. */
export interface StoredSession {
  cookies: Record<string, string>;
  expiresAt: string | null;
}

/** The supplier-specific half of the integration. */
export interface SupplierCatalogSource {
  /** suppliers.code */
  code: string;
  parserVersion: string;
  fetchCatalog(input: { session: StoredSession | null }): Promise<FetchOutcome>;
  parseCatalog(html: string, opts: { maxReportedQty: number }): ParsedCatalog;
}
