import Link from "next/link";
import AdminContainer from "@/components/admin/ui/AdminContainer";
import AdminPageHeader from "@/components/admin/ui/AdminPageHeader";
import Pagination from "@/components/admin/ui/Pagination";
import SupplierSyncControls from "@/components/admin/suppliers/SupplierSyncControls";
import SupplierSettingsForm from "@/components/admin/suppliers/SupplierSettingsForm";
import SupplierCatalogTable, {
  type CatalogTableRow,
  type PickerBottle,
} from "@/components/admin/suppliers/SupplierCatalogTable";
import SupplierRunsTable from "@/components/admin/suppliers/SupplierRunsTable";
import SupplierAllocationsTable, {
  type AllocationTableRow,
} from "@/components/admin/suppliers/SupplierAllocationsTable";
import {
  getKrovBottles,
  getSupplierAllocations,
  getSupplierCatalogPage,
  getSupplierOverview,
  getSupplierRuns,
  type CatalogFilter,
  type KrovBottle,
} from "@/features/admin/suppliers";
import { ECLIPSE_SUPPLIER_CODE } from "@/lib/suppliers/eclipse";
import { ALERT_LABEL, formatAgo, formatCR, HEALTH_LABEL, reasonLabel, supplierHealth } from "@/lib/suppliers/labels";
import { firstParam, parsePage, parseSearch, type RawSearchParams } from "@/lib/pagination";
import { liveFetchGate } from "@/lib/suppliers/env";

/**
 * Admin -> Proveedores (Eclipse).
 *
 * Authorization: proxy.ts keeps non-admins off /admin/*, every read below is
 * admin-only by RLS, and every write is a server action that re-checks the role
 * before calling an is_admin()-gated RPC.
 *
 * URL-driven like the other admin lists: ?tab=, ?page=, ?f= (catalog filter),
 * ?q= (catalog search). Next.js 16: searchParams is async.
 */

// A manual sync runs inside a server action on this page.
export const maxDuration = 60;

const TABS = [
  { key: "resumen", label: "Resumen" },
  { key: "catalogo", label: "Catálogo y enlaces" },
  { key: "reservas", label: "Reservas" },
  { key: "historial", label: "Historial" },
  { key: "ajustes", label: "Ajustes" },
] as const;
type Tab = (typeof TABS)[number]["key"];

const FILTERS: Array<{ key: CatalogFilter; label: string }> = [
  { key: "unmapped", label: "Sin enlace" },
  { key: "mapped", label: "Ligados" },
  { key: "missing", label: "Ya no listados" },
  { key: "all", label: "Todos" },
];

function toPicker(b: KrovBottle): PickerBottle {
  return {
    variant_id: b.variant_id,
    sku: b.sku,
    product_name: b.product_name,
    brand_name: b.brand_name,
    size_ml: b.size_ml,
    is_active: b.is_active,
  };
}

interface PageProps {
  searchParams: Promise<RawSearchParams>;
}

