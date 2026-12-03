# Supplier inventory integration (Eclipse Perfumes)

KROV can sell selected bottles it does not hold physically, when the automated
sync with Eclipse's wholesale portal says they are available. Customers buy them
through the normal cart and checkout. The storefront labels them **Envío extendido**,
and the units are reserved from the supplier at checkout.

Everything ships **off**. Eclipse is seeded disabled, in shadow mode, with
purchasing switched off. No network request reaches the supplier until
`SUPPLIER_SYNC_LIVE_FETCH=true` is set on purpose, and no schedule exists until
you create one.

---

## 1. How it works

```
 scheduler (pg_cron + pg_net, or Vercel Cron)            admin "Sincronizar" / "Prueba"
          │  Bearer SUPPLIER_SYNC_CRON_SECRET                       │ server action (admin re-checked)
          ▼                                                         ▼
 /api/cron/supplier-sync ──► lib/suppliers/server.ts (composition root, server-only)
                                  │
                                  ▼
                         runSupplierSync (lib/suppliers/syncService.ts)
   env gate ─► begin_supplier_sync (lease, switches, cadence, cooldown)
            ─► Eclipse fetcher (stored session → or ONE legitimate login)
            ─► parser ─► validateSnapshot ─► apply_supplier_snapshot (re-validates, atomic)
                                           └► or quarantine / fail / block (catalog untouched)
            ─► alerts (deduplicated in the DB, emailed via Resend)

 storefront: get_supplier_offers(variant_ids) ─► supplier_units on bottles ─► resolveAvailability
 checkout:   place_order ─► physical stock first, then reserve_supplier_units (advisory lock)
 cancel:     restore_variant_stock ─► physical_quantity back to stock, supplier units released
```

| Layer | Where |
|---|---|
| Supplier-specific fetch + parse | `lib/suppliers/eclipse/{fetcher,parser,index}.ts` |
| Validation (supplier-agnostic) | `lib/suppliers/validation.ts` |
| Orchestration | `lib/suppliers/syncService.ts` |
| DB contract (service role) | `lib/suppliers/store.ts` and migration `20261130000200` |
| Session (cookie jar, AES-256-GCM at rest) | `lib/suppliers/session.ts` |
| Storefront read | `lib/suppliers/storefront.ts` and `get_supplier_offers` |
| Availability rule | `lib/stock.ts` (`resolveAvailability`, `sellableUnits`) and `lib/catalog/cardState.ts` |
| Cart revalidation | `lib/cart/availability.ts`, `/api/cart/validate`, `hooks/useCartRevalidation.ts` |
| Admin panel | `/admin/proveedores` (`app/admin/proveedores/*`, `components/admin/suppliers/*`, `features/admin/suppliers.ts`) |
| Mapping suggestions (never auto-applied) | `lib/suppliers/matching.ts` |

**Replacing Eclipse's access method** (a feed, an API, a new portal layout)
means writing a new `SupplierCatalogSource` in `lib/suppliers/eclipse/`. Inventory,
cart, checkout and the database contract stay as they are.

### Availability precedence (`lib/stock.ts`)

1. KROV physical stock → `in_stock`. Supplier units, if any, only raise the cart cap.
2. Sellable supplier units → `supplier_backed`. Bought through the cart like any
   bottle, with **no label** (owner decision, 2026-12-01). The product page says
   "Disponible", and shows the delivery note only if one is configured in Ajustes.
3. Manual `supplier_available` flag → `made_to_order`, shown as "Por encargo". WhatsApp only.
4. Decants → `decants_only`.
5. Otherwise → `sold_out`.

**For a linked bottle, the sync overrides the manual flag** (migration
`20261201000100`). When the sync is live (integration on, out of shadow mode,
selling on, data fresh, link selling), `get_supplier_offers` returns a verdict:
`available` (sold through the cart) or `out` (shown as **Agotado**, even if the
bottle was hand-marked "Por encargo"). When the sync cannot give a verdict
(integration off, shadow mode, stale data, link switched off, margin rule), the
bottle falls back to its manual flag exactly as before.

### Checkout freshness (`checkout_refresh_minutes`, default 10)

When a customer clicks **Continuar al pago**, before the order is created:

- if any line needs more units than KROV's own stock of a **linked** bottle,
- and supplier selling is live,
- and the last applied catalog is older than `checkout_refresh_minutes`,

