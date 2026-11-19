# Decants refactor + Sorteos (giveaways) — technical checklist

Written after the repository audit of 2026-11-18, before implementation.

## Environment facts (verified, not assumed)

| Fact | Evidence |
|---|---|
| App runs against **TESTING** (`phhr…`) | `.env.local` active `NEXT_PUBLIC_SUPABASE_URL` host prefix |
| Supabase CLI is linked to **PRODUCTION** (`xabz…`) | `supabase/.temp/project-ref` |
| ⇒ No CLI db command is safe. SQL ships as files for the Studio SQL editor (TESTING first). | owner workflow |
| No Docker / local Postgres. DB tests run on a PGlite replica in the scratchpad, then by the owner in Studio. | prior sessions |
| Baseline: vitest 138 files / 1,965 pass; `tsc` 19 pre-existing errors (avatar route test, mapUserCoupon test) | run 2026-11-18 |

## Reused, not re-implemented

| Concern | Existing piece |
|---|---|
| Admin gate | `public.is_admin()` (SQL), `requireAdmin()` pattern in admin actions, `proxy.ts` for `/admin/*` pages |
| Admin chrome | `AdminContainer`, `AdminPageHeader`, `components/admin/ui/Pagination`, `lib/pagination.ts` |
| Rank of a customer | `public.levels` (`level_number`, `required_xp`) + `profiles.experience_points` — no copy of thresholds |
| Purchase XP | `profile_experience_events` (one row per order, `xp_earned`) |
| "Completed" order | `order_status IN ('received','shipped')` (same rule as `grant_order_xp`); `payment_status` `failed`/`refunded` never count |
| Emails | `auth.users.email`, read only inside admin SECURITY DEFINER RPCs (like `admin_search_customers`) |
| Image upload | `services/imageCompression` + browser upload as the admin session; new bucket `giveaway-images` with `is_admin()` write policies |
| RPC casts until `pnpm update-types` | same pattern as `lib/loyalty/types.ts` (`loyaltyRpc`) |
| Error contract | `RAISE EXCEPTION '<code>'` parsed in one TS module (like `lib/loyalty/errors.ts`) |
| Decant availability | `lib/stock.ts availableUnits` + `lib/catalog/cardState.ts cardPrice` |
| Catalog search / categories | `search_products` RPC, `resolveCatalogCategoryFilter`, `CatalogToolbar`, `CatalogResults` |
| Home carousel | `components/home/OffersCarousel.tsx` + `getFeaturedOffers` (ISR 300 s) |

## Decants (`/decants`)

- [ ] New `features/products/getDecantCatalog.ts`: eligibility = active product with ≥ 1 active decant variant the pool can pour (`floor(pool/size) ≥ 1`); search + category + sort; price sort uses the cheapest pourable decant (not the bottle).
- [ ] `lib/decantCatalogParams.ts`: parses ONLY `q`, `category`, `sort`, `page` — `type`/`offer`/`wholesale` are ignored, not hidden.
- [ ] `CatalogToolbar` gains a `variant="decants"` that renders no type/offer/wholesale controls and counts only its own filters.
- [ ] `/decants` drops the eyebrow, the big heading and the intro; compact visible breadcrumb + `<h1>`; concise visible "Sobre los decants" copy BELOW the grid.
- [ ] `/products` untouched (no shared default changed).

## Giveaways — schema (3 ordered migrations)

1. `20261118000100_giveaways_core.sql` — `giveaways`, `giveaway_steps`, `giveaway_source_configs`, `giveaway_purchase_rules`, `giveaway_purchase_tiers`, `giveaway_audit_log`, `giveaway-images` bucket, `giveaway_effective_status()`, `admin_save_giveaway`, `admin_set_giveaway_status`.
2. `20261118000200_giveaway_participants.sql` — import batches + records (per giveaway, per platform; one ACTIVE batch), calculations, participants, entry ledger, recalculation engine, exclusions, admin listing/overview/breakdown RPCs.
3. `20261118000300_giveaway_draws.sql` — draws + immutable snapshot entries, CSPRNG weighted draw (`pgcrypto.gen_random_bytes`, rejection sampling), result publication, public read RPCs.

## Integration risks

- `types/database.ts` is generated; new RPCs go through a typed cast until `pnpm update-types`.
- PostgREST `max-rows` (1,000) caps RPC result sets → CSV export pages through the list RPC.
- Vercel 4.5 MB request cap → follower files are gzip-compressed in the browser (CompressionStream) and decompressed + fully parsed on the server with an output cap.
- ISR (home 300 s): ended giveaways must vanish even without a revalidation → the carousel also drops slides whose `endsAt` has passed in the browser; status is always derived from dates, never from a cron.
- Supabase default privileges grant EXECUTE to anon/authenticated → every new function gets `REVOKE ALL … FROM PUBLIC, anon, authenticated` and explicit grants.
