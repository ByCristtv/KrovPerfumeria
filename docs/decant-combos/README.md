# Combos de decants — technical specification

Status (2026-11-29): **live and verified end-to-end on TESTING, nothing committed.**
Migrations 0100 (TESTING + production) and 0200–0500 (TESTING) are applied and the SQL suite
passed on TESTING. Phase 2 (storefront, admin, orders, e-mails) is implemented, unit-tested and
was exercised in the browser on 2026-11-29 (see §10). Production still needs 0200–0500 before
this code is deployed.

---

## 1. Owner decisions (final for the initial implementation)

| # | Decision | Consequence in the design |
|---|---|---|
| 1 | Combos are **poured on demand** when an order is placed, exactly like decants. No pre-assembled kits. | A combo has **no stock of its own**. Each sale takes the ml from every perfume's pool at order time (`decrease_combo_pools`). |
| 2 | Within one combo variant **every perfume has the same size** ("5 ml combo" = 5 ml of each). Per-perfume ml is not needed now but the design must allow it later. | The variant's `size_ml` is the amount poured per perfume. Per-perfume ml is a documented extension point (§7) that changes 2 expressions, not the model. |
| 3 | **Hiding a perfume from the catalog must not make a combo unavailable.** Availability depends only on the liquid in each perfume's pool. | The storefront reads a combo's perfumes through `get_combo_components`, a `SECURITY DEFINER` RPC that also returns hidden perfumes (RLS hides them from `products` for anon). The database never checks visibility when selling. |

## 2. Model

```
products (combo)  ──< product_combo_items >──  products (perfume, holds decant_stock_ml)
   │                    position, created_at
   └──< product_variants (product_type = 'decant_combo', size_ml = ml per perfume, stock = 0)

orders ──< order_items (product_type snapshot = 'decant_combo')
   └────< order_combo_deductions (combo_variant_id, source_product_id, ml_per_unit, quantity, ml_total)
```

* **A combo is a decant that draws from N pools instead of one.** A plain decant takes
  `size_ml` from its own product's pool; a combo takes `size_ml` from each listed
  perfume's pool.
* **Availability** = `min over perfumes of floor(pool_ml / size_ml)` — the perfume that
  runs out first.
* **Sale** = take `size_ml × qty` from every pool in the same transaction; one short pool
  fails the whole order.
* **Cancellation** = give back exactly what that order took (from the snapshot), even if
  the combo was edited afterwards.
* **Membership is product-level.** The variants stay plain sizes with their own price,
  offer and wholesale price, so pricing, coupons, XP, wholesale and shipping need no
  change.

### Why a new type (`decant_combo`) and not `decant` + a flag

Every existing `product_type = 'decant'` branch (place_order, place_admin_order,
restore_variant_stock, register_bulk_stock, the UI) means "my liquid is in my product's
pool". A combo reusing `decant` would silently draw from — and on cancellation **refund
into** — the combo product's own empty pool. `restore_variant_stock` runs on every
checkout edit (retire-and-replace), so the damage would build up constantly.

With its own value, every combo-unaware path falls into the "variant.stock" branch, and
`chk_decant_combo_zero_stock` makes that branch **fail loudly** (constraint violation)
instead of inventing stock. Unknown paths fail closed.

### Why combos hook into `decrease_variant_stock` instead of the order RPCs

Both order RPCs end each line with `IF decant THEN decrease_decant_pool ELSE
decrease_variant_stock`. A combo line takes the ELSE branch, so the combo logic lives in
`decrease_variant_stock` (the "decrement inventory for this variant" primitive):

* `place_order` and `place_admin_order` are **not re-declared**. Their live bodies have
  drifted from the repo before (see the warning in `20260804000200`), and re-declaring
  them would risk reverting coupons, wholesale or free local delivery.
* Pricing, wholesale, coupons, shipping, order_items snapshots and XP stay untouched by
  construction.

### Brand

`products.brand_id` is required and inner-joined by both order RPCs, so a combo keeps
**one** brand. Use the house brand (e.g. "KROV") instead of "Combos": the combo is a KROV
product, and the perfumes' own brands are shown from the component list. Phase 2 makes
the SEO title skip the brand prefix for combos (today it would read "Combos Combo Verano").

## 3. Database objects