the server runs one sync (trigger `checkout`) and waits for it for at most
~20 s (8 s per portal request). A run already in progress is waited for, not
duplicated. At most one checkout-started run every 2 minutes reaches the supplier.
If the sync fails, is blocked or times out, the order still goes ahead, and
`place_order` decides on the data it has. It refuses supplier units on stale
data and re-checks every unit under a lock, so a problem can only make an item
unavailable, never oversell it. A cart of KROV's own stock never contacts the
supplier. Set it to 0 in Ajustes to turn this off.

This makes purchases fresh. It does **not** keep the catalog fresh for browsing:
that is the schedule's job (§5).

Decants and decant combos are never supplier-backed. Three things enforce
this: a database CHECK on order items, the link guard trigger, and the TypeScript
rule.

### Sellable supplier units (`supplier_variant_offer`, the single rule)

```
units    = max(0, reported_qty − active allocations − safety_buffer_units)
sellable = min(units, min(link.max_units, suppliers.max_units_per_product))
```

`safety_buffer_units` defaults to **0**. Eclipse lists most bottles with 1 unit,
so a buffer of 1 makes every one of them sellable-zero, and the card shows
"Agotado". Raise it only if overselling the last unit becomes a real problem.

The result is 0 unless **all** of these hold:

- the variant is an active bottle or set with a confirmed, selling-enabled mapping;
- the supplier has `is_enabled`, `purchasing_enabled` and **not** `shadow_mode`;
- the last applied snapshot was fetched within `max_snapshot_age_minutes`;
- the product is listed in that snapshot;
- the margin rule holds, if it is configured.

"Active allocations" are `reserved` + `confirmed`, plus `fulfilled` ones marked
after the last fetch, because Eclipse's number cannot reflect that purchase yet.

