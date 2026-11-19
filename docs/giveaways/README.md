# Sorteos (giveaways) + Decants refactor — implementation report

Built 2026-11-18. Nothing here has been applied to any Supabase project. The
three migrations are for the **TESTING** project first (`phhr…`), run by hand in
the SQL editor. See also `technical-checklist.md` (the pre-implementation audit).

---

## A. Architecture

### Lifecycle
- Stored status: `draft | published | cancelled | drawn`.
- Effective status (what everyone sees) is **derived from the dates**, never
  stored: `scheduled` (now < starts_at) → `active` → `ended` (now ≥ ends_at).
  Mirrored in SQL (`giveaway_effective_status`) and TS (`lib/giveaways/status.ts`).
  No cron is needed, so no cron can fail.
- Public visibility: `status <> 'draft' AND published_at <= now()`. A future
  `published_at` is a **scheduled publication**.
- The end date stops imports; it never picks a winner. Only an admin executes
  the draw, once.
- ISR pages (home 300 s, /sorteos 60 s) additionally drop an ended giveaway in
  the browser (`useMinuteClock` + `currentStatus`), so "active" never outlives
  the end time even without a revalidation. Admin writes revalidate `/`,
  `/sorteos` and `/sorteos/[slug]` immediately.

### Identity separation (mandatory policy: SEPARATE)
One participant identity per source account, keyed:
`krov:<auth user id>` · `instagram:<normalized username>` · `tiktok:<normalized username>`.
Never merged, never inferred from names/emails/URLs. `UNIQUE (giveaway_id,
identity_key)` prevents duplicates within a source. Purchase history, XP and
rank only ever attach to `krov:` identities (also enforced by a CHECK on the
ledger: `purchase_bonus ⇒ source = 'krov'`).

### Imports and update policy ("before draw")
- Browser → `POST /api/admin/giveaways/:id/imports` (multipart). The browser
  only gzip-compresses (CompressionStream) to fit the 4.5 MB platform limit;
  the **server** decompresses with a 40 MB output cap (zip-bomb safe) and parses
  everything (`lib/giveaways/importParser.ts`).
- Supported: Instagram `followers_N.json` (array of `string_list_data` items,
  single item, `{relationships_followers: [...]}`; username from `value`, else
  `title`, else `href`), TikTok `FansList` under `Activity › Follower List`,
  `Your Activity › Follower`, or bare. A `relationships_following` (or other
  non-follower) file is **refused by name**.
- A malformed / unsupported / unreadable file fails the whole import: it is
  recorded as a `failed` batch (audit) and nothing is staged. Invalid records
  inside a readable file are counted and listed (first 50), never dropped silently.
- Flow: `staging → previewed → active` (admin confirms) or `cancelled`.
  The preview shows found / valid / invalid / unique / duplicates / already
  present / added / updated / no longer active. Exactly one `active` batch per
  (giveaway, platform) (partial unique index). Confirming supersedes the old
  snapshot (kept). Stale previews (another import confirmed meanwhile) and
  identical snapshots are refused. Retries are idempotent (`request_id`).
- Raw files are never stored; only `normalized_username`, display `username`,
  `profile_url`, `source_timestamp` + safe per-file metadata.

### Participation engine (server-side, SQL)
`giveaway_compute_result(giveaway_id)` (internal, not an API) computes the full
result into a temp table and returns a hash. `admin_recalculate_giveaway`:
- same hash as the latest calculation → **writes nothing** (idempotent), bumps
  `last_confirmed_at`;
- otherwise → new `giveaway_calculations` row (config snapshot + snapshot batch
  ids), upsert of participants, `giveaway_entry_ledger` rows for that
  calculation only, deactivation (never deletion) of identities the sources no
  longer produce (`source_disabled` / `not_in_current_sources`).
- A participant's total = SUM of its latest calculation's ledger rows
  (invariant tested).

KROV eligibility (first failing rule is recorded): deleted, suspended
(`banned_until`), anonymous, admin role (`staff_account`), unconfirmed e-mail
(if the giveaway requires it), registered after the end, rank not eligible.
Rank = highest `public.levels` row with `required_xp <= experience_points`
(the existing ladder; no thresholds copied).