| Object | Migration | Notes |
|---|---|---|
| `product_type` value `decant_combo` | 0200 | Must commit alone (enum rule). |
| `chk_decant_combo_zero_stock` | 0300 | `product_type <> 'decant_combo' OR stock = 0`. Backstop for every unaware path. |
| `chk_decant_combo_not_supplier_available` | 0300 | Combos are never "Por encargo". |
| `product_combo_items` | 0300 | PK (combo, perfume); perfume FK `ON DELETE RESTRICT`; not-self CHECK; RLS: public SELECT, **no write policy**, write privileges revoked from API roles. |
| `order_combo_deductions` | 0300 | Per-order snapshot (perfume name/brand, ml, qty, generated `ml_total`). RLS: owner + admins SELECT; no write policy. |
| Table `SELECT` grants | 0500 | `product_combo_items` → anon, authenticated, service_role; `order_combo_deductions` → authenticated, service_role. Without them the RLS policies above never apply. |
| `get_combo_components(uuid[])` | 0300 | `SECURITY DEFINER`, anon-callable. Returns perfumes **including hidden ones** with `is_listed` and `decant_stock_ml`. Inactive combos only for admins. Max 500 ids. |
| `admin_set_combo_items(uuid, uuid[])` | 0300 | Only writer. Admin-only; 2–12 perfumes; no duplicates/self; the combo product must only have `decant_combo` variants; no nesting in either direction; advisory lock + `FOR UPDATE` on the combo row; ordered atomic replace. |
| `decrease_combo_pools(variant, qty, order)` | 0400 | Internal. Locks the combo row `FOR SHARE`, then each perfume via `decrease_decant_pool` in product-id order; writes one deduction row per perfume. No perfumes → `Insufficient decant liquid … (no perfumes configured)`. |
| `decrease_variant_stock` | 0400 | Same body + positive-quantity check + combo dispatch. |
| `restore_variant_stock` | 0400 | Same body + refunds combo lines from `order_combo_deductions` (summed per perfume), counts combo lines, never touches their variant stock. |

Error text is reused on purpose: a short pool raises the existing
`Insufficient decant liquid for product …`, which `lib/checkout/orderService.ts` already
maps to "Lo sentimos, ya no hay stock suficiente…". No checkout code change is needed.

## 4. Flows and how each one handles combos

| Flow | Path | Combo behaviour |
|---|---|---|
| Web checkout | `place_order` → `decrease_variant_stock` → `decrease_combo_pools` | Each pool −`size_ml × qty`; snapshot rows; pool movements `order_placed` per perfume. |
| Checkout edit (retire-and-replace) | `orderService` → `restore_variant_stock` (service role) | Refund from snapshot, then a fresh `place_order`. |
| Abandoned-order sweep | `sweep_abandoned_orders` → `restore_variant_stock` | Same refund. |
| ONVO failure / admin deny | ledger RPC / `deny_order_admin` → `restore_variant_stock` | Same refund. |
| Admin manual order | `place_admin_order` → same primitive | Identical to web; coupons/Cariari unaffected. |
| Bulk restock | `register_bulk_stock` | Refused by `chk_decant_combo_zero_stock`; phase 2 hides combos from the modal. |
| Decant transformation | `transform_to_decant` | Not applicable: a combo product never has a bottle (enforced by `admin_set_combo_items`, UI). |
| Stock movements panel | `admin_list_stock_movements` | Shows each perfume's pool movement with the order reference — the true liquid history per perfume. |
| Order emails / admin order view | phase 2 | List the snapshot: "pour 5 ml each of: …". |
| Catalog, /decants, detail, cart, offers carousel, SEO | phase 2 | `combo_components` attached to each combo variant; `availableUnits` does the rest. |

### Concurrency

* Pools are locked by `decrease_decant_pool` (`FOR UPDATE` on the perfume row); a combo
  locks its perfumes in product-id order.
* `admin_set_combo_items` takes `FOR UPDATE` on the combo row; checkouts read the list
  under `FOR SHARE` on the same row, so a list edit waits for in-flight checkouts (and
  vice versa).
* **Known limit (already true today for plain decants):** two simultaneous orders that
  lock the same pools in opposite **line** order can deadlock; Postgres aborts one and
  the customer sees a generic error and retries. Fixing it would mean sorting lines
  inside `place_order`, which this design deliberately leaves untouched.

## 5. Security