export default async function AdminSuppliersPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const tabParam = firstParam(sp.tab);
  const tab: Tab = (TABS.find((t) => t.key === tabParam)?.key ?? "resumen") as Tab;
  const page = parsePage(sp);

  const overview = await getSupplierOverview(ECLIPSE_SUPPLIER_CODE);
  const supplier = overview.supplier;
  const gate = liveFetchGate();

  if (overview.migrationPending || !supplier) {
    return (
      <AdminContainer>
        <AdminPageHeader eyebrow="Inventario" title="Proveedores" />
        <p className="border border-amber-500/40 bg-amber-500/10 px-4 py-4 text-sm text-amber-200">
          {overview.migrationPending
            ? "Falta aplicar las migraciones de proveedores (20261130000100 a 20261130000400) en esta base de datos."
            : "El proveedor Eclipse no existe en esta base de datos."}
        </p>
      </AdminContainer>
    );
  }

  const health = supplierHealth(supplier);
  const tabHref = (key: Tab) => `/admin/proveedores?tab=${key}`;

  return (
    <AdminContainer>
      <AdminPageHeader
        eyebrow="Inventario"
        title="Proveedores"
        description="Sincronización del inventario de Eclipse Perfumes, enlaces con productos KROV y reservas con stock del proveedor."
        actions={
          <SupplierSyncControls
            supplierId={supplier.id}
            paused={supplier.sync_paused_reason}
            hasSession={!!overview.session?.has_session}
            syncEnabled={supplier.is_enabled && supplier.sync_enabled}
          />
        }
      />

      <nav aria-label="Secciones" className="mb-6 flex flex-wrap gap-1 border-b border-krov-smoke">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={tabHref(t.key)}
            aria-current={tab === t.key ? "page" : undefined}
            className={`px-3 py-2 text-[11px] uppercase tracking-[0.16em] ${
              tab === t.key ? "border-b-2 border-krov-blood text-krov-bone" : "text-krov-ash hover:text-krov-bone"
            }`}
          >
            {t.label}
          </Link>
        ))}
      </nav>

      {tab === "resumen" && (
        <div className="space-y-6">
          {!gate.allowed && (
            <p className="border border-krov-smoke bg-krov-coal px-4 py-3 text-xs text-krov-ash">
              Este entorno no se conecta con el proveedor (
              {gate.reason === "preview_deployment" ? "despliegue de vista previa" : "SUPPLIER_SYNC_LIVE_FETCH no está activo"}
              ). La sincronización y las pruebas no harán solicitudes al portal.
            </p>
          )}
          {supplier.sync_paused_reason && (
            <p className="border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
              Sincronización en pausa: {reasonLabel(supplier.sync_paused_reason)} ({formatCR(supplier.sync_paused_at)}).
              No se reintenta sola.
            </p>
          )}
          {overview.alerts.length > 0 && (
            <ul className="space-y-1 border border-red-500/30 bg-red-500/5 px-4 py-3 text-sm text-red-200">
              {overview.alerts.map((a) => (
                <li key={a.alert_type}>
                  {ALERT_LABEL[a.alert_type] ?? a.alert_type} · {a.occurrences}× · desde {formatCR(a.first_raised_at)}
                  {a.last_detail && <span className="text-red-300/80"> — {a.last_detail}</span>}
                </li>
              ))}
            </ul>
          )}

          <dl className="grid grid-cols-1 gap-px border border-krov-smoke bg-krov-smoke sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Estado">
              <span className={HEALTH_LABEL[health].className}>{HEALTH_LABEL[health].text}</span>
            </Stat>
            <Stat label="Venta con stock del proveedor">
              {supplier.is_enabled && supplier.purchasing_enabled && !supplier.shadow_mode ? (
                <span className="text-emerald-300">Activa</span>
              ) : (
                <span className="text-krov-ash">{supplier.shadow_mode ? "Modo sombra" : "Desactivada"}</span>
              )}
            </Stat>
            <Stat label="Última sincronización correcta">
              {formatCR(supplier.last_success_at)}
              <span className="block text-[11px] text-krov-ash">{formatAgo(supplier.last_success_fetched_at)}</span>
            </Stat>
            <Stat label="Último intento">
              {formatCR(supplier.last_attempt_at)}
              <span className="block text-[11px] text-krov-ash">
                {supplier.last_run_status ?? "—"}
                {supplier.last_error_code ? ` · ${reasonLabel(supplier.last_error_code)}` : ""}
              </span>
            </Stat>
            <Stat label="Productos del proveedor">{overview.counts.listed}</Stat>
            <Stat label="Ligados a KROV">{overview.counts.mapped}</Stat>
            <Stat label="Reservas activas">{overview.counts.activeAllocations}</Stat>
            <Stat label="Sesión del portal">
              {overview.session?.has_session ? (
                <>
                  Guardada
                  <span className="block text-[11px] text-krov-ash">
                    usada {formatAgo(overview.session.last_used_at)}
                    {overview.session.expires_hint_at ? ` · vence ${formatCR(overview.session.expires_hint_at)}` : ""}
                  </span>
                </>
              ) : (
                <span className="text-krov-ash">Sin sesión</span>
              )}
            </Stat>
          </dl>

          <p className="text-xs leading-relaxed text-krov-ash">
            Cadencia {supplier.sync_interval_minutes} min · antigüedad máxima {supplier.max_snapshot_age_minutes} min · margen de
            seguridad {supplier.safety_buffer_units} ud. · tope {supplier.max_units_per_product} uds. por producto · fallos
            consecutivos {supplier.consecutive_failures}. La cantidad que informa el proveedor (data-max) se trata solo como un
            máximo: nunca se vende 1 a 1 ni se suma al stock propio.
          </p>
        </div>
      )}

      {tab === "catalogo" && <CatalogTab supplierId={supplier.id} sp={sp} page={page} minMarginPct={supplier.min_margin_pct} />}

      {tab === "reservas" && <AllocationsTab supplierId={supplier.id} page={page} />}

      {tab === "historial" && <RunsTab supplierId={supplier.id} page={page} />}

      {tab === "ajustes" && <SupplierSettingsForm supplier={supplier} />}
    </AdminContainer>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="bg-krov-void px-4 py-3">
      <dt className="text-[10px] uppercase tracking-[0.2em] text-krov-ash">{label}</dt>
      <dd className="mt-1 text-sm text-krov-bone">{children}</dd>
    </div>
  );
}