Purchase bonus (KROV only): orders of the account with `order_status` in the
rule's set (only `received` / `shipped` allowed), `payment_status` not
`failed`/`refunded`, optional wholesale exclusion, created inside the period
(all-time / campaign / custom) and always before `ends_at`. Metric = order
count, `SUM(subtotal − discount)` (same base as XP), or `SUM(xp_earned)` from
`profile_experience_events` (one row per order → reliable). One tier per
identity (highest `min_value ≤ metric`), optional cap. Tiers have no max column
→ no gaps/overlaps.

### Weighted draw → candidate → confirmed winner (migration 4 changes the flow)
The selector draws a **candidate**, not a winner. The admin contacts them
(e-mail, DM, TikTok message); only a candidate who answers is **confirmed**,
and only that finalizes the giveaway. No answer / bot → **rejected** with a
reason, and the selector runs again.

```
first draw ─► candidate (pending) ─┬─ answers ──► confirm ─► winner, giveaway "drawn" (final)
                 ▲                 └─ no answer ─► reject (reason) ─┐
                 └──────────── redraw: frozen list minus rejected ◄──┘
```

`admin_execute_giveaway_draw` runs in ONE transaction behind a `FOR UPDATE`
lock on the giveaway:
1. replay → the same attempt for the same `request_id`; refused while a
   candidate is pending (`giveaway_candidate_pending`) or once a winner is
   confirmed (`giveaway_already_drawn`);
2. **attempt 1**: published, ended, no open import, the admin's calculation is
   the latest, its config version / snapshots are current, and **re-running the
   engine now produces the same hash** (a refund or suspension since the
   summary → refused, recalculate first). Snapshot = active, eligible,
   non-excluded participants with entries, ordered by `identity_key`,
   half-open ticket ranges;
   **attempt N > 1**: the list frozen by attempt 1 **minus every rejected
   candidate**, re-numbered ranges, same entries (nobody added, re-weighted or
   recalculated between attempts);
3. totals must equal what the admin confirmed;
4. ticket = uniform integer in `[0, total)` from `pgcrypto.gen_random_bytes(6)`
   with **rejection sampling** (no modulo bias), candidate = owning range;
5. attempt row (`outcome = pending`, `draw_number` = attempt) + its own
   immutable snapshot (SHA-256 hash). The giveaway stays `published`
   (publicly "ended", no name) until a candidate is confirmed.

`admin_reject_giveaway_candidate(draw, reason)` and
`admin_confirm_giveaway_winner(draw, note)` take the decision once
(pending → rejected | confirmed), record who / when / why, audit it, and are
idempotent on repeat. Confirming sets the giveaway to `drawn`.

Invariants enforced by the database (constraints + triggers, not the UI): at
most one pending candidate and one confirmed winner per giveaway; an identity
is drawn at most once per giveaway; a decision cannot be changed; only a
confirmed winner can be published; `drawn` is impossible without one. From the
first attempt on, the participant list is **frozen at the table level**: no
recalculation, no exclusion change, no change to dates / audience / sources /
purchase rules, no unpublishing; cancelling only while no candidate is pending
and no winner is confirmed. Snapshot rows cannot be updated/deleted/truncated.
The TS mirror (`lib/giveaways/weightedDraw.ts`) is for tests and for the
admin's independent verification — production never picks anyone in Node or
the browser.

### Security boundaries
- Every new table: RLS on, one policy "admins read" (`is_admin()`), no write
  policies; `REVOKE ALL FROM PUBLIC, anon` and no INSERT/UPDATE/DELETE for
  `authenticated`. All writes go through SECURITY DEFINER RPCs with
  `SET search_path = public, pg_temp` and an `is_admin()` check.
- Every function: `REVOKE ALL … FROM PUBLIC, anon, authenticated` (Supabase's
  default privileges would otherwise expose it), then explicit grants. Internal
  helpers (engine, ticket, labels) are not callable by API roles.
- Public reads only via `get_public_giveaways` / `get_public_giveaway`, which
  return whitelisted fields of visible giveaways (no participants, no e-mails,
  no config internals). The TS mapper re-whitelists (`mapPublicCard`).
- Server actions and route handlers re-check the admin (`requireGiveawayAdmin`)
  and same-origin (upload). The service-role key is never used.
- Images: new public bucket `giveaway-images`, writes only when `is_admin()`,
  object names generated server-side; the DB only accepts URLs of that bucket
  (CHECK constraint) — no `javascript:`/hotlinked images.
