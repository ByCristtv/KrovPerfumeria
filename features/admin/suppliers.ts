import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { ADMIN_PAGE_SIZE } from "@/lib/pagination";
import { suggestMatches, type MatchSuggestion, type MatchableVariant } from "@/lib/suppliers/matching";

/**
 * Server-side reads for /admin/proveedores, through the request-bound client:
 * every supplier table is admin-only by RLS (20261130000100), so these reads
 * return nothing for anyone else even if this module were reached.
 *
 * The supplier tables are not in the generated Database type until
 * `pnpm update-types` runs after the migrations, so the client is used untyped
 * here. A read failure (typically: migrations not applied yet) degrades to
 * `migrationPending: true` instead of crashing the page.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Untyped = SupabaseClient<any, any, any>;

export interface SupplierRow {
  id: string;
  code: string;
  name: string;
  is_enabled: boolean;
  sync_enabled: boolean;
  shadow_mode: boolean;
  purchasing_enabled: boolean;
  sync_interval_minutes: number;
  max_snapshot_age_minutes: number;
  safety_buffer_units: number;
  max_units_per_product: number;
  min_catalog_rows: number;
  max_catalog_drop_pct: number;
  max_catalog_growth_pct: number;
  max_mapped_zeroed_pct: number;
  max_zero_share_increase_pts: number;
  max_reported_qty: number;
  max_invalid_row_pct: number;
  min_margin_pct: number | null;
  delivery_note: string | null;
  max_auth_failures: number;
  /** Absent until migration 20261201000100 is applied. */
  checkout_refresh_minutes?: number;
  consecutive_failures: number;
  auth_failure_count: number;
  sync_paused_reason: string | null;
  sync_paused_at: string | null;
  last_attempt_at: string | null;
  last_success_at: string | null;
  last_success_fetched_at: string | null;
  last_success_row_count: number | null;
  last_run_status: string | null;
  last_error_code: string | null;
}

export interface SupplierRunRow {
  id: string;
  trigger: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  http_status: number | null;
  error_code: string | null;
  error_message: string | null;
  rows_found: number | null;
  rows_valid: number | null;
  rows_invalid: number | null;
  duplicate_ids: number | null;
  products_added: number | null;
  products_changed: number | null;
  products_missing: number | null;
  mapped_affected: number | null;
  warnings: string[];
  quarantine_reasons: string[];
  applied: boolean;
  duration_ms: number | null;
  summary: Record<string, unknown>;
}

export interface SupplierAlertRow {
  alert_type: string;
  is_active: boolean;
  first_raised_at: string;
  last_raised_at: string;
  occurrences: number;
  last_detail: string | null;
}

export interface SessionStatus {
  has_session: boolean;
  created_at?: string;
  last_used_at?: string;
  expires_hint_at?: string | null;
}

export interface SupplierOverview {
  migrationPending: boolean;
  supplier: SupplierRow | null;
  session: SessionStatus | null;
  alerts: SupplierAlertRow[];
  counts: { listed: number; mapped: number; activeAllocations: number };
}

export interface CatalogLink {
  id: string;
  variant_id: string;
  selling_enabled: boolean;
  max_units: number | null;
  confirmed_at: string;
}

export interface KrovBottle extends MatchableVariant {
  sku: string;
  price: number;
  offer_price: number | null;
  is_on_offer: boolean;
  stock: number;
  is_active: boolean;
}

export interface CatalogRow {
  id: string;
  external_id: string;
  name: string;
  brand: string | null;
  presentation: string | null;
  size_ml: number | null;
  cost_price: number | null;
  reported_qty: number;
  is_listed: boolean;
  missing_runs: number;
  last_seen_at: string;
  last_changed_at: string | null;
  link: CatalogLink | null;
  mappedVariant: KrovBottle | null;
  suggestions: Array<MatchSuggestion & { variant: KrovBottle }>;
  /** Margin of the KROV charged price over the supplier cost, %, when both are known. */
  marginPct: number | null;
}

export type CatalogFilter = "unmapped" | "mapped" | "missing" | "all";