**Found while designing this (fixed by migration 0100, apply to production too):** on
TESTING, `decrease_variant_stock` was executable by **anon**. It is `SECURITY DEFINER`,
trusts its arguments, and variant ids are public, so anyone with the public key could
zero every bottle's stock — or pass a negative quantity and inflate it. It predates the
migrations folder, so nothing in the repo ever revoked it. 0100 revokes it (and
re-asserts the lockdown for the pool functions and `restore_variant_stock`'s anon grant)
after granting the order RPCs' owner explicitly, so checkout keeps working. 0400 also
makes the function reject non-positive quantities.

Combo-specific:

* `get_combo_components` deliberately exposes hidden perfumes' name, brand, slug and pool
  **only as members of an active combo** (decision 3). These are the same fields the
  catalog already exposes for listed perfumes.
* The combo tables have no write policies and no write privileges for API roles; the RPC
  is the only writer.
* Every new internal function is revoked from `PUBLIC, anon, authenticated` (see the
  Supabase default-privileges note in the project memory).

## 6. Storefront and admin (phase 2 — done 2026-11-28)

**Shared rule** — `lib/stock.ts`: `availableUnits` has a combo branch (min over perfumes of
`floor(pool / size)`); a combo whose perfumes were not loaded has **0 units** (fail-closed);
its own product pool and stock column are ignored. `resolveAvailability` never returns
"Por encargo" for decants or combos. Helpers `isDecantLike` / `isDecantCombo`.

**Loading** — `lib/combos/components.ts`: `fetchComboItems(productIds)` calls
`get_combo_components` once per page (chunks of 500), **only when the page has combo
variants**; a failed lookup is logged and leaves those combos unsellable. Pure helpers
`groupComboRows`, `withComboStock`, `attachCombosToCard`, `attachCombosToDetail` put
`combo_components` on each combo variant and `combo_items` (display list) on the detail
payload. Because the stock rule reads the variant itself, cart, quantity stepper, sticky bar
and SEO needed no logic change.

**Fetchers** — `getProducts` (`runCatalogQuery` + `getCatalogCardsByIds`),
`getDecantCatalog` (`product_type IN (decant, decant_combo)`, `buildDecantListings` judges
combos by their perfumes' pools), `getProductBySlug`, `getFeaturedOffers`,
`getRelatedProducts`.

**Storefront UI** — `cardState` treats combos as decants (poured, never a bottle);
`ProductCard` reads "Combo de decants · Desde 5 ml c/u"; `VariantSelector` has a "Combo de
decants" group with "5 ml c/u" chips; `PurchasePanel` shows `ComboContents` ("Este combo
incluye", "5 ml de cada perfume", links only to listed perfumes); SEO: no brand prefix and no
single concentration for combos, `variantLabel` = "5 ml c/u · Combo de decants".

**Admin** — "Combo de decants" in `ProductForm` / `VariantForm` / `ProductEditForm` (stock
always 0, hint text); `ComboItemsManager` on the edit page of a combo variant (search
perfumes incl. hidden ones, reorder, remove, save via `admin_set_combo_items`, Spanish errors
from `lib/combos/admin.ts`, capacity line "alcanza para N combos · limita X (23 ml)"); combos
excluded from `BulkStockModal`, the supplier toggle and the dashboard's unit low-stock list;
`AdminOrderCreateView` treats them like decants (the RPC is the stock gate).

**Orders & e-mails** — the admin order page reads `order_combo_deductions` and shows
"Servir 5 ml de: …" under each combo line (`lib/combos/orders.ts`); both the admin and the
customer e-mails list "Incluye: …".

**Revalidation** — saving a combo's perfumes calls `notifyHomepageOffers` (product scope) and
invalidates the catalog query cache; product pages refresh within their ISR window.

**Not done (small follow-ups)**
* The customer's own order pages (`/orders/[id]`, `/profile/orders`) show the combo line
  but not its perfume list (the e-mail does).
* The admin "Stock para Decants" page lists plain decants only; a combo's limit is visible on
  its edit page.
* **Pre-existing cart bug (also hit plain decants) — fixed 2026-11-29.** For a signed-in user
  `AuthListener` rebuilds the cart from `cart_items` on SIGNED_IN events (page loads included),
  and `fetchCartFromDB` copied the variant's raw `stock` column, always 0 for decants and
  combos: "+" was dead and re-adding the item set the line to quantity 0. Now
  `services/cartService.ts` computes each line's cap with `availableUnits` (product pool for
  decants, one `get_combo_components` call for combos), and `useCartStore.addItem` takes the
  incoming item's units as the new cap and never lowers the quantity. Tests:
  `services/cartService.test.ts`, `store/useCartStore.test.ts`; verified in the browser.
  Seen but not changed: with two tabs open, a stale tab can write its older cart back
  (shared `localStorage`, and the sign-in merge upserts the local cart over the database).

## 7. Extension: different ml per perfume (not built)

1. `ALTER TABLE product_combo_items ADD COLUMN ml_per_unit NUMERIC NULL CHECK (ml_per_unit > 0);`
2. `decrease_combo_pools`: `v_ml := COALESCE(ci.ml_per_unit, v_variant.size_ml)` (marked
   `EXTENSION POINT`).
3. `get_combo_components` returns the column; `groupComboRows` / `toComboComponents`
   (lib/combos/components.ts) map it to `ml_per_unit` — `lib/stock.ts` already honours it (tested).

Refunds need no change: `order_combo_deductions` already stores ml per perfume.

## 8. Migrations — apply in this order, one at a time

| # | File | Where | Notes |
|---|---|---|---|
| 1 | `20261127000100_stock_primitive_grants.sql` | **TESTING and PRODUCTION** | Security fix, independent of combos. Grants only. ✅ applied to both 2026-11-27. |
| 2 | `20261127000200_decant_combo_type.sql` | TESTING | Run **alone** and let it commit. ✅ TESTING 2026-11-27. |
| 3 | `20261127000300_decant_combo_schema.sql` | TESTING | Pre-flight refuses without #2. ✅ objects present on TESTING 2026-11-27. |
| 4 | `20261127000400_decant_combo_stock.sql` | TESTING | Pre-flights: #1 and #3 applied, and the live bodies of `decrease_variant_stock` / `restore_variant_stock` are the lineage it extends (else stop and reconcile). ✅ `decrease_combo_pools` present on TESTING 2026-11-27. |
| 5 | `20261127000500_decant_combo_table_grants.sql` | TESTING | `GRANT SELECT` on the two combo tables, missing from #3 (this project does not give new tables to the API roles by default). Then `pnpm update-types`. ✅ TESTING 2026-11-28 (types regenerated). |
| — | `supabase/tests/20261127000300_decant_combos_test.sql` | TESTING | After #5. `BEGIN … ROLLBACK`; prints `ALL DECANT COMBO TESTS PASSED`. ✅ passed on TESTING 2026-11-28. |

**Production rollout:** apply #2 (alone), #3, #4, #5 in that order, run the suite (it rolls
back), then deploy the code. The code queries `product_type = 'decant_combo'`, so deploying it
before #2 would break `/decants`.