- Admin copy is rendered as text (no HTML) via `RichText`.
- CSV export neutralises formula injection.
- Public winner label frozen at draw time: `@username` for social; for KROV an
  opted-in public username, else "Nombre I.", else "Cliente KROV #XXXXXX"
  (hash, not the user id). E-mail/phone of a KROV candidate are stored
  admin-only. Pending and rejected candidates are never public, nor are
  rejection reasons or confirmation notes.

---

## B. Files

### Decants
| File | Purpose |
|---|---|
| `app/decants/page.tsx` | Rewritten: compact visible h1 + breadcrumb, toolbar, grid; "Sobre los decants" copy moved BELOW the catalogue; filtered views `noindex` |
| `features/products/getDecantCatalog.ts` | Decants query: only products with a decant the pool can pour; search + category; sort by cheapest pourable decant |
| `lib/catalog/decantCatalog.ts` | Pure membership / price / sort / pagination rules |
| `lib/decantCatalogParams.ts` | Parses ONLY `q`, `category`, `sort` (`type`/`offer`/`wholesale` dropped) |
| `components/catalog/CatalogToolbar.tsx` | `variant="decants"`: no type / offer / wholesale controls, own active count; wholesale switch extracted so /decants never queries it |
| `features/products/getProducts.ts` | Exported `resolveSearchIds`, `resolveCategoryFilter`, new `getCatalogCardsByIds` (additive) |
| `features/products/getLandingCatalog.ts`, `components/catalog/CatalogLandingView.tsx`, `lib/seo/landings.ts` | Decants landing data now from the decants query; landing view only serves /perfumes-arabes; `filteredView` noindex option |

### Giveaways
| Area | Files |
|---|---|
| SQL | `supabase/migrations/20261118000100_giveaways_core.sql`, `…0200_giveaway_participants.sql`, `…0300_giveaway_draws.sql`, `20261119000100_giveaway_winner_confirmation.sql`; tests `supabase/tests/20261118000100_giveaways_test.sql` |
| Domain (pure) | `lib/giveaways/{types,errors,status,schema,importParser,weightedDraw,purchaseTiers,labels,richText,csv,datetime,format,drawState}.ts` |
| Server data | `features/giveaways/{adminAuth,adminData,publicGiveaways}.ts` |
| Actions / routes | `app/admin/giveaways/actions.ts`, `app/api/admin/giveaways/[id]/imports/route.ts`, `app/api/admin/giveaways/[id]/participants/export/route.ts` |
| Admin pages | `app/admin/giveaways/{page,new/page,[id]/page,[id]/participants/page,[id]/draw/page}.tsx`; dashboard tile in `app/admin/page.tsx` |
| Admin UI | `components/admin/giveaways/{GiveawayForm,GiveawayStatusPanel,ImageField,ImportPanel,ParticipantsFilters,ParticipantsTable,RecalculateButton,DrawPanel,GiveawayAdminNav,ui}.tsx` |
| Public | `app/sorteos/page.tsx`, `app/sorteos/[slug]/page.tsx`, `components/giveaways/{GiveawayCard,GiveawayStatusBadge,LiveStatusBadge,ParticipationRules,RichText,useMinuteClock}.tsx` |
| Integration | `components/layout/navLinks.ts` ("Sorteos"), `lib/seo/sitemap.ts` (`/sorteos`), `components/home/{Hero,OffersCarousel}.tsx`, `app/page.tsx`, `services/uploadGiveawayImage.ts` |

---

## C. Migrations (apply in this order)

### 1. `20261118000100_giveaways_core.sql`
- Tables: `giveaways`, `giveaway_eligible_levels` (FK `levels.level_number`),
  `giveaway_source_configs` (PK giveaway+source), `giveaway_purchase_rules`
  (PK giveaway; `eligible_statuses order_status[]` limited to received/shipped),
  `giveaway_purchase_tiers` (UNIQUE giveaway+min_value), `giveaway_steps`
  (UNIQUE giveaway+position), `giveaway_audit_log`.
- Constraints: slug format + unique index, text lengths, `ends_at > starts_at`,
  published ⇒ `published_at`, cancelled ⇒ reason, image URLs must be of the
  giveaway bucket. Index `giveaways_public_idx`.