export interface AllocationRow {
  id: string;
  status: string;
  quantity: number;
  unit_price: number | null;
  reserved_at: string;
  confirmed_at: string | null;
  fulfilled_at: string | null;
  released_at: string | null;
  cancelled_at: string | null;
  release_reason: string | null;
  order: { id: string; order_number: number; order_status: string; payment_status: string } | null;
  supplier_product: { external_id: string; name: string; brand: string | null } | null;
  variant: { sku: string; size_ml: number; product: { name: string } | null } | null;
}

export interface Paged<T> {
  rows: T[];
  total: number;
  currentPage: number;
  totalPages: number;
}

async function db(): Promise<Untyped> {
  return (await createClient()) as unknown as Untyped;
}

function paging(page: number) {
  const current = Math.max(1, page);
  const from = (current - 1) * ADMIN_PAGE_SIZE;
  return { current, from, to: from + ADMIN_PAGE_SIZE - 1 };
}

function paged<T>(rows: T[], total: number, current: number): Paged<T> {
  return { rows, total, currentPage: current, totalPages: Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE)) };
}

export async function getSupplierOverview(code: string): Promise<SupplierOverview> {
  const client = await db();
  const empty: SupplierOverview = {
    migrationPending: true,
    supplier: null,
    session: null,
    alerts: [],
    counts: { listed: 0, mapped: 0, activeAllocations: 0 },
  };

  const { data: supplier, error } = await client.from("suppliers").select("*").eq("code", code).maybeSingle();
  if (error) return empty;
  if (!supplier) return { ...empty, migrationPending: false };

  const id = (supplier as SupplierRow).id;
  const [session, alerts, listed, mapped, allocations] = await Promise.all([
    client.rpc("admin_supplier_session_status", { p_supplier_id: id }),
    client.from("supplier_alerts").select("*").eq("supplier_id", id).eq("is_active", true).order("last_raised_at", { ascending: false }),
    client.from("supplier_products").select("id", { count: "exact", head: true }).eq("supplier_id", id).eq("is_listed", true),
    client.from("supplier_product_links").select("id", { count: "exact", head: true }).eq("supplier_id", id).is("removed_at", null),
    client.from("supplier_allocations").select("id", { count: "exact", head: true }).eq("supplier_id", id).in("status", ["reserved", "confirmed"]),
  ]);

  return {
    migrationPending: false,
    supplier: supplier as SupplierRow,
    session: (session.data as SessionStatus | null) ?? null,
    alerts: (alerts.data as SupplierAlertRow[] | null) ?? [],
    counts: { listed: listed.count ?? 0, mapped: mapped.count ?? 0, activeAllocations: allocations.count ?? 0 },
  };
}

export async function getSupplierRuns(supplierId: string, page: number): Promise<Paged<SupplierRunRow>> {
  const client = await db();
  const { current, from, to } = paging(page);
  const { data, count } = await client
    .from("supplier_sync_runs")
    .select("*", { count: "exact" })
    .eq("supplier_id", supplierId)
    .order("started_at", { ascending: false })
    .range(from, to);
  return paged((data as SupplierRunRow[] | null) ?? [], count ?? 0, current);
}

/** Active KROV bottles and sets (admins see inactive ones too), for mapping. */
export async function getKrovBottles(): Promise<KrovBottle[]> {
  const client = await db();
  const { data } = await client
    .from("product_variants")
    .select("id, sku, size_ml, product_type, price, offer_price, is_on_offer, stock, is_active, product:products!product_variants_product_id_fkey ( name, brands ( name ) )")
    .in("product_type", ["full_size", "set"])
    .order("sku")
    .limit(5000);
  type Row = {
    id: string;
    sku: string;
    size_ml: number;
    product_type: string;
    price: number;
    offer_price: number | null;
    is_on_offer: boolean;
    stock: number;
    is_active: boolean;
    product: { name: string; brands: { name: string } | null } | null;
  };
  return ((data as Row[] | null) ?? []).map((r) => ({
    variant_id: r.id,
    sku: r.sku,
    size_ml: Number(r.size_ml),
    product_type: r.product_type,
    price: Number(r.price),
    offer_price: r.offer_price === null ? null : Number(r.offer_price),
    is_on_offer: r.is_on_offer,
    stock: r.stock,
    is_active: r.is_active,
    product_name: r.product?.name ?? r.sku,
    brand_name: r.product?.brands?.name ?? null,
  }));
}