Until #4 is applied, a `decant_combo` variant **cannot be sold**: it reaches the
variant-stock path, finds stock 0 and is refused. Production gets #2–#5 only together
with the phase 2 deploy (DB first, then code: the code filters on the new enum value).

## 9. Your existing "Combos" product

Leave it as it is until this code runs where that product lives. Then, in the admin:
1. Edit the product: brand → the house brand.
2. Edit **each** of its variants: type → "Combo de decants" (the size stays the ml of each
   perfume). All variants must be combos before step 3 — the database refuses a perfume list
   on a product that still sells something else.
3. On any of its variants, "Perfumes del combo" → add Eros Flame, Odyssey Aqua and Stronger
   With You Intensely → "Guardar perfumes". The capacity line shows how many combos the pools
   allow.

**Do not** load ml into the combo product's own pool: a combo ignores it.

## 10. Testing status

| Check | Status |
|---|---|
| SQL suite `20261127000300_decant_combos_test.sql` | ✅ passed on TESTING 2026-11-28 (checkout, shortage, hidden perfume, refunds after edits, idempotency, mixed orders, admin orders, grants) |
| Vitest (157 files, 2218 tests) | ✅ passing — combo cases in `lib/stock`, `lib/combos/*` (components, admin, orders), `lib/catalog/*`, `lib/seo/product`, `getDecantCatalog` (hidden perfume), `PurchasePanel`, both e-mail templates, signed-in cart rebuild (`services/cartService`, `store/useCartStore`) |
| `tsc --noEmit` / ESLint | ✅ no new errors (2 earlier type errors in avatar/coupon tests and 2 lint warnings in CheckoutClient/ProfileView are untouched) |
| Dev server against TESTING | ✅ `/`, `/products`, `/decants`, `/products/lion` render with no server or console errors (no combo exists there yet) |
| A combo created in the admin and bought end-to-end | ✅ 2026-11-29 on TESTING with the owner's "Todo en uno" (3 × 3 ml): `/decants` card, PDP "Este combo incluye", cart, SINPE order #1736 → each pool 100 → 97 ml ("Venta"), admin order shows "Servir 3 ml de:" the three perfumes; admin cancel → each pool back to 100 ml ("Cancelación"), capacity line 33 → 32 → 33 |
| Anon exposure of `decrease_variant_stock` | ✅ fixed by 0100; TESTING re-probed (42501) |