- RLS: "Giveaways: admins read" on all seven; API write grants revoked.
- Storage: bucket `giveaway-images` (public, 3 MB, webp/jpeg/png/avif) + 4
  admin-only policies (insert under `giveaways/`, list, update, delete).
- Functions: `giveaway_effective_status`, `giveaway_is_public`,
  `giveaway_engine_config`, `giveaway_valid_image_url` (internal);
  `admin_save_giveaway(uuid, jsonb, timestamptz)`,
  `admin_set_giveaway_status(uuid, text, timestamptz, text)`.
- Depends on `is_admin()`, `profiles`, `levels`.

### 2. `20261118000200_giveaway_participants.sql`
- Tables: `giveaway_import_batches` (UNIQUE giveaway+request_id; partial unique
  one-active per giveaway+platform), `giveaway_import_records` (UNIQUE
  batch+normalized_username; username format CHECKs), `giveaway_calculations`,
  `giveaway_participants` (UNIQUE giveaway+identity_key; exclusion columns),
  `giveaway_entry_ledger` (UNIQUE calculation+participant+reason; bonus ⇒ krov).
- Indexes for listing, user lookups and ledger joins. RLS admins-read.
- Functions: `giveaway_active_batch`, `giveaway_assert_imports_open`,
  `giveaway_compute_result` (engine, internal), `giveaway_batch_summary`
  (internal); admin RPCs `admin_stage_giveaway_import`,
  `admin_append_giveaway_import_records`, `admin_finalize_giveaway_import`,
  `admin_apply_giveaway_import`, `admin_cancel_giveaway_import`,
  `admin_recalculate_giveaway`, `admin_set_giveaway_participant_exclusion`,
  `admin_list_giveaway_participants`, `admin_get_giveaway_participant`,
  `admin_get_giveaway_participants_overview`.
- Depends on migration 1, `auth.users`, `orders`, `profile_experience_events`.

### 3. `20261118000300_giveaway_draws.sql`
- `CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions` (already
  present on Supabase).
- Tables: `giveaway_draws` (UNIQUE giveaway+draw_number, UNIQUE request_id,
  ticket range CHECK), `giveaway_draw_entries` (PK draw+ordinal, UNIQUE
  participant / identity per draw, range = entries CHECK).
- Triggers: snapshot rows immutable (UPDATE/DELETE/TRUNCATE); draw rows only
  accept `result_published_at/by`.
- Functions: `giveaway_ticket_from_bytes`, `giveaway_public_label`,
  `giveaway_draw_result`, `giveaway_public_card` (internal);
  `admin_get_giveaway_draw_summary`, `admin_execute_giveaway_draw`,
  `admin_get_giveaway_draw`, `admin_list_giveaway_draw_entries`,
  `admin_set_giveaway_result_published`; public `get_public_giveaways(boolean)`,
  `get_public_giveaway(text)` (anon + authenticated).

### 4. `20261119000100_giveaway_winner_confirmation.sql` (winner confirmation)
- `giveaway_draws`: + `outcome` (pending | rejected | confirmed),
  `decided_at`, `decided_by`, `decision_note`. The 0300 `draw_number = 1`
  CHECK is replaced by `draw_number >= 1`. New CHECKs (outcome valid,
  pending ⇔ undecided, rejection needs a 5–500 char reason, note ≤ 500, only
  a confirmed attempt can be published) and unique indexes (one pending, one
  confirmed, identity once per giveaway).
- **Legacy draws** (made under 0300 = final winners) become attempt 1
  `confirmed`, decided at their draw time (guard trigger disabled for that one
  UPDATE inside the transaction).
- Triggers: `giveaway_draws_guard` replaced (decision once, publication only
  when confirmed, actor ids may only be nulled); new
  `trg_giveaway_participants_frozen` / `trg_giveaway_calculations_frozen`
  (no insert/change once a draw exists) and `trg_giveaway_draw_lifecycle` on
  `giveaways` (frozen engine fields, no unpublish, cancel only without a
  pending / confirmed candidate, `drawn` only with a confirmed winner).