export function chargedPrice(v: Pick<KrovBottle, "price" | "offer_price" | "is_on_offer">): number {
  return v.is_on_offer && v.offer_price !== null ? v.offer_price : v.price;
}

export function marginPct(price: number, cost: number | null): number | null {
  if (cost === null || cost <= 0 || !(price > 0)) return null;
  return Math.round(((price - cost) / cost) * 1000) / 10;
}

export async function getSupplierCatalogPage(
  supplierId: string,
  opts: { page: number; filter: CatalogFilter; search?: string },
  bottles: readonly KrovBottle[]
): Promise<Paged<CatalogRow>> {
  const client = await db();
  const { current, from, to } = paging(opts.page);

  const { data: linkData } = await client
    .from("supplier_product_links")
    .select("id, supplier_product_id, variant_id, selling_enabled, max_units, confirmed_at")
    .eq("supplier_id", supplierId)
    .is("removed_at", null);
  const links = new Map(
    ((linkData as Array<CatalogLink & { supplier_product_id: string }> | null) ?? []).map((l) => [l.supplier_product_id, l])
  );
  const linkedIds = [...links.keys()];

  let query = client
    .from("supplier_products")
    .select("id, external_id, name, brand, presentation, size_ml, cost_price, reported_qty, is_listed, missing_runs, last_seen_at, last_changed_at", { count: "exact" })
    .eq("supplier_id", supplierId);

  if (opts.filter === "mapped") {
    query = linkedIds.length ? query.in("id", linkedIds) : query.in("id", ["00000000-0000-0000-0000-000000000000"]);
  } else if (opts.filter === "unmapped") {
    query = query.eq("is_listed", true);
    if (linkedIds.length) query = query.not("id", "in", `(${linkedIds.join(",")})`);
  } else if (opts.filter === "missing") {
    query = query.eq("is_listed", false);
  }
  const search = opts.search?.trim();
  if (search) {
    const safe = search.replace(/[%,()]/g, " ");
    query = query.or(`name.ilike.%${safe}%,brand.ilike.%${safe}%,external_id.ilike.%${safe}%`);
  }

  const { data, count } = await query.order("brand", { ascending: true }).order("name", { ascending: true }).range(from, to);

  type Raw = Omit<CatalogRow, "link" | "mappedVariant" | "suggestions" | "marginPct">;
  const byVariant = new Map(bottles.map((b) => [b.variant_id, b]));
  const mappedVariantIds = new Set([...links.values()].map((l) => l.variant_id));

  const rows: CatalogRow[] = ((data as Raw[] | null) ?? []).map((r) => {
    const link = links.get(r.id) ?? null;
    const mappedVariant = link ? byVariant.get(link.variant_id) ?? null : null;
    const sizeMl = r.size_ml === null ? null : Number(r.size_ml);
    const cost = r.cost_price === null ? null : Number(r.cost_price);
    const suggestions = link
      ? []
      : suggestMatches(
          { name: r.name, brand: r.brand, size_ml: sizeMl },
          bottles.filter((b) => !mappedVariantIds.has(b.variant_id))
        ).flatMap((s) => {
          const variant = byVariant.get(s.variant_id);
          return variant ? [{ ...s, variant }] : [];
        });
    return {
      ...r,
      size_ml: sizeMl,
      cost_price: cost,
      link,
      mappedVariant,
      suggestions,
      marginPct: mappedVariant ? marginPct(chargedPrice(mappedVariant), cost) : null,
    };
  });

  return paged(rows, count ?? 0, current);
}

export async function getSupplierAllocations(supplierId: string, page: number): Promise<Paged<AllocationRow>> {
  const client = await db();
  const { current, from, to } = paging(page);
  const { data, count } = await client
    .from("supplier_allocations")
    .select(
      "id, status, quantity, unit_price, reserved_at, confirmed_at, fulfilled_at, released_at, cancelled_at, release_reason, " +
        "order:orders ( id, order_number, order_status, payment_status ), " +
        "supplier_product:supplier_products ( external_id, name, brand ), " +
        "variant:product_variants ( sku, size_ml, product:products!product_variants_product_id_fkey ( name ) )",
      { count: "exact" }
    )
    .eq("supplier_id", supplierId)
    .order("reserved_at", { ascending: false })
    .range(from, to);
  return paged((data as unknown as AllocationRow[] | null) ?? [], count ?? 0, current);
}