async function CatalogTab({
  supplierId,
  sp,
  page,
  minMarginPct,
}: {
  supplierId: string;
  sp: RawSearchParams;
  page: number;
  minMarginPct: number | null;
}) {
  const fParam = firstParam(sp.f);
  const filter: CatalogFilter = (FILTERS.find((f) => f.key === fParam)?.key ?? "unmapped") as CatalogFilter;
  const search = parseSearch(sp);
  const bottles = await getKrovBottles();
  const result = await getSupplierCatalogPage(supplierId, { page, filter, search }, bottles);

  const rows: CatalogTableRow[] = result.rows.map((r) => ({
    id: r.id,
    external_id: r.external_id,
    name: r.name,
    brand: r.brand,
    presentation: r.presentation,
    size_ml: r.size_ml,
    cost_price: r.cost_price,
    reported_qty: r.reported_qty,
    is_listed: r.is_listed,
    missing_runs: r.missing_runs,
    lastSeen: formatCR(r.last_seen_at),
    link: r.link ? { id: r.link.id, selling_enabled: r.link.selling_enabled, max_units: r.link.max_units } : null,
    mapped: r.mappedVariant ? toPicker(r.mappedVariant) : null,
    marginPct: r.marginPct,
    suggestions: r.suggestions.map((s) => ({ variant_id: s.variant_id, score: s.score, ambiguous: s.ambiguous, bottle: toPicker(s.variant) })),
  }));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1">
          {FILTERS.map((f) => (
            <Link
              key={f.key}
              href={`/admin/proveedores?tab=catalogo&f=${f.key}${search ? `&q=${encodeURIComponent(search)}` : ""}`}
              className={`border px-2.5 py-1 text-[11px] uppercase tracking-wide ${
                filter === f.key ? "border-krov-blood text-krov-bone" : "border-krov-smoke text-krov-ash hover:text-krov-bone"
              }`}
            >
              {f.label}
            </Link>
          ))}
        </div>
        <form action="/admin/proveedores" className="flex gap-2">
          <input type="hidden" name="tab" value="catalogo" />
          <input type="hidden" name="f" value={filter} />
          <input
            name="q"
            defaultValue={search ?? ""}
            placeholder="Buscar nombre, marca o ID"
            className="border border-krov-smoke bg-krov-void px-2.5 py-1.5 text-sm text-krov-bone"
          />
          <button className="border border-krov-smoke px-3 py-1.5 text-[11px] uppercase tracking-wide text-krov-bone hover:bg-krov-graphite">
            Buscar
          </button>
        </form>
      </div>
      <p className="text-xs text-krov-ash">
        Las sugerencias se calculan por marca, tamaño y nombre, y nunca se aplican solas: cada enlace se confirma a mano.
        Los costos del proveedor solo se ven en este panel.
      </p>
      <SupplierCatalogTable rows={rows} bottles={bottles.map(toPicker)} minMarginPct={minMarginPct} />
      <p className="text-xs text-krov-ash">{result.total} productos</p>
      <Pagination currentPage={result.currentPage} totalPages={result.totalPages} label="Paginación del catálogo" />
    </div>
  );
}

async function AllocationsTab({ supplierId, page }: { supplierId: string; page: number }) {
  const result = await getSupplierAllocations(supplierId, page);
  const rows: AllocationTableRow[] = result.rows.map((a) => ({
    id: a.id,
    status: a.status,
    quantity: a.quantity,
    unitPrice: a.unit_price === null ? null : Number(a.unit_price),
    reservedAt: formatCR(a.reserved_at),
    lastChange: formatCR(a.cancelled_at ?? a.released_at ?? a.fulfilled_at ?? a.confirmed_at ?? a.reserved_at),
    releaseReason: a.release_reason,
    orderId: a.order?.id ?? null,
    orderNumber: a.order?.order_number ?? null,
    orderStatus: a.order?.order_status ?? null,
    paymentStatus: a.order?.payment_status ?? null,
    product: a.variant ? `${a.variant.product?.name ?? a.variant.sku} · ${a.variant.size_ml} ml` : "—",
    supplierProduct: a.supplier_product ? `${a.supplier_product.name} (${a.supplier_product.external_id})` : "—",
  }));
  return (
    <div className="space-y-4">
      <p className="text-xs text-krov-ash">
        Unidades vendidas con stock del proveedor. «Pagado · por pedir» = hay que comprarlas al proveedor. Las reservas se
        liberan solas si el pedido se cancela, falla el pago o se abandona; nunca suman stock propio.
      </p>
      <SupplierAllocationsTable rows={rows} />
      <Pagination currentPage={result.currentPage} totalPages={result.totalPages} label="Paginación de reservas" />
    </div>
  );
}

async function RunsTab({ supplierId, page }: { supplierId: string; page: number }) {
  const result = await getSupplierRuns(supplierId, page);
  return (
    <div className="space-y-4">
      <SupplierRunsTable rows={result.rows} />
      <Pagination currentPage={result.currentPage} totalPages={result.totalPages} label="Paginación del historial" />
    </div>
  );
}