- Functions: new `giveaway_has_draw`, `giveaway_redraw_pool` (internal),
  `admin_reject_giveaway_candidate(uuid, text)`,
  `admin_confirm_giveaway_winner(uuid, text)`; replaced (same signatures)
  `admin_get_giveaway_draw_summary` (adds `mode`, `attempts`,
  `rejected_count`), `admin_execute_giveaway_draw`, `giveaway_draw_result`,
  `admin_get_giveaway_draw` (current attempt), `admin_set_giveaway_result_published`,
  `giveaway_public_card` (winner only when confirmed + published).
- Depends on migrations 1–3.

Each file is idempotent (re-runnable), runs as one transaction, has a pre-flight
check for its predecessor and read-only verification queries at the bottom.

---

## D. Testing

### Executed (2026-11-18)
- **SQL** — all three migrations applied **twice** (idempotency) on a PGlite
  (Postgres 18 WASM) replica that emulates Supabase roles, default privileges,
  `auth.users`, `auth.uid()`, storage and pgcrypto. Suite
  `supabase/tests/20261118000100_giveaways_test.sql`: **ALL GIVEAWAY TESTS
  PASSED** (sections G1–G8, ~150 assertions). **Mutation testing**: 8 deliberate
  rule breaks (no admin check, modulo bias, refunded orders counted, excluded in
  summary, excluded in draw snapshot, no recalculation dedupe, rank ignored,
  mutable snapshot) — **each one makes the suite fail**.
- **Vitest** — 151 files / 2,134 tests pass (baseline before this work: 138 /
  1,965). `pnpm build` passes; ESLint clean on all touched paths; `tsc` shows
  only the 19 pre-existing errors (avatar route test, mapUserCoupon test). New suites cover
  the parser, weighted draw (vectors identical to SQL, exhaustive bias check,
  5/15/30 ⇒ 10/30/60 % by exact ticket counting, BigInt), status/ordering,
  schema + payload, tiers, errors, CSV, rich text, CR dates, deterministic
  formatting, public mapper, actions (authz for every action, no RPC before
  validation), upload route (origin, auth, gzip, malformed files, empty, zip
  bomb, replay, DB refusals), decants (query, params, toolbar), carousel
  (giveaways first, ended giveaway removed live, unchanged without giveaways),
  public components.
- **Browser** (dev server on TESTING, read-only): /decants (toolbar has only
  category + sort, stale `type/offer/wholesale` ignored, search + noindex),
  /products unchanged, /sorteos empty state (RPCs not yet applied),
  giveaway components on a temporary fixture route (since deleted). Found and
  fixed a hydration mismatch (ICU spacing in "a. m.") by moving giveaway UI
  to deterministic formatters.

### Executed (2026-11-19, winner confirmation)
- **SQL** — all four migrations applied twice on the PGlite replica; the suite
  (now G1–G9: pending candidate, nothing public while verifying, reject with
  reason, redraw from the frozen list minus rejected, re-numbered ranges,
  replay per attempt, confirm finalizes, decisions immutable, list frozen
  between attempts, no candidates left, cancel rules) prints **ALL GIVEAWAY
  TESTS PASSED**. **Mutation testing: 14/14** caught — the 8 above (the
  snapshot one retargeted at the migration-4 draw function) plus: rejected
  candidate back in the redraw pool, confirmation not finalizing, decisions
  mutable, list not frozen, pending candidate public, no pending-candidate
  guard.
- **Upgrade path** — migrations 1–3, then a draw made with the OLD 0300 draw
  function and published, then migration 4 applied twice: the legacy draw is
  attempt 1 `confirmed`, decision back-filled, still public, still final, the
  guard trigger re-enabled.
- **Vitest** — 152 files / 2,150 tests pass (new: draw panel states, request id
  renewed per attempt, reject/confirm actions, draw state). `pnpm build`
  passes, ESLint clean, `tsc` unchanged (19 pre-existing).
- **Browser** — draw panel in its three states (redraw form, pending candidate
  with contact + discard dialog, confirmed winner with history) on a temporary
  fixture route (deleted), desktop and 375 px (no horizontal overflow, no
  console errors).

### Not executed (blocked until the migrations are applied)
- The SQL suite on the real TESTING project (real Supabase, real data).
  Migrations 1–3 respond on TESTING (observed read-only through the public
  RPC on 2026-11-19); migration 4 is not applied there.
- End-to-end admin flows with a real admin session (create → publish → import
  → recalculate → exclude → draw candidate → reject → redraw → confirm →
  publish result) and storage uploads.