`data-max` (Eclipse's quantity) is treated only as an upper bound. Whether it is
real stock or a per-account purchase cap is **not verified**; see §6.

### Order lifecycle

| Event | Physical units | Supplier units |
|---|---|---|
| `place_order` | `min(stock, qty)` via `decrease_variant_stock` | the rest via `reserve_supplier_units` (re-validated under the supplier's advisory lock); `order_items.supplier_quantity` records the split |
| payment confirmed (`payment_status → paid`) | — | allocation `reserved → confirmed` (trigger) |
| admin "Marcar como pedido" | — | `→ fulfilled` (never touches stock) |
| denied / failed card / abandoned (sweep) / checkout edit | `restore_variant_stock` gives back **`physical_quantity` only** | released (in `restore_variant_stock` and again by a trigger, idempotently) |
| denied after "fulfilled" | — | `→ cancelled`: a person decides what happens to that bottle; it is **never** added to stock automatically |
| refund (`payment_status → refunded`) | (as today) | released / cancelled |

`order_items.physical_quantity` is a generated column. A trigger stops the
physical/supplier split from being edited after the line is placed.
`place_admin_order` (manual admin orders) still sells **physical stock only**.

---

## 2. Environment variables

All of these are server-only (none is `NEXT_PUBLIC_`). Never commit them.

| Variable | Where | Purpose |
|---|---|---|
| `ECLIPSE_PORTAL_EMAIL`, `ECLIPSE_PORTAL_PASSWORD` | the ONE environment that talks to Eclipse (local while testing; Vercel **Production** later). **Never Preview.** | KROV's wholesale account. Sent only to the portal's login form. Never logged or stored. |
| `SUPPLIER_SYNC_LIVE_FETCH` | same | Must be exactly `true` for any request to reach the supplier. Default off. |
| `SUPPLIER_SYNC_ALLOW_PREVIEW` | never set | Previews refuse to contact the supplier unless this is `true`. |
| `SUPPLIER_SYNC_CRON_SECRET` | where the cron route is called | Bearer token, **≥ 32 chars**. Without it the route answers 503. |
| `SUPPLIER_SESSION_KEY` | same as credentials | 32 random bytes (base64 or hex). Encrypts the stored portal session. Optional: without it every run logs in again. |
| `SUPPLIER_ALERTS_TO` | optional | Alert recipient. Default: the `ORDER_NOTIFICATIONS_TO` recipient. Needs `RESEND_API_KEY`. |
| `SUPPLIER_SYNC_USER_AGENT` | optional | Defaults to an honest `KROV-Inventory-Sync/1.0 …`. |

Generate the two random values locally, without printing them anywhere shared:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Run it twice, once for `SUPPLIER_SESSION_KEY` and once for `SUPPLIER_SYNC_CRON_SECRET`.

---

## 3. Manual steps — Supabase TESTING (`phhrvqqlvgapbiodwpwy`)

Paste each file into the SQL editor **one at a time, in order**, and check the
verification queries at the bottom of each:

1. `supabase/migrations/20261130000100_supplier_inventory_core.sql`
2. `supabase/migrations/20261130000200_supplier_sync_rpcs.sql`
3. `supabase/migrations/20261130000300_supplier_allocations.sql`
   It re-declares `place_order` and `restore_variant_stock` and **refuses to run**
   if the live bodies are not the expected lineage. If it stops, compare the live
   bodies with `pg_get_functiondef(...)` before doing anything else.
4. `supabase/migrations/20261130000400_supplier_admin_rpcs.sql`
5. `supabase/migrations/20261201000100_supplier_sync_authoritative.sql`: the sync
   verdict for linked bottles, plus checkout freshness. If you ever re-run
   0200–0400, re-run this one after them.
6. `supabase/tests/20261130000100_supplier_inventory_test.sql`, which must end with
   `ALL SUPPLIER INVENTORY TESTS PASSED`. It runs inside BEGIN…ROLLBACK on a
   private test supplier.
7. Optional: `pnpm update-types`. The code works without it (the supplier tables
   are read untyped).

The code is safe to deploy before step 3 is applied: the storefront treats a
missing `get_supplier_offers` as "no supplier stock", and `/admin/proveedores`
shows a "migrations pending" notice. Still, follow the house rule: **database
first, code second**.

---

## 4. First shadow-mode run (TESTING, from your own machine)

1. In `.env.local` (TESTING), add `ECLIPSE_PORTAL_EMAIL`, `ECLIPSE_PORTAL_PASSWORD`,
   `SUPPLIER_SESSION_KEY` and `SUPPLIER_SYNC_LIVE_FETCH=true`.
2. Run `pnpm dev`, sign in as admin, and open **/admin/proveedores**.
3. Click **Prueba (dry run)**. This logs in once (or reuses the session), reads the
   catalog, validates it and records a **structure report only**: attribute
   coverage, the quantity distribution and page signals, with no names, ids or
   prices. Nothing is applied. Open it under **Historial → Informe de estructura**.
   - **"Bloqueado" or a challenge/CAPTCHA:** the integration stops by design and
     the sync pauses. Do **not** retry. Tell Eclipse and keep it disabled.
   - **"Acceso rechazado":** check the account manually in a browser. Two
     consecutive failures pause the sync, and nothing ever touches the
     password-reset form.
4. If the report looks right (about 517 rows, `data-max` present on every row,
   plausible quantities), go to **Ajustes** and turn on **Integración activa** and
   **Sincronización activa**. Leave **Modo sombra ON** and **Venta con stock del
   proveedor OFF**. Then click **Sincronizar ahora**.
5. Under **Catálogo y enlaces**, confirm mappings one by one. Suggestions are
   never applied automatically, and sizes must match.
6. Repeat manual syncs, at least 2 minutes apart, over several days. Compare a
   few products with what the portal shows by hand, and record what `data-max`
   means (§6).

### Testing purchases on TESTING (Phase 6)

With a few mapped bottles:

1. Turn **Modo sombra OFF** and **Venta con stock del proveedor ON**, and make
   sure the snapshot is fresh.
2. Check a product page shows "Envío extendido", then buy it with SINPE and with
   an ONVO test card.
3. Cancel from admin and confirm physical stock did **not** change.
4. Test a failed card payment, an abandoned checkout (wait 30 minutes for the
   sweep), and a mixed order with 1 own unit + 1 supplier unit.
5. Use the kill switch and confirm the product falls back to "Por encargo" or
   "Agotado" immediately.

---

## 5. Scheduling

The cadence lives in the database (`suppliers.sync_interval_minutes`, default 30),
so the scheduler may fire more often; extra calls just answer `not_due`.

**In use: Vercel Cron** (`vercel.json`, every 10 minutes, Vercel Pro).

- Set `SUPPLIER_SYNC_CRON_SECRET` and `CRON_SECRET` to the **same** value (32+
  chars), **Production only**. The route checks the first; Vercel Cron sends the
  second as `Authorization: Bearer $CRON_SECRET`. Redeploy after changing them.
- Vercel runs crons only on the production deployment, so previews never fire it.
- Check: Vercel → Settings → Cron Jobs → Run. 200 = reached the sync, 401 = the
  two secrets differ, 503 = `SUPPLIER_SYNC_CRON_SECRET` missing or too short.
  Scheduled runs show in `/admin/proveedores` with trigger "Cron".
- Stop it: turn off "Sincronización activa" in Ajustes (immediate), or disable
  the cron in Vercel.
- A sub-daily cron makes deployments fail on a Hobby plan: if the project is
  ever downgraded, remove the entry from `vercel.json`.

**Alternative, do not run both: Supabase pg_cron + pg_net.** Works on any Vercel plan; pg_cron is already
used by the abandoned-order sweep. Enable `pg_net` (Dashboard → Database →
Extensions). Store the secret in Vault, typing it into the SQL editor yourself:

```sql
SELECT vault.create_secret('<SUPPLIER_SYNC_CRON_SECRET>', 'supplier_sync_cron_secret');

SELECT cron.schedule(
  'supplier-sync-eclipse',
  '*/10 * * * *',
  $$
  SELECT net.http_post(
    url     := 'https://www.krovperfumeria.com/api/cron/supplier-sync',
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets
                                      WHERE name = 'supplier_sync_cron_secret'),
      'Content-Type',  'application/json'),
    timeout_milliseconds := 55000
  );
  $$
);
-- Stop it:  SELECT cron.unschedule('supplier-sync-eclipse');
```

Only one environment should talk to Eclipse. TESTING runs are manual, from
`pnpm dev`. Do not point two schedulers at one wholesale account.

---

## 6. Known limitations and open questions

- **`data-max` meaning is unverified.** It might be a per-account purchase limit
  rather than stock. Mitigations: the safety buffer (0 by default), the 2-unit cap, and selling
  disabled until you confirm it.
- **Authentication is not verified live.** The login form was inspected
  anonymously only: plain POST, no nonce, no CAPTCHA, as of 2026-11-29. The
  cookie names and lifetime are unknown until the first dry run. I did not log in
  to the portal myself: entering KROV's credentials is your step.
- **Race with other wholesalers.** Eclipse can sell the last unit between syncs.
  Supplier-backed card payments are captured immediately (ONVO automatic
  capture), so a miss means a refund. Mark allocations as ordered promptly.
- **Margin protection** is off by default (`min_margin_pct` NULL) because `data-p`
  has not been confirmed as KROV's real cost. Once confirmed, the rule uses the
  charged price (wholesale included at checkout). It ignores coupons, fees and
  shipping, so set the threshold with those in mind.
- **Manual admin orders** (`place_admin_order`) sell physical stock only.
- **Quarantined snapshots** are stored for review, but there is no
  "approve and apply" button. A later clean run applies normally.
- **Concurrency** is serialized by a per-supplier advisory lock. It is proven by
  reasoning and by the single-session SQL suite, not by a concurrent load test.
- **Customer-facing order pages and emails** do not yet mention supplier-backed
  units. The admin order detail does ("N de M por pedir al proveedor").
- **Alerts** depend on Resend being configured; otherwise they are recorded in
  `supplier_alerts` only.

## 7. Production (when — and only when — the owner decides)

1. Back up production.
2. Apply the five migrations in order (four `20261130…` + `20261201000100`), then run the SQL suite.
3. Deploy the code.
4. Set the Production-only env vars (§2).
5. Do a dry run from `/admin/proveedores`.
6. Run in shadow mode for a period, then confirm mappings.
7. Create the schedule (§5).
8. Last: turn off shadow mode and turn on **Venta con stock del proveedor**,
   starting with a few mapped products and per-product caps.

**Rollback:** turn off **Venta con stock del proveedor** (instant, no deploy).
To stop contacting Eclipse, turn off **Sincronización activa**, unschedule the
cron, or unset `SUPPLIER_SYNC_LIVE_FETCH`. Existing reservations stay auditable.
Rolling back the code never requires rolling back the database.

---

## 7. Copying the links from TESTING to production

Links are matched by values that mean the same in both databases (the supplier's
own id, and product slug + type + size), so the variant UUIDs may differ.
Scripts in `supabase/supplier_links/`:

1. `01_export_links_testing.sql` on TESTING: one read-only SELECT, copy the
   `links_json` cell.
2. `02_import_links_production.sql` on production, after at least one real sync
   there: paste the cell, run as `DRY_RUN` (writes nothing, the error text is
   the report), then switch `c_mode` to `APPLY`. Re-running is safe.

Links that cannot be matched (supplier product not synced, variant missing,
already linked elsewhere) are listed with the reason and left for the admin
panel.