- True concurrency (two connections drawing at once): guaranteed by the row
  lock + unique constraints, but PGlite is single-connection, so not exercised.

---

## E. Testing-database instructions (TESTING `phhr…` only)

1. Supabase dashboard → project **KrovPerfumeria TESTING** → SQL editor.
   Confirm the URL contains `phhrvqqlvgapbiodwpwy` before running anything.
2. Run, one at a time, checking the verification queries at the bottom of each:
   1. `supabase/migrations/20261118000100_giveaways_core.sql`
   2. `supabase/migrations/20261118000200_giveaway_participants.sql`
   3. `supabase/migrations/20261118000300_giveaway_draws.sql`
   4. `supabase/migrations/20261119000100_giveaway_winner_confirmation.sql`
      (1–3 are already on TESTING; run only this one there)
3. Run `supabase/tests/20261118000100_giveaways_test.sql` (BEGIN … ROLLBACK,
   leaves nothing behind) AFTER migration 4. Expect `ALL GIVEAWAY TESTS PASSED`.
4. Optional: `pnpm update-types` (targets TESTING) — then the `giveawayRpc` /
   untyped-table casts can be replaced by generated types. Do not run it against
   production before production has the migrations.
5. Manual check with an admin account: `/admin/giveaways` → Nuevo sorteo →
   save → Publicar → Participantes: Recalcular, import a followers JSON →
   preview → Confirmar → ver desglose, excluir con motivo → move the end date
   into the past (edit) → Recalcular → Sorteo → Sortear candidato → Descartar
   (motivo) → Sortear nuevo candidato → Confirmar ganador → Publicar resultado
   → check `/sorteos`, `/sorteos/<slug>` and the home carousel.

Production: do not apply until reviewed on TESTING. The code degrades safely
without the migrations (no giveaways shown; admin shows "Falta aplicar las
migraciones…").

---

## F. Decisions taken (please confirm) and limitations

1. **Social validation**: only "is in the imported follower snapshot". Steps
   with validation `none` are informational, never verified, award nothing,
   and the page says so. No third-party API integration.
2. **Step participation value** is not stored: it is read from the linked
   source / purchase rule (avoids two numbers for the same thing).
   `Obligatorio/Opcional` is a public classification only — the engine cannot
   enforce cross-source requirements without identity linking.
3. **Imports close at `ends_at`** (no override). If the final follower export is
   taken after the end, extend the end date first.
4. **Admins never qualify**; wholesale accounts do. Confirmed e-mail required by
   default (per giveaway switch).
5. **Rank** is evaluated at calculation time (current XP), then frozen by the draw.
6. **Purchase amount** = `subtotal − discount` (shipping excluded); order date =
   `created_at`; counted statuses limited to received/shipped; refunded/failed
   payments never count; wholesale orders count unless excluded.
7. **/decants** now lists only products with a decant that can be poured now
   (previously also "Sin decants disponibles" cards). On TESTING that is 1 product.
8. **Public KROV winner label**: opted-in username, else "Nombre I.", else a
   hashed tag.
9. **Winner confirmation** (requested 2026-11-19): the draw picks a candidate;
   the admin confirms (answered) or rejects (reason required) it; rejected
   candidates never return; every redraw uses the list frozen by the first
   draw. Choices made here, please confirm:
   - no deadline / automatic rejection — the admin decides when to give up;
   - the confirmation note is optional, the rejection reason mandatory;
   - the number of attempts and rejected candidates is admin-only (not shown
     publicly). Rejecting is at the admin's discretion; the safeguard is the
     immutable, audited history of every attempt, reason and admin;
   - a giveaway can be cancelled after rejections, but not while a candidate
     is pending or once a winner is confirmed;
   - a rejected KROV candidate's other identities (their Instagram/TikTok)
     stay in the draw — identities are never linked.
10. Calculations keep history only when the result changes; storage grows with
    real changes, not with clicks.

## G. Readiness

| | |
|---|---|
| Implemented | Yes |
| Tested locally | Yes — Vitest, PGlite SQL suite + mutations, browser (fixture data) |
| Ready for testing-database migration | Yes |
| Verified against the testing database | **No** — migrations 1–3 are on TESTING (applied by the owner); migration 4 and the SQL suite not run there yet |
| Ready for production review | **No** — after TESTING verification and an end-to-end admin run |
