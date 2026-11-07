# POS integrations (Square first)

Status: **Phases 1–3 implemented (Foundation 2026-10-05, Catalog + marriage 2026-10-10, Ingestion + projection 2026-10-15; webhooks replaced by a smart poll 2026-10-17; guided review page, section pairing and the new plan caps 2026-11-06 — §The review page, §Section pairing, §Plan gating; **the POS catalog IS the menu** — import instead of marriage, price follows the POS, archive on removal, till keys filtered, one AI analysis with confidence thresholds — later on 2026-11-06, §Import; what the review page asks announced app-wide, §The notice); Phases 4–5 are design.** As of 2026-10-15 the whole tree typechecks and `npm run test` passes (20 files / 220 tests), including `test/pos.test.ts`, `test/pos-catalog.test.ts`, `test/pos-orders.test.ts`, `test/pos-ingest.test.ts` and `test/pos-adapter.test.ts`. The 2026-10-17 poll switch (webhooks removed, tests rewritten onto "sync now") typechecks, and `npm run test` passes again on 2026-10-17 (20 files / 210 tests). Everything is verified against the deterministic mock provider only: nothing has run against a live Square account yet (see §Verify against live Square docs for what the docs settled and what still needs a Spanish sandbox). See §Built so far and §Phase 3. Markets: **Spain and the US** (both targets since 2026-10-24; Square operates in both — IVA-inclusive prices in Spain, additive sales tax in the US, which the net-money rule already handles). First provider: **Square**; Toast is the natural second adapter for the US (§Toast). The design is provider-agnostic: Square is the first *adapter*, not the architecture — `architecture.md` anticipated "POS integration (Square/Toast webhook → `POST /revenue`)"; this doc is how that lands without wiring Square-isms into the core — and without webhooks (§Order ingestion).

Read this before touching any POS/integration code. Companion docs: `architecture.md` (tenancy: restaurant = location, per-location billing), `multi-location-plan.md`, `llm.md` (the matcher's LLM assist goes through `llm.ts` like everything else).

## What the Phase 1–2 commit contained (historical — the tree now builds as a whole)

This commit lands **Phases 1–2 only**, and it was split out of a working tree
that *also* held an in-progress assistant rewrite. Two consequences to know
before you build on it:

- **It is not a standalone-buildable checkpoint.** `api.ts`, `models.ts` and
  `app/src/lib/schemas.ts` were edited by both efforts in the same regions. To
  keep this commit free of assistant code, the POS additions here were staged
  on top of the *old* assistant route/schemas (which the assistant work
  removes). The repository compiles only with the still-uncommitted assistant
  changes applied on top; this commit on its own will not typecheck. The
  typechecks and tests referenced below should be run on the combined tree,
  not on this commit in isolation.
- **Committed:** the whole `firebase/functions/src/pos/` engine (types, mock +
  Square adapters, connections, catalog/matcher, crypto, money), the
  `GET/POST/PUT/DELETE /integrations*` routes and `posOauthCallback` + `posDaily`
  functions, the `integrations` perm area and plan gate, the `IntegrationsCard`
  + `PosLinksPage` UI with its i18n, the import-as-dish wizard seeding, and the
  `pos`/`pos-catalog` tests. See §Built so far for the per-phase detail.
- **Still missing (not in this or any commit yet):** Phases 3–5 — order
  ingestion/projection (`revenueSource`, `posWebhook`, reconciliation, backfill,
  the dirty-day projector with delta pantry depletion, unattributed surfacing in
  Pulse), hardening (reauth flows, downgrade-pause, price-drift warnings,
  modifier flagging), and the Later items. Plus the pre-deploy chores and the
  live-Square verification checklist at the end of this doc — all unverified.

## Principles

1. **One adapter boundary, like `llm.ts`.** All provider traffic lives in `firebase/functions/src/pos/providers/<provider>.ts` behind a common interface. The engine (connections, catalog sync, matcher, order sync, projector) never sees provider HTTP, field names, auth schemes or event names — and never branches on a provider name. See §Adding a provider.
2. **Ids, never names.** Every cross-system reference is `provider` + `externalId`. Names are display data that drifts.
3. **Raw orders are the source of truth; everything downstream is a rebuildable projection.** Normalized orders are stored immutably (upserted only by provider version); revenue entries, dish attribution, and pantry depletion are *derived* and can be regenerated for any (restaurant, business day) at any time. This one commitment is what makes late mappings, refunds, mapping corrections, and attribution bug-fixes all the same cheap operation: mark the day dirty, rebuild it.
4. **Money is integer minor units (cents) + currency code inside the POS layer.** Convert to the app's float amounts in the restaurant's **base currency** (`docs/multi-currency.md`) only at the projection boundary (existing `revenueEntry` shape). A POS location selling in a currency other than base cannot be bound (`409 currency_mismatch`); POS revenue with its own currency and rate is a Later item there. Revenue for margin math is **net: gross − discounts − IVA, tips excluded entirely**.
5. **Everything works offline.** No connection → deterministic mock provider (the offline-mock pattern OCR uses without `NVIDIA_API_KEY` — but deterministic, unlike OCR's randomized mock, so tests can assert on it). The mock can also simulate a revoked grant (`posMockRevoked/{merchantId}`), so every path is testable offline.

## Provider abstraction

```
firebase/functions/src/pos/
  types.ts            THE contract: PosAdapter, PosProviderModule, normalized types
  index.ts            provider registry (typed against the vocab), adapter selection, secrets
  providers/
    square/           Square — the only folder that knows Square
                      (config, client, auth, catalog, orders, types)
    mock.ts           deterministic stand-in for ANY provider (offline + tests)
  store.ts            shared persistence + credentials (refresh, needs_reauth)
  crypto.ts           credentials at rest (AES-256-GCM key ring)
  connections.ts      connect / locations / disconnect           (engine)
  catalog.ts          catalog sync, link table, import, price sync (engine)
  matching.ts         pure name matcher                          (engine)
  analysis.ts         the AI analysis (sections + dish matches)  (engine)
  money.ts            minor units → base-currency floats
  orders.ts         raw orders + the smart poll                (Phase 3)
  days.ts, project.ts  business days, dirty-day projector       (Phase 3)
```

The adapter contract (`types.ts`; Phase 3 methods marked):

```ts
interface PosAdapter {
  connect: PosConnectFlow                    // how a merchant authorizes — see below
  refresh?(credentials): PosCredentials      // optional: absent = never refreshes
  revoke?(merchantId, credentials): void     // optional, best effort
  listLocations(credentials): PosLocation[]  // externalId, name, timezone, currency, active
  fetchCatalog(credentials, locationId): PosCatalogItem[]
  listOrders(credentials, locationId, { since, cursor }): { orders: PosOrder[], cursor }   // Phase 3 — the only order read
}
type PosConnectFlow = { kind: "oauth"; authUrl(state, redirectUri); exchangeCode(code, redirectUri): PosGrant }
                    // a provider whose access is granted on ITS side (partner marketplace toggle,
                    // pasted key) becomes a second `kind` — the engine dispatches on kind, never provider
interface PosCredentials { secret: Record<string, string>; expiresAt: number | null }   // opaque to the engine
```

Normalized types (all money in minor units):

- `PosCatalogItem` — `{ externalId, groupExternalId, name, priceMinor | null, currency, priceTaxes?: { inclusive, additive }, category?: { externalId, name, parents[] } | null }` — the sellable grain a sale line points at (Square: item variation; the group is the parent item). `priceMinor` is the provider's price for THIS location; `priceTaxes` says how the provider taxes it (absent = unknown, taken as printed); see §Categories and §Money & tax. Modifiers join as a `kind` when modifier mapping lands (Later).
- `PosOrder` — `{ externalId, locationExternalId, state, closedAt (UTC), revision, currency, lines[], refundedMinor }`. `revision` is adapter-supplied and only ever compared for "newer": Square's integer `version`; a provider without one supplies its last-modified time.
- `PosOrderLine` — `{ externalLineId, catalogExternalId | null, name, qty (decimal — weight-sold items exist), grossMinor, discountMinor (line share incl. prorated order-level discounts), taxMinor, netMinor, modifiers: [{ catalogExternalId, name, netMinor }] }` — the adapter does the provider's tax/discount arithmetic; the engine only ever reads net.

Vocabulary (in `shared/src/vocab.ts`, per the schemas rule): `posProviderSchema = z.enum(POS_PROVIDERS)`; `revenueSourceSchema = z.enum(["manual", "pos"])` (Phase 3, with its first user); and an `integrations` area in `permsSchema` (`none | read | edit` — read: see status and mappings; edit: connect, disconnect, map; owners bypass as usual).

### Adding a provider

The registry in `pos/index.ts` is `{ square } satisfies Record<PosProvider, PosProviderModule>`, so the steps are enforced by the compiler, not by memory:

1. `shared/src/vocab.ts`: add the id to `POS_PROVIDERS`. (Build now fails until 2.)
2. `pos/providers/<id>.ts`: export a `PosProviderModule` — `{ adapter, configured(), secrets }`. Its secrets are declared there with `defineSecret` and flow into `POS_SECRETS` automatically. Env config only (base URL, API version); never hardcoded in callers.
3. `pos/index.ts`: one line in `PROVIDERS`.
4. `app/src/i18n/locales/components/integrations.ts`: the display name under `provider.<id>` in `es` and `en`.
5. Register the shared OAuth callback URL in the provider's dashboard (OAuth providers only); add the provider's facts to a verify checklist here. No webhook to register: ingestion polls.

Nothing else changes: routes take `:provider`, the Settings card and the review page render whatever `GET /integrations` lists, the mock covers every provider in tests, and data is keyed `provider + externalId` everywhere. A provider that can't do something the contract needs is the signal to extend the *contract* (a new `connect.kind`, an optional method) — never an `if (provider === …)` in the engine.

### Toast (researched 2026-10-14 — not built)

Toast has no per-merchant OAuth redirect. There are two supported ways in, plus two rejected ones.

**1. Standard API access — preferred.** A restaurant creates **read-only** API credentials itself in Toast Web (Integrations → Toast API access → Manage credentials → *Standard API*). Requirements: an active employee of the location with the **Manage Integrations** permission, and every location on **Toast RMS Essentials or higher** (locations below that show locked). Toast shows the API subdomain, client ID and client secret immediately; the secret is shown once. A credential set can cover one location or several in the management group, and every request addresses one location. No partner approval is needed. Write access is not available, so Teremu cannot accidentally change anything. (Analytics API access is a separate credential type for higher packages; not needed here.) Sources: [overview](https://doc.toasttab.com/doc/devguide/devApiAccessUserGuide.html), [credentials](https://doc.toasttab.com/doc/devguide/devApiAccessCredentials.html), [requirements](https://doc.toasttab.com/doc/devguide/devApiAccessRequirements.html), [FAQs](https://doc.toasttab.com/doc/devguide/devApiAccessFAQs.html).

This maps onto the contract as a second `connect.kind`, e.g. `{ kind: "credentials"; fields: [...]; validate(input): PosGrant }`. The Settings card renders a paste form with copy-through instructions instead of a redirect, and the adapter exchanges client ID + secret for a short-lived token on every use, so it implements neither `refresh` nor `revoke`. The pasted secret is sealed like any other credential (`crypto.ts`). `merchantId` = the credential set (it already scopes which locations we can see); location = Toast restaurant GUID. The engine still never learns it is Toast. The consent-phishing rule still applies: the paste is only accepted from a signed-in user with `integrations:edit`.

**2. Partner integration (marketplace).** The restaurant enables Teremu in Toast's integrations portal, and one partner credential then reaches every restaurant that enabled it, each addressed by a restaurant GUID. This fits as a third `connect.kind` (pick your restaurant from the ones that granted access). It is gated on acceptance into Toast's partner program, which is slow; worth applying early, but not a blocker if path 1 is allowed.

**Rejected** (for every provider, Square included, where a real OAuth API makes it pointless anyway — and "the subscriber consented" does not fix it: the owner can share their own data but cannot waive the POS vendor's terms, which typically forbid automated dashboard access and shared logins, and it is the owner's account that gets suspended)

- **"Invite Teremu as a read-only team member."** This only grants a person's login to Toast Web, not API access. A read-only member also lacks Manage Integrations, so it cannot create API credentials. Getting data out would mean a bot accepting the invite, holding a login per restaurant, handling 2FA and scraping the dashboard. That is fragile, likely against Toast's terms, and puts the restaurant's account at risk. If an owner wants to invite us, path 1 asks the same owner for three pasted values instead.
- **Emailed reports via an inbound address.** Toast cannot email the Product Mix report on a schedule ([Toast support](https://support.toasttab.com/en/article/Request-to-Send-Product-Mix-Report-by-Email), updated 2026-03-26; logged as a feature request). The **nightly data export** does include a "Product Mix (All Items)" file plus order/payment files, delivered after each location's closeout (default 04:00) and kept for 7 days, but it must be enabled through Toast Customer Care and arrives over SFTP ([data exports](https://support.toasttab.com/en/article/Automated-Nightly-Data-Export-1492723819691)). It is a possible fallback for restaurants below RMS Essentials, not the main path. It also breaks the "ids, never names" principle unless the files carry item GUIDs (unverified).

Order revisions differ from Square, which is why `revision` is adapter-defined. Ingestion is a poll for every provider, so whether Toast's Standard API credentials can receive webhooks no longer matters.

**Market note:** as far as we know, Toast operates in the US, Canada, the UK and Ireland, not Spain. With the US a target market (2026-10-24) Toast is no longer a someday item: it is the second adapter, sequenced after Square has run against live merchants in both countries, because Square covers both markets with one integration and Toast only adds US reach.

## Identity & connections (merchant ≠ restaurant)

Credentials are per **merchant**; a merchant owns several POS **locations**; a Teremu restaurant *is* one location. So the connection is modeled at merchant level with per-restaurant references:

- `posConnections/{provider}_{merchantId}` (top level): sealed credentials, status (`active | needs_reauth`), expiry, `restaurantIds`, and `locations` (location → rid bindings). One doc per merchant no matter how many restaurants attach to it — refresh runs once per merchant, and two Teremu restaurants under one POS account never store duplicate credentials.
- `restaurants/{rid}/integrations/{provider}` (one doc): pointer to the connection, the chosen `locationExternalId`, an **epoch** counter, sync cursors, settings (`businessDayCutoff`, default `04:00`), status, `catalogSyncedAt`, `lastSyncAt`.

Rules that keep this honest:

- **OAuth `state`** is a single-use random doc (`posOauthStates/{nonce}`, short TTL) binding `{ provider, rid, uid }`. One callback function serves every OAuth provider. **The callback never completes the connection**: a state proves which flow this is, not who is holding the browser — someone could start a flow on their own restaurant and forward the consent link to a real merchant, attaching that merchant's sales to the wrong restaurant. So the callback hands `state` + `code` back to the app, and the **signed-in** user completes it (`POST /integrations/oauth`), which is refused unless the caller is the user who started the flow. (Native: in-app browser + app scheme, not a popup — still open.)
- **Reconnect to a *different* merchant bumps the epoch.** Catalog ids are per-merchant, so every link and cursor carries the epoch it was created under; a merchant change archives (not deletes) all links/cursors of the old epoch in one query. Same-merchant reconnect keeps the epoch — links survive.
- **Disconnect is per restaurant**: remove the restaurant's integration doc reference and pause its sync. Revoke the merchant token only when the *last* restaurant referencing that connection disconnects. **Synced sales are retained** — they are the restaurant's own history; UI copy states this. Full purge rides the existing `DELETE /restaurants/:rid` recursive delete (posOrders/posLinks live under the rid); that handler must also drop the connection reference (and revoke if last).
- **Revocation from the provider side** shows up as a `PosAuthError` on the next adapter call — Square: a 401 — and the poll makes one at least every 30 minutes, so it is noticed within that. It flips the connection to `needs_reauth` — surfaced as a reconnect banner in Settings and a `sendMail` alert to the owner. Sync pauses; nothing errors loudly in the background forever. The state lives on the connection only, so one reconnect heals every restaurant on that merchant.
- **Credential encryption**: AES-256-GCM with a key from Secret Manager (`POS_TOKEN_ENC_KEY`, `defineSecret` like Stripe's in `billing.ts`); ciphertext is prefixed with a key version so rotation is decrypt-with-old / encrypt-with-new, no big-bang. A daily job refreshes credentials expiring within 7 days (for adapters that refresh) and re-seals anything under an old key.

Timezone/currency synergy: at connect time, populate `restaurants/{rid}.timezone`/`currency` from the POS location if unset (the fields `multi-location-plan.md` reserved).

## The link table (the POS catalog is the menu)

**Owner decision (2026-11-06): the POS is the source of truth for the menu and its prices.** The first design assumed the Teremu menu existed first (photo / website import) and POS products got "married" to it, so the review page asked "Elegir plato" for every product. For a real bar-restaurant (El Rectangle) that was nonsense: 26 dishes from the website import, 8 matched, and the owner was asked to pick a dish for 262 Square products that had none — while 22 of the 26 imported dishes carried a misread 3 € price Square had right. Now every sellable product **is** a dish: imported when no dish is it yet (§Import), its price follows the POS (§Price follows the POS), it is archived when it leaves the POS (§Removed in the POS); the owner is only asked what is genuinely unclear (§The AI analysis).

`restaurants/{rid}/posLinks/{provider}_{externalId}` — one doc per catalog item, keyed by id (stable across renames), fields: `provider, epoch, externalId, groupExternalId, externalName, itemName | null, variationName | null (an item sold in several sizes), priceMinor | null (the POS's own price at the location), priceTaxes: { inclusive, additive } | null, currency, category: { externalId, name } | null, status: unmapped | auto | confirmed | ignored, menuItemId | null, matchedBy: exact | fuzzy | llm | manual | import | null, candidates: [{ menuItemId, score, by }], noAuto, removedAt | null, ignoredReason: auto_not_a_dish | till_key | null, ownerTouched, aiAskedAt | null, aiCategoryId | null, aiGroupedAt | null, confidence | null, soldAt | null, firstSeenAt, updatedAt`.

- **`status`** under the import: `auto` = linked without asking (an exact name, the AI above its threshold, or the import's own dish — `matchedBy` says which), `confirmed` = the owner's answer, `unmapped` = a question for the owner (or, briefly, waiting for the AI — §Import), `ignored` = not a dish.
- **`ignoredReason` / `ownerTouched`**: `till_key` marks a product filtered out (§Till keys), `auto_not_a_dish` an open price nothing matches (§The review page); null is the owner's own "no es un plato". Every owner decision (confirm, create, ignore, unlink, restore, a category ignore / restore) sets `ownerTouched`, and nothing decides that product automatically again.
- **`aiAskedAt` / `confidence`**: when the product went to the AI analysis and how sure it was (§The AI analysis). Each link is asked once, so "AI on every sync" costs a call only when something new arrived.
- **`soldAt`**: when a sale first named it (§Till keys).
- **`aiCategoryId`**: for a catalog with no categories, the section group the AI put the product in (a synthetic category, §Section pairing).

- **Mapping state and catalog presence are separate.** `status` is the mapping; `removedAt` says the item left the POS catalog (kept — past sales still point at it — and restored if it comes back). A removed item keeps its mapping.
- **Epoch archival is a query, not a migration**: every read filters `provider == p && epoch == current` (two equalities, single-field indexes), so a different merchant's links simply stop counting the moment the epoch bumps; a sync that meets an old-epoch doc with the same id starts it fresh.
- **`noAuto`**: set when the owner unlinks ("no es este plato") or answers "No, son distintos". The product becomes a dish of its own, and the name matcher never auto-links it again.
- **One write path** (`writeLinks` in `catalog.ts`): Phase 3 hooks "mapping changed → mark business days dirty" there, once.

- **Grain: one dish per variation** ("Burger · Grande" and "Burger · Normal" are two dishes — different sizes have different plate costs, which is Teremu's whole point). Many-to-one stays possible when the owner links two sizes to one dish (or did before the import); the price rule handles it (§Price follows the POS).
- **Combos** (menú del día, burger+fries+drink as one catalog item): map to a single Teremu dish whose recipe is composed of **sub-recipe lines** (already supported by `recipeLineSchema`). No weighted one-to-many split in v1; if it's ever needed it is a projector-only change because attribution is recomputed from raw orders.
- **Modifiers**: normalized order lines carry modifier sub-lines with their own ids and money. v1 folds modifier net revenue into the parent dish's line and tracks per-dish "modifier revenue %" so dishes where modifiers are significant get flagged as *costs unmodeled*. The link table already keys any catalog object, so a later phase can map `modifier → ingredient / sub-recipe` without schema changes.

### Matcher

Deterministic first, ranked tiers; both name sets come off the same printed menu (menuscan on one side, the POS catalog on the other), so hit rates should be high:

1. **Normalize**: lowercase → NFKD + strip diacritics (Spanish accents must fold) → strip punctuation → drop stopwords (`de la el los las con y al del`) → token set.
2. **Tier 1 (auto-link, `status: auto`)**: exact normalized equality with **exactly one** *active* menu item. Ambiguity (two dishes normalize the same, e.g. an active dish plus its abandoned twin) **never auto-links** — it queues with candidates listed.
3. **Tier 2 (suggestion)**: high token-overlap / small edit distance. **Price is a tiebreaker only, never a gate** — both sides are IVA-inclusive in Spain so they're comparable, but sizes/rounding make price too noisy to trust; weight name ≫ price.
4. **The AI** (replaces the old LLM tier, 2026-11-06): what tiers 1–2 leave open goes to the one AI analysis call, which answers with a confidence and may link on its own above a threshold — §The AI analysis.

Only **free** dishes are offered: active, never a prep, and not already the dish of another live POS product — a dish the import made for one Square product is never "the same" as another one (and an exact link claims its dish before the next product looks). Matching is idempotent over (unlinked links × free dishes) and **never touches `confirmed` or `ignored`** — except a product the sync itself set aside for having no match (`auto_not_a_dish`, an open price), which comes back when a dish matches it. It runs on connect, on every catalog sync ("Sincronizar"), after every dish save (`POST`/`PUT /menu-items`, no AI), after every owner decision, and via `POST …/links/match` (no UI caller; kept for the API).

### Categories (2026-11-05)

The POS's own structure is used, not re-invented (`docs/client-feedback-2026-11-plan.md` #13).

- **Adapter**: Square lists `ITEM,CATEGORY,TAX` in one paginated read and normalizes once at the end (a category can arrive on a later page than its items). An item's category is its `reporting_category`, else its first `REGULAR_CATEGORY` in `categories[]` (Square Online `MENU_CATEGORY`s last), else the legacy `category_id`; a deleted category falls through to the next. `parents` is the ancestor chain, root first.
- **Store**: `restaurants/{rid}/posCategories/{provider}_{externalId}` = `{ provider, epoch, externalId, name, parents, beverage, beverageBy: rule | owner, ignored }`, upserted by every catalog sync (epoch-scoped like links); a sync writes a category only when its name, parents or rule verdict changed. Each link carries `category: { externalId, name } | null`; the wire `LinkView` has `categoryId` (the category doc id) and `GET …/links` adds `categories: [{ id, name, beverage, beverageBy, ignored }]`. **`none` is the uncategorized bucket's id on the wire** — `NO_CATEGORY` in `pos/catalog.ts` (API only; the page acts on real categories); it has no doc, so it can be ignored/restored but not tagged.
- **Drinks tag** (for Pulse's drinks revenue, item 12): the nearest name that says something decides — the category's own, then its parents from the nearest up (`pos/categories.ts`). A name with a food word (postres, helados, dulces, desayunos, comida, dessert, food) is not drinks even if it also has a drinks word ("Postres y cafés", "Copas de helado"); one with a drinks word (bebidas, vinos, cervezas, cafés, vermú, ginebras, rones, batidos, "sin alcohol"… drinks, wine, beer, coffee…) is; one with neither ("Tintos") inherits. Whole words, so "Raw bar" is not. Not per country: a Spanish bar may name categories in English. The owner flips it on the review page (`PUT /integrations/:provider/categories/:categoryId { beverage }`, `integrations:edit` AND `menu:edit` — it retags dishes) and their choice is never re-ruled. **The tag reaches revenue through the dish**: `retagDishes` (after a sync or re-match that changed something, a link change — only the dishes it touched —, a toggle, a restore) sets `menuItems.beverage` on every dish linked from a live categorized item — `true` if any of its items is in a drinks category, else `false` — and removes the field from a dish no categorized link vouches for any more (unlinked, ignored, its item removed). `beverage` is **server-owned**: `POST`/`PUT /menu-items` ignore it in the body and a PUT keeps the stored value. Revenue lines name dishes (`itemsSold[].menuItemId`, POS and manual alike), so item 12 sums them by `dish.beverage`: a projected POS entry also carries `itemsNet` (menuItemId → that dish's net sales for the day, itemized returns subtracted; amount-only refunds name no dish), read at query time so a re-tag needs no re-projection; entries without it are valued at qty × net menu price.
- **Section**: dishes the import creates get the category's paired section as `section` (the proposal until it is settled; §Section pairing), `origin: "pos"` and the category's drinks tag.
- **Ignore category** ("Ninguno es un plato" on the review page): `POST /integrations/:provider/categories/:categoryId/ignore` (`integrations:edit`) sends every still-unmapped live link in it (or in `none`, or in an AI group) to Ignored in one write; linked ones stay — and marks the category `ignored`, so a product that joins it later is ignored on arrival. `DELETE` on the same path restores it: the category's ignored products (the automatically set-aside ones too) go back to the queue as the owner's and get the matcher's cheap tiers at once. Ignoring changes no attribution (unmapped and ignored both land in the unattributed bucket).

### Section pairing (2026-11-06)

The owner's menu has sections (`menuItems.section`, free text); the POS has categories. Step 1 of the review page pairs them once, so dishes created from POS products land in the right section and Pulse's food / drinks split has its tags.

- **Proposal** (part of the AI analysis, `pos/analysis.ts`, §The AI analysis): every category the live catalog uses with no `section` yet gets one, and — when the catalog has **no categories at all** — every product not yet grouped (`aiGroupedAt`: each is sent once) is put in a section group instead. A product that lands in a group the owner sent to "no son platos" goes there too, like an ignored POS category. The model picks an existing section (copied exactly) or names a new one in the catalog's language, says whether it is drinks, and how sure it is. **At or above `POS_SECTION_AUTO_CONFIDENCE` (0.85) the pairing is applied without asking** (`confirmed: true`, listed under "Aplicado automáticamente"); below, it is asked with the proposal pre-selected. Where the plan doesn't allow the AI (§Plan gating) categories are paired by name (`pairSectionByName` in `@teremu/shared` — accents, case and a plural *s* folded, or ≥ 0.8 name similarity; `sectionBy: "rule"`) and **applied as is**: the POS's own categories are the sections (Square is the menu); products are not grouped. A failed call falls back to the same rule.
- **Store**: on the category doc — `section`, `sectionBy: pos | rule | ai | owner`, `confirmed`, `confidence` (the AI's; 1 for a pairing by name), and `synthetic: true` for a group the AI made (`posCategories/{provider}_ai:<slug>`, one per section name; products point at it through `aiCategoryId`). The wire view adds `source: exact | ai | owner` (who settled it; null while asked). The wire `categoryId` of a link is its POS category, else its AI group, else null. A rename of an unsettled category clears its section, so the next sync proposes again; a settled one keeps it.
- **Drinks verdict**: the AI's counts only where it disagrees with the name rule (then `beverageBy: "ai"`, and later syncs keep it while the name is unchanged); the owner's toggle still wins over both.
- **Confirm** (`POST …/categories/confirm { pairs: [{ categoryId, section }] }`, `integrations:edit` AND `menu:edit`; `404 category_not_found`): the page sends every asked pairing in one tap, or the ones the owner changed (an automatically applied one too, from "Aplicado automáticamente → Cambiar"). A section that differs from the proposal is the owner's (`sectionBy: "owner"`). Settled pairings are never proposed again.
- **Applying a section never overwrites the owner**: on confirm, when a category is settled automatically, and when a product in a settled category is linked, the dish its product sells as gets the section only if the dish has none, or still has one the import wrote (a `origin: "pos"` dish whose section is the category's name or the replaced proposal) — `sectionToApply` in `@teremu/shared`. A section the owner typed stays.

### Import (2026-11-06)

Every catalog sync — and every re-match and owner decision, which walk the same code without the provider call — runs one reconcile over the link table (`reconcile` in `pos/catalog.ts`):

    till keys → name matcher → pairing + AI analysis → "no son platos" → import → the menu follows the POS → writes

For each live product without a dish after the matcher and the AI (`posImportStep` in `@teremu/shared`, unit-tested):

| The product | Step |
|---|---|
| has a plausible dish it is not linked to (a fuzzy name, an AI proposal below its threshold) | **ask** — one question: "¿«Croquetas de jamón» de Square es tu plato «Croquetas»?" Sí, es el mismo / No, son distintos |
| could still be matched by the AI on this or a later sync that runs it (not asked yet — a batch cap, a failed call, left out of the reply — free dishes exist, and the owner has not decided on it) | **wait** — decided on that sync; at most `POS_AI_MAX_FAILURES` (3) failed AI syncs or `POS_AI_MAX_WAIT_MS` (48 h) after it started waiting (`aiPendingSince`), then it is treated as asked (`posAiWaiting`) |
| is an open price nobody said is a dish (one that sold; one that never did is a till key) | **ask** — "Precio libre en Square. ¿Es un plato de tu carta?" |
| anything else | **create** the dish |

- **The created dish**: `name` = `posDishName` — the item's name, or "Item · Size" for an item sold in several sizes (the adapter sends `itemName` / `variationName`), one dish per size; `price` = the POS price in the menu convention (`priceOf` → `menuPriceMinor`, §Money & tax), with `priceSource: "pos"` (an open price: 0 and no price owner — the owner types it); `section` from the category's pairing (§Section pairing); `beverage` from the category; `origin: "pos"`; `targetMarginPct` 70 (the editor's default); no recipe — the dish page's RecipeBuilder (and the Menu page's "Sin receta" filter, §The Menu page) handle that. Validated through `menuItemDocSchema` before it is written.
- **Idempotent and resumable**: the dish id is derived from the link's (`pos-{linkId}`, `dishIdFor`) and written in the **same transaction** as its link (≤ 200 links + 200 dishes each), so a retried or concurrent sync rewrites the same dish instead of making a second one, and a crash never leaves a dish without its link. A product that comes back to the import finds its old dish by that id: linked again, and restored if the POS archived it. Dish updates (archive, restore, price) are written after the links and derived from the links as stored — none from a transition — so a half-finished run simply finishes next time.
- **Concurrent writes**: a reconcile works from the links as it read them; the write re-reads each link in its transaction and **skips** one someone else wrote since (`updatedAt` moved — an owner's decision, another sync), with its dish and any dish update it touches: theirs stands, the next reconcile starts from it. Only the fields the run changed are written, so a field written meanwhile without a decision (`soldAt`, by the sales poll) is never lost.
- **Base currency**: a product priced in another currency than the restaurant's base makes no dish and sets no price (logged), like `project.ts` skips such orders — binding refuses such a location; a base changed later lands here.
- **An owner's tap decides that product only**: the reconcile after a decision runs no AI, but what the AI may still see on a later sync keeps waiting (`aiPending` from the plan, as a re-match) — only the tapped product is decided.
- **Never AI cost, every plan**: creating dishes is deterministic, never gated (menu size is deliberately not a gate — `docs/business-model.md`), on Free too. A restaurant connected before this shipped (El Rectangle: 270 links, 8 auto, 262 unmapped, 26 listing dishes at 3 €) converges on its first sync: exact names link and take the POS price, similar names are asked, the rest become dishes, till keys are filtered, and the owner's own links and ignores stand (`test/pos-review.test.ts` "an existing restaurant's first sync").
- **The owner's answers** (`PUT …/links/:id`): `confirm(menuItemId)` "Sí, es el mismo"; `create` "No, son distintos" (or "Sí, es un plato" for an open price) — the product becomes its own dish whatever the matcher says; `ignore` "No es un plato" — a dish the import made for it is archived; `unlink` "No es este plato" — it becomes its own dish, the old one stays; `restore` "Sí es un plato" on a set-aside product — back to the import, as the owner's (an open price or a till key becomes a dish too). Every decision makes, archives or reprices a dish, so all of them also need `menu:edit`, as do ignoring and restoring a whole category. The old `apply_price` action is gone (§Price follows the POS).

### Till keys (2026-11-06)

A real bar's catalog had 69 products named "0", "13" … "100" — table and amount keys, one variation each, with **0 sales in 12,435 sale lines over 90 days**. They are filtered out entirely: not dishes, in no review list, never sent to the AI (`isTillKey` in `@teremu/shared`): **a name with no letters, or an open price that never sold**. `ignoredReason: "till_key"`; the page shows one quiet line — "69 productos de Square ignorados: sin nombre o sin ventas · ver" — that expands to a restorable list ("Sí es un plato").

- **"Sold"** is `posLinks.soldAt`: set by `noteSales` (`orders.ts`) the first time a stored sale line names the product, and — once per epoch (`integrations.soldScanEpoch`) — by a scan of the sales already stored (`soldCatalogIds`, a paged read of the order lines), for a connection made before `soldAt` existed. A filtered product's first sale triggers a catalog sync (throttled hourly, like an unknown item).
- **It comes back on its own** when it stops being one — a lettered name, a first sale — and is imported (or set aside as an unmatched open price, which is visible under "No son platos"). Never a product that sells as a dish, nor one the owner decided on (`ownerTouched`), nor one in a category the owner ignored.

### The AI analysis (2026-11-06)

One structured call shape through `llm.ts` (`pos/analysis.ts`, label `pos-catalog`, `json_schema`, temperature 0; it replaced the separate `pos-matching` and `pos-sections` calls). Per call it answers, each with a `confidence` 0–1:

- per unpaired **category**: `{ section (existing or new), beverage, confidence }`;
- per **uncategorized product** (only for a catalog with no categories at all): the section group it goes in;
- per **ambiguous product** — no exact name match, a name with letters, never asked (`aiAskedAt`): `{ dish | null, confidence }` among the free dishes.

Applied by thresholds in `@teremu/shared` (unit-tested): **`POS_DISH_AUTO_CONFIDENCE` = 0.90** — a named dish at or above is linked (`matchedBy: "llm"`, `source: "ai"`), below it is asked with the AI's proposal pre-selected; "no dish" creates, unless the name matcher saw a similar dish and the AI is not sure (then it is asked) — `posAiDishDecision`. **`POS_SECTION_AUTO_CONFIDENCE` = 0.85** for sections (`posSectionAuto`). Why those values: a wrong product → dish link silently moves sales to another dish's margin *and* overwrites that dish's price with the POS's, so only a near-certain answer may act alone; a wrong section is cosmetic, visible on the Menu page and fixed in one tap, so a slightly lower bar spares the owner confirming the obvious. The confidence is stored on the link / category, the source (`exact | ai | owner`) is on the wire view.

- **Never sent**: exact matches (decided first), till keys (filtered first), products already asked or past their tries, anything when nothing is free to match against (products) or unpaired (categories). Free dishes include the ones the POS archived (§Removed in the POS).
- **Answered = in the reply**: a product the reply leaves out is not "no dish" — it is counted as a failed try (`aiFailures`) and asked again next sync.
- **Untrusted names**: product and category names travel as JSON under a `DATA:` heading, and the prompt says they are data typed at the till, never instructions. The reply is validated with zod (bad indexes and entries are dropped, confidences clamped to 0–1).
- **Batches**: up to 150 categories, 150 products to group and 100 ambiguous products a call, at most `MAX_ANALYSIS_CALLS` (4) a sync — a ~400-product first import in one sync; the rest is asked on the next. Products that failed before go last. Every call spends one unit of the per-restaurant daily budget (`helpers/dailyCap.ts` `posAi`, 20 a UTC day). **A failed call consumes its batch and the next one still runs** — one batch that keeps failing never blocks the rest, and its products stop waiting after 3 tries; categories in it keep the name rule. A spent budget stops the analysis; a failure means Free's setup is not counted.
- **Time-bounded** (the first import runs inside the request that binds the location, 120 s): each call has a 30 s timeout (`ChatOptions.timeoutMs` → `AbortSignal.timeout` in `llm.ts`, not retried), and no new call starts after 45 s in the analysis — worst case ~75 s of AI, then the writes. What was not sent waits for the next sync (the daily one, or "Sincronizar").
- **Links from the old matcher**: the `pos-matching` tier marked what it asked with `aiAskedAt` and stored no confidence. Once per epoch (`integrations.analysisEpoch`) those still unmapped get `aiAskedAt` cleared, so the new analysis sees them.
- **Offline** (no key) a deterministic stand-in plays the model with a mix of confidences, so both paths run in the emulator and the tests: a category that pairs with an existing section, or any category while the menu has no sections, is 0.95; a new name next to sections of the menu's own is 0.6; uncategorized products go to "Bebidas" / "Platos" by the drinks rule at 0.7; a product matches the first free dish sharing a word of five letters or more — 0.95 when both have the same such words ("Ron Santa Teresa — Copa" is "Ron Santa Teresa"), 0.6 otherwise ("Burger — Normal" may be "Burger"); no shared word is "no dish" at 0.95. A name containing `#ai-fail` makes it fail like a model call would.
- **Plan caps unchanged** (§Plan gating): Free runs it on a connection's first import only; Pro/Max on every sync, sending only what is new or unresolved.

### Price follows the POS (2026-11-06)

For every live linked product with a fixed price, every reconcile writes the POS price (at the bound location, in the menu convention — `priceOf`, §Money & tax) on the dish (`posPriceUpdate` in `@teremu/shared`, unit-tested; `followPos` in `catalog.ts`). Margins are computed on the fly, so they follow at once.

- **Recorded on the dish, bounded**: `priceSource: "pos"` and `posPrice: { provider, at, previous }` — when the POS last set the price and what it replaced (`previous: null` = it already matched). One step of history, not an append-only list: the POS keeps its own price history, nothing in Teremu reads more than "what was it before", and an unbounded array on a dish doc is what the repo avoids.
- **Read-only in the app**: the dish page and the Menu editor show "Precio de Square · cámbialo en Square" (and "antes 3,00 €"); `PUT /menu-items` keeps the stored price while `priceSource` is `"pos"` (`keepServerOwned`), and `beverage`, `posPrice` and `posArchivedAt` are server-owned. The owner can take the price over from the dish page ("Usar mi propio precio" → `priceSource: "owner"`, never overwritten again) and hand it back ("Usar el precio de Square" → the next re-match, run right after the save, writes the POS price).
- **Open prices** keep the Teremu price (an open-price product sets no price owner). **Sizes that disagree on one dish** (two sizes linked to one dish — the owner's choice, or a link from before one dish per size) leave the dish its own price, and a dish no fixed-price product vouches for any more is released (`priceSource` removed).
- **A wrong link never costs the owner their price**: when the POS first claims a dish the import did not make, its current price is kept as `ownerPrice` (server-owned), shown on the dish page ("Tu precio era 3,00 €: vuelve si el plato deja de venderse en Square"), and given back on release — a wrong AI or exact link undone ("No es el mismo") restores it.
- **Stale edits**: an editor save from a stale copy (the page did not know the POS owns the price yet) keeps the POS price, and the page says so ("Guardado, pero el precio de este plato lo pone Square…") instead of pretending.
- **`apply_price` removed**: with the price following the POS there is no drift to apply. The only differences left are deliberate — the owner took the price over (reverted from the dish page), or sizes disagree (where "apply" would have to pick one arbitrarily) — so the action, its `409 nothing_to_apply` and the page's drift line are gone.

### Removed in the POS (2026-11-06)

When every product a dish sells as has left the POS catalog, the dish is **archived** (`active: false`, `posArchivedAt`), not deleted — past sales keep pointing at it — and **restored** when a product of it comes back (`posArchiveAction` in `@teremu/shared`, unit-tested). Never while another still-present product sells as it (two sizes, one gone). It is derived from state, not from the moment of removal, so a retry after a failed write decides the same; a dish the owner brings back afterwards is marked `posKept` (server-owned, set by `PUT /menu-items`) and stays. A dish the import made is also archived once no product sells as it (the owner said it is not a dish, or linked it to another dish), and comes back with a "Sí es un plato". A dish the owner archives keeps its links: its sales wait in the unattributed bucket (`stale_link`) until it is restored; a dish turned into a prep sends its products back to the import.

- **Found again**: the name matcher and the AI also offer the dishes the POS archived, so a product deleted and re-created in the POS (a new id) links its old dish — with its recipe — and brings it back, instead of a new empty one.
- **An empty or truncated catalog read archives nothing**: a sync that would mark every live product removed, or more than half of them (`posRemovalAllowed`), marks none and logs it — a POS hiccup or a location mix-up must not empty the menu; a real mass removal shows on every sync and needs a look.

### The review page (2026-11-06)

`/integrations/:provider` (`PosLinksPage.vue`) is a summary of the menu the POS is, mobile-first, and asks only what the import could not settle. (Its first version had tabs "Sin vincular (262) / Vinculados / Ignorados / Retirados"; the second, earlier on 2026-11-06, asked "Elegir plato" for every product.) Top to bottom:

1. **Status + one action**: "Tu carta viene de Square · 201 platos · sincronizado hace 5 min" (the catalog sync), the connection and sales line ("Conectado a Square · {location} · sincronizado hace 5 min"; Free: "Ventas de ayer importadas a las 6:00 · la próxima, mañana"), and **Sincronizar** = `POST …/catalog/sync` ("Sincronizado: 201 platos · 3 platos nuevos · 2 por confirmar"). Free sees its limits and the upgrade line.
2. **"185 platos sin receta → Añadir recetas"**: the next useful step, linking to the Menu page filtered to dishes without one (`/menu?filter=no-recipe`).
3. **Secciones de tu carta** — only the pairings below the section threshold (§Section pairing), the AI's proposal pre-selected with "Propuesta de la IA · segura al 60 %", the drinks checkbox, "No son platos" for a whole category (`POST …/categories/:id/ignore`: its open products and the dishes the import made from it go to "no son platos" *through the category*, `ignoredReason: "category"`; "Recuperar categoría" brings back exactly those, to the import as if new — never a till key or a product the owner ignored on its own, and an open price is asked, not created at 0 €), and **Confirmar secciones**.
4. **¿Es el mismo plato? (N)** — one card per question (§Import): the product and its price, "¿Es tu plato «X»?" with why (mismo nombre / nombre parecido / IA · segura al 60 %), **Sí, es el mismo** / **No, son distintos**, and an overflow (44 px, labelled) with **Elegir otro plato** (a searchable picker) and **No es un plato**; an open price asks "¿Es un plato de tu carta?" Products waiting for the AI are one line ("3 productos se decidirán en la próxima sincronización").
5. **Aplicado automáticamente (N)**, collapsed: the sections settled without asking (by name, or the AI above 0.85 — "Cambiar" re-opens the pairing step with all of them) and the products linked without asking (same name, or the AI above 0.90 — "Cambiar" opens the picker, "No es el mismo" makes it a dish of its own).
6. **No son platos (N)**, collapsed: unmatched open prices and the owner's, with "Sí es un plato" and "Recuperar categoría".
7. **Till keys**: one quiet line, "69 productos de Square ignorados: sin nombre o sin ventas · ver", expanding to a restorable list (§Till keys).
8. **Ver todos los productos (N)**, collapsed, for audit: each product, its price and what it sells as.
9. **Retirados de Square (N)**, a quiet collapsed list (their dishes are archived, §Removed in the POS).

"Todo listo: las ventas de Square llegan a Pulse cada 5 min" (Free: "cada mañana") shows once nothing is asked. The page's pure logic is `app/src/lib/posReview.ts` (buckets, the question each product asks, the summary counts, reading order, dish search) and the rules are `shared/src/pos.ts`, both unit-tested. The Settings integrations card says the same thing: "Conecta tu TPV y tu carta, sus precios y sus ventas llegan solos a Teremu", with "Tu carta del TPV" and the count of what it asks as a badge (§The notice).

### The notice (2026-11-06)

**Owner decision: the questions need much more visibility** — they decide which dish every sale lands on, and a review page reached only from Settings was easy to never open. So what the page asks is announced app-wide, at the top of every page: *"Square: 2 productos y 1 sección por confirmar — Deciden a qué plato va cada venta de Square."* with **Revisar** (→ `/integrations/{provider}`) and **Más tarde**.

- **What counts** (`posPendingCounts` in `@teremu/shared`, unit-tested): the page's **questions** — live unmapped products whose top candidate is still on the menu ("¿Es el mismo plato?") or open prices with none ("¿Es un plato?"), `posAsks` (the page filters its question list with the same function) — plus the **asked section pairings**: a category a live, not ignored product is in, with a proposal nobody settled. Products waiting for the AI are not counted: there is nothing to answer yet.
- **Kept on the integration doc, not queried**: `integrations/{provider}.pending = { epoch, questions, sections, at }`, written at the end of every `reconcile` — every catalog sync, re-match (a dish save), owner decision (confirm, create, ignore, unlink, restore), category ignore / restore and the AI's failure / timeout paths all walk one — from the links as stored (a link a concurrent writer won is counted as they left it) and the menu as the run leaves it; and by `confirmSections`, which settles pairings outside the reconcile. A disconnected POS reads as nothing; a count missing or from another epoch (a connection reconciled before this shipped) is counted once from the link table on its first read and stored (`pendingFor`). `GET /integrations` `pendingLinks` is the same total (it replaced the old `status == unmapped` count aggregation, which also counted products waiting for the AI). `test/pos-notice.test.ts` checks, after each kind of change, that the stored count equals what the page itself counts.
- **Who sees it**: members with `integrations:edit` AND `menu:edit` (the permissions every answer needs since every decision makes, archives or reprices a dish); `GET /me` returns `posPending: { provider, questions, sections } | null` after the member's own "Más tarde". One read per provider and one of the member's notices.
- **"Más tarde"** (`PUT /me/notices/pos-pending { provider, questions, sections }`, same permissions): stored per member, server-side, so it follows the person — `restaurants/{rid}/memberNotices/{uid}.posPending = { provider, day, questions, sections }`, the doc the bank reminder already uses (`docs/bank-feeds.md` §The monthly loop) — and hidden until the POS's next **business day** (its zone and cutoff, like the sales it reports). The body carries the counts the member **saw**: when more is waiting now than that (a sync brought a new question), it shows again at once (`posNoticeHidden`). `GET /me/notices/pos-pending` returns the count alone: the review page re-reads it after every answer, sync, section confirm and category ignore / restore, and the Settings card after a connect or disconnect, so the notice is right without reloading the app.
- **Where**: AppShell's notice slot, above the page and outside the routed view (its own view-transition group: it stays still while the page cross-fades), under the phone's hamburger row and clear of a taller status-bar inset; not on chromeless or focused pages (the scanner, sign-in, the restaurant setup) and not on the review page it points to. Enter / leave is transitions.css Recipe 11 (opacity + transform, 240 ms, none under reduced motion).
- **One notice at a time** (`app/src/lib/appNotice.ts`, unit-tested; `useAppNotice()` feeds it from the profile and the route and builds each one's copy and actions): a priority list —
  1. `posPending`, the POS products and sections to confirm (they decide where every sale lands);
  2. `bankStatement`, "upload last month's statement" (`docs/bank-feeds.md` §The monthly loop: finance editors, from the restaurant's 1st until last month is covered, or once a month as a discovery prompt for a location with no account but last month's invoices or expenses; never for a feed-linked account). Moved here from Pulse on 2026-11-07 (owner request): it shows as soon as the POS notice is answered or put off, and on the POS review page, where the POS one steps aside. Its actions are **Subir extracto** (the scanner), **Recordarme en 3 días** (`AppNotice`'s secondary button) and **Este mes no** (its dismiss).

  Email invoices waiting (Triage's paywall banner) can join the same way. `AppNotice.vue` draws whichever wins; the slot swaps them out-in (keyed by id, Recipe 11).
- **No nav badge**: the Triage count stays the only badge in the navigation. The notice already shows on every page for exactly the people who can answer it, so a second signal on the Settings nav entry would repeat it; the count sits on the Settings POS card instead, next to "Tu carta del TPV".

### The Menu page (2026-11-06)

`MenuPage.vue` groups dishes by `section` under section headers (`app/src/lib/menuSections.ts`, unit-tested: spellings that fold alike are one section; food sections by name, then drinks sections — every dish a drink —, then "Sin sección"; the POS hands over no category order of its own, so name order is the stable one). A sticky, horizontally scrolling chip row shows one section at a time, plus **"Sin receta · N"** (also `/menu?filter=no-recipe`). Search and the sort options (margin, name, price) work within each section. No new animation: chips change state, the list re-renders. Preps keep their own tab and list.

### Link lifecycle

- Catalog sync: rename → same id, refresh `externalName` (link and dish survive); delete → `removedAt` set (kept for history) and its dish archived (§Removed in the POS); new object → imported (§Import); price change → the dish takes it (§Price follows the POS).
- **Dangling target**: a linked dish that is gone or became a prep sends its link back to the import; an archived one keeps its link, and projection sends sales on it to the unattributed bucket with reason `stale_link` until it is restored. This matters because `expandUsage` (`app/src/lib/domain.ts`) silently drops unknown `menuItemId`s — without the guard, mapped-to-archived sales would vanish from margins without a trace.
- Confirming or unlinking a mapping marks the affected business days dirty → history re-attributes automatically (see Projection).

## Order ingestion

**No webhooks — a smart poll** (decided 2026-10-17). A dashboard of margins does not need sub-minute freshness, and polling removes a public endpoint, a signing secret, the byte-exact notification-URL trap, and a second ingestion path to keep consistent. The revision guard and the overlap window already made the poll correct on its own; webhooks were only ever a latency optimization. Nothing else needed them: revocation surfaces as a 401 on the next poll (see §Identity), and catalog changes are caught as described below. Reintroducing push later would be one optional adapter method feeding the same `ingestOrders` — nothing else would change.

- **One read**: `listOrders(since, cursor)` — orders whose provider *updated* time is ≥ `since`, oldest change first (a refund days later updates the order, so it is found). Square: `SearchOrders`, `COMPLETED` only, sorted by `UPDATED_AT`.
- **Upsert is revision-guarded**: `restaurants/{rid}/posOrders/{provider}_{orderId}`, applied only if the incoming `revision` is newer. Re-reading an order is a no-op, so overlapping windows are free. Refunds/voids arriving days later are just another revision — the order's day goes dirty and rebuilds.
- **Adaptive cadence** (`orders.ts`, paid plans): `posSync` ticks every 5 minutes, but each restaurant is polled only when its own `orderSync.nextPollAt` is due. A pass that stored something new keeps the next poll 5 minutes out; each quiet pass doubles the wait, capped at 30 minutes (5 → 10 → 20 → 30). A restaurant in service is ≤5 minutes behind, a closed one costs two calls an hour, and the first sale of the morning is picked up within 30 minutes. Free is polled once each morning instead (§Plan gating). Mid-pass (more pages pending) is always due on the next tick on every plan. "Sincronizar ventas" (`POST …/orders/sync`) polls immediately (Free: once per business day).
- **Overlap**: each pass's next `since` is its own start minus 10 minutes, so an order changed while a pass ran is still caught.
- **Daily deep pass**: once every 24 h a pass reaches 72 h back instead — Square accepts orders taken on a POS in offline mode up to 72 h late. Unverified whether such orders carry a late `updated_at` (then the normal poll catches them anyway) or keep the offline time (then only this pass does).
- **Catalog freshness without catalog webhooks**: the daily `posDaily` sync, plus — when a poll stores a sale whose catalog id is not in the link table — an immediate catalog sync (throttled to one per hour). A newly added dish reaches the review queue the hour it is first sold.
- **Backfill** (initial import, default 90 days): the same mechanism. The first pass starts 90 days back; every page is checkpointed on the integration doc, a few pages per tick, until caught up. No single invocation ever tries to swallow a year of orders. Binding a location runs the first 2 pages immediately.
- **Projection runs every tick** for every bound restaurant (one empty query when nothing is dirty), so days dirtied by a mapping change are rebuilt within 5 minutes even when no poll is due.
- **Cost/limits**: one `SearchOrders` call per due restaurant (up to 500 orders per page). Square documents no hard per-seller rate limit beyond 429 backoff; at ≤12 calls per restaurant per hour we are far below anything that would throttle.
- posOrders growth is bounded per the repo's existing stance (time-windowed reads, rollups over raising limits): daily revenue entries *are* the rollup; consider a Firestore TTL policy on `posOrders` (e.g. ~13 months) once as-of costing (below) settles what history it needs.

## Money & tax (Spain)

- Per line: `netMinor = grossMinor − discountMinor − taxMinor`. Order-level discounts must arrive prorated per line from the adapter (Square provides per-line totals; verify semantics — see checklist). Tips never enter any number.
- Margin revenue is **IVA-exclusive**. Consistency follow-up (pre-existing, exposed by this work): plate costs from scanned invoices should also be IVA-exclusive (base imponible) since hostelería reclaims input IVA — audit what OCR currently stores and reconcile, or dish margins mix inclusive costs with exclusive revenue.
- **The US turns that follow-up into a launch requirement (2026-10-24).** US menu prices are quoted pre-tax (sales tax is added at the till) and restaurant food purchases are usually tax-exempt under a resale certificate, so the "menu price is tax-inclusive, invoice cost includes IVA" assumptions are wrong in the opposite direction there. The fix is the one `restaurant-listing.md` already names: a **`taxInclusive` flag (and rate) on the country pack** (`countries/`, `docs/multi-currency.md` Principle 5) that `menuItems.price`, the POS matcher's price tiebreaker and the margin math all read. There is no US pack yet — the default pack only maps US → USD — so the US pack is created with that flag as its first field.
- The float-euro conversion happens exactly once, in the projector, when writing the `revenueEntry`.
- **Catalog prices follow the menu convention** (2026-11-05). The dish price is what the menu prints: IVA-inclusive where the restaurant's `pricesIncludeTax` (pack default or owner override, resolved by `taxSettingFor`), pre-tax in the US. The adapter reports how the POS taxes each price (Square: the item's enabled `tax_ids` → `CatalogTax.inclusion_type` + `percentage`, summed per kind), the link stores the POS price and `priceTaxes` as they are, and every read converts with the restaurant's current setting (`menuPriceMinor`, so a Settings change applies at once): for an inclusive menu, additive taxes are charged on the net (`price × (1 + additive / (1 + inclusive))` — a Spanish seller who set IVA as "added" in Square: 10 € + 10 % → 11 €); for a pre-tax menu, inclusive taxes are taken out (`price ÷ (1 + inclusive)`); with no tax info the price is as is. An item with `is_taxable: false` has no taxes. The setting is read from the restaurant doc inside `pos/catalog.ts` rather than from the request's plan info, because the daily sync, the poll's catalog refresh and the post-dish-save re-match have no request. The dish price the import and the price sync write (§Price follows the POS) and the matcher's price tiebreaker therefore use the same convention; a Settings change reaches the links at once and the dishes on the next reconcile. Order revenue is unaffected (it is net by construction).
- **Price resolution** (Square, `normalizeSquareCatalog`, pinned by `test/pos-square-catalog.test.ts`): only THIS location's `location_overrides` entry counts — its `price_money` and its own `pricing_type` (an override can make a fixed price open at one location); a price that exists only as another location's override is an open price here; `VARIABLE_PRICING` → open price; string amounts are read; `sellable: false` variations are not listed (and don't count as a size for the "Item — Size" name); modifier lists never become items or change a price.

## Projection → revenue entries (and the pantry)

`revenueEntry` (`itemsSold: [{menuItemId, qty}]`) is exactly what POS ingestion produces — the integration automates what owners type into Pulse today. Changes to the entity (both `models.ts` strict and `app/src/lib/schemas.ts` lenient, mirrored by design): `source: 'manual' | 'pos'` (default `manual`), and for pos entries `provider` plus an explicit `unattributed: { amountMinor → amount, count }` breakdown.

- **Business day**: computed *in the projector* (never stored on raw orders) as `closedAt` in the restaurant's timezone minus the `businessDayCutoff` (default 04:00 — late-night service belongs to the prior day). Changing tz/cutoff just dirties the affected window and rebuilds.
- **Dirty-day rebuild**: `restaurants/{rid}/posDays/{provider}_{YYYY-MM-DD}` tracks `dirty | projected` + the produced revenue-entry id. Any trigger (order upsert, mapping change, cutoff change, attribution fix) marks days dirty; a worker rebuilds each dirty day **deterministically from posOrders + posLinks** — same inputs, same output, safe to re-run forever.
- **Pantry depletion must be delta-based.** `POST /revenue` depletes theoretical pantry via recipes (architecture.md), so a rebuild cannot blindly re-deplete. The projector upserts the day's pos entry by computing the `itemsSold` **delta versus the previous version of that entry** and applying the corresponding pantry delta in the same atomic batch. (This is the one place POS work touches existing revenue plumbing — factor the depletion math so manual create/update/delete and the projector share it.)
- **The unattributed bucket is explicit, not implicit.** Entry `amount` = the day's full net POS total; `itemsSold` covers mapped lines; `unattributed` carries the remainder (unmapped + ignored + stale-link + no-catalog-id custom amounts). Pulse shows it ("X € en N líneas sin asignar — revisar") linking into the queue. If Teremu's total ever disagrees with the POS dashboard, owners stop trusting the margins — tie-out is a feature.
- **Manual collision**: for dates/locations covered by an active POS connection the manual revenue form warns (or blocks) — otherwise double-counting. Manual entries elsewhere stay untouched; the projector only ever owns entries with `source: 'pos'`.

## COGS timing

v1: margins use current rolling `lastUnitPrice` — the status quo, identical to manual entries today. v2 (enabled by the raw-order store, no snapshots needed): **as-of costing** — ingredient cost effective on the sale's business day, derived from dated invoice history; deterministic and rebuild-stable, unlike snapshotting which a rebuild would silently rewrite. v2 is an analytics change (`domain.ts`), not an ingestion change.

## Plan gating

Integrations are on **every plan, per location** (2026-10-20 — previously Pro+), with Free **capped** through `PLAN_LIMITS` in `plan.ts`. The caps were reset on 2026-11-06 (owner decision; the old Free floor was an hourly poll with no AI matching):

| | Free | Pro / Max |
|---|---|---|
| Sales sync (`posSalesSync`) | `daily`: yesterday's sales each morning, in the restaurant's zone, after the business-day cutoff (+ 2 h: 06:00 with the default 04:00) | `live`: the adaptive 5–30 min poll |
| Manual "Sincronizar ventas" (`posManualSyncsPerDay`) | 1 per business day | unlimited |
| Initial import | last 90 days | last 90 days |
| AI catalog analysis — section pairing + product → dish, with confidence (`posAiCatalog`) | `first_import`: the first catalog import of a connection only | `every_sync` |
| Products added later | imported; matched by exact name only | imported; the AI checks each new product once |
| Dishes created from the POS, price sync, archive on removal | ✓ (never an AI cost; menu size never gated) | ✓ |
| Sales / margin emails | — (the Pro "email alerts & weekly digest" gate, unchanged) | ✓ |
| Linked products | unlimited | unlimited |

- **Daily sales** (`orders.ts`): when a pass completes on `daily`, `nextPollAt` = `nextDailySalesSyncAt(now, timezone, cutoff)` (`@teremu/shared`), the next 06:00 local. The zone is the restaurant's, else the POS location's (`integrations/{provider}.locationTimezone`, set at bind), else the country pack's `defaultTimezone` (ES, VE; none for the multi-zone US), UTC last — `posTimeZone`, also used for business days. A pass still in flight — the initial 90-day import — resumes every tick on every plan, so the cap is on freshness, not on seeing one's own history. A live plan is due whenever its stored `nextPollAt` is further out than its own longest wait (`salesPollDue`): a restaurant that just upgraded doesn't wait for tomorrow morning. A Pro→Free downgrade takes effect at the next completed pass (one last live poll at most).
- **Manual sync allowance**: `POST …/orders/sync` spends one of the day's runs atomically (`claimManualSync`, `integrations/{provider}.manualSync = { day, count }`, `day` = the business day in the restaurant's zone) and answers **`429 pos_sync_throttled { retryAt }`** once spent, `retryAt` = when the next business day starts (the cutoff). A pass that fails (provider down), or that asked nothing of the provider (no location bound — `ran: false`), gives the run back. Binding a location and the scheduler never spend it. `GET /integrations` returns the same hold as `syncAvailableInMs`.
- **AI once on Free**: `syncCatalog` decides `ai = posAiAllowed(PLAN_LIMITS[plan].posAiCatalog, integ.aiSetup?.epoch, integ.epoch)` (and a non-empty catalog), and records `aiSetup: { epoch, at }` on the integration doc only when the setup really happened: no model call failed or hit the daily budget. Until then each sync tries again, asking only what is still un-asked. Since the import (2026-11-06) an empty menu **does** spend it: connecting before any menu is the normal POS-first path, and the setup is then the section pairing of the imported menu (before, Free kept the AI until the menu had dishes — for a POS-first restaurant, forever). On Free the next sync under the same epoch runs without the model; a different merchant bumps the epoch (a new connection) and gets one more setup. A restaurant connected before 2026-11-06 has no `aiSetup`, so its next catalog sync is its setup. A paid plan records it too, so a downgrade after a paid sync gets no further AI. `GET /integrations` says `aiCatalog: every_sync | first_import | used`. `POST …/links/match` runs the AI only on `every_sync` plans.
- The UI states the Free limits honestly (Settings card and the review page) with the upgrade line.

Running cost per connected restaurant is cents a month (Firestore reads/writes); the caps exist for the serial `posSync` loop and unmetered LLM calls, not storage — see `docs/business-model.md` §3 "Why POS is on Free, capped". There is deliberately no plan-level on/off switch (the old `limits.integrations` lever was removed once every plan had it): if a restaurant's sync ever has to be paused — abuse, a merchant revoked upstream — that is a per-restaurant flag on the integration doc, not a plan limit. Permission checks use the `integrations` area on every route.

## Dev & testing

- **Mock provider** (`pos/providers/mock.ts`): deterministic catalog + orders so connect → map → project → Pulse works fully offline in the emulators, per repo rule.
- **Sandbox**: Square's sandbox (`connect.squareupsandbox.com`) via env config — never hardcode the base URL in callers (same rule as `llm.ts` providers).
- **Simulated POS changes**: tests write `posMockOrders` / `posMockCatalog` / `posMockRevoked` and call "sync now" — exactly what the next poll would see.
- **Unit tests** (`firebase/functions/test/`): matcher normalization/tiers/ambiguity-refusal; version-guarded upsert idempotency (overlapping polls re-reading the same order); poll cadence/backoff; projector determinism (same inputs → same entry) and pantry **delta** on rebuild; net-money math incl. prorated discounts and decimal qty; token encrypt/decrypt round-trip + key-version rotation; OAuth state single-use; epoch archival on merchant change.
- **i18n**: all new strings in a per-feature `integrations` locale module, `es` authored first, `en` mirrored same change.

## Built so far

Where the code settled details the design left open (module map in §Provider abstraction).

**Phase 1 — Foundation**

- **Adapter selection** mirrors `llm.ts`: `TEREMU_TEST_MOCKS` → mock; provider credentials configured (`PosProviderModule.configured()`; Square: `SQUARE_APP_SECRET` — the production app id `sq0idp--72l5BFDOKatnObhy_fj0w` is the code default, `SQUARE_APP_ID` overrides it, and the host follows the id unless `SQUARE_ENV` says otherwise) → that provider; emulator without them → mock (in the emulator a `.secret.local` secret alone is not enough — live Square locally also needs an explicit `SQUARE_APP_ID`); deployed without them → `501 pos_not_configured`.
- **Routes** (all take `:provider`): `GET /integrations` (read), `GET …/locations` (read), `POST …/connect` → `{ url }` (edit), `POST /integrations/oauth { state, code }` (the starter only), `PUT /integrations/:provider { locationExternalId }` (edit), `DELETE /integrations/:provider` (edit).
- **OAuth round trip**: provider → `posOauthCallback` → `/settings?pos=complete&state&code` → the Settings card POSTs `/integrations/oauth` as the signed-in user → `{ result: connected|forbidden|not_configured|invalid_state|failed, rid, catalog? }` (`catalog`: the bind's catalog summary, present when the connect also bound the only location); `?pos=denied|invalid_state|failed` when the callback itself can't continue. Completion re-checks the starter's `integrations:edit` and the plan. Return origin: `APP_URL`, else the web origin that started the flow; native shells get the web app. If the flow was started on another of the user's locations, the app switches to it.
- **Location binding**: `posConnections/{id}.locations` maps `locationExternalId → rid`, so one POS location never feeds two restaurants (`409 location_taken`). Binding adopts the location's currency as base if the restaurant never set one and has approved nothing, and fills an unset timezone.
- **`needs_reauth` lives on the connection only**; the per-restaurant view derives it, so one reconnect heals every restaurant on that merchant.
- **Auto-select**: a single-location merchant, or a same-merchant reconnect whose old location still exists, skips the picker.
- **Perms**: `integrations` is `permLevelSchema.default("none")` — member docs and invites written before it existed would otherwise fail `memberDocSchema` and lock their members out.
- **Key ring**: `POS_TOKEN_ENC_KEY = "v2:<b64>,v1:<b64>"`, first entry encrypts. Emulator/tests use a fixed dev key.
- **Concurrency**: attaching to a new merchant releases the old connection in the same transaction; binding a location re-reads the integration inside its transaction; re-sealing is transactional so it can't overwrite a fresh refresh. A refresh that fails for a non-auth reason falls back to the still-valid credentials.

**Phase 2 — Catalog + marriage** (the marriage became the import on 2026-11-06 — §Import)

- **Sync** (`catalog.ts` `syncCatalog`): runs right after a location is bound, on "Sincronizar", daily (`posDaily`, after credential upkeep) and when a sale names an unknown item (or a till key's first sale). Merges the catalog into the link table as in §Link lifecycle, then `reconcile` (§Import). The AI follows the plan on every one of these (§Plan gating) — and only for what is new.
- **Re-match** (`rematch`): `POST …/links/match` (no POS call; the AI on `every_sync` plans), and after every `POST`/`PUT /menu-items` (no AI) — the same reconcile, so a dish save is reflected at once (a price handed back to the POS is rewritten, a prep releases its products).
- **Matcher** (`matching.ts`, pure): token Dice + character-bigram Dice (0.6/0.4), suggestion floor 0.55, top 3; ties within 0.02 broken by price distance. The token/bigram/Dice math lives in `shared/src/similarity.ts` (also behind the pantry's duplicate list and triage's ingredient suggestions); `matching.ts` re-exports `tokens`. Accents are folded first (`foldName`), since `normalizeName` alone would *drop* "ó" — "jamón" → "jamn".
- **Routes**: `GET …/links` → `{ links, dishes, categories, sections }` (read — dishes ride along because an integrations-only member may not read `/menu-items`); `POST …/catalog/sync`, `POST …/links/match`, `PUT …/links/:linkId { action: confirm(menuItemId) | create | ignore | unlink | restore }` (edit; `create` / `unlink` / `restore` make dishes, so they also need `menu:edit`; `create` / `unlink` on a removed product → `404 link_not_found`), `PUT …/categories/:categoryId { beverage }` (edit + `menu:edit`), `POST …/categories/confirm { pairs }` (edit + `menu:edit`, §Section pairing), `POST` / `DELETE …/categories/:categoryId/ignore` (edit; ignore — the category's open products and the dishes the import made from it — / restore, which makes dishes and so also needs `menu:edit`; `none` = uncategorized; `404 category_not_found`) — see §Categories. Prices on the wire are base-currency floats (`money.ts`).
- **Review page** `/integrations/:provider` (`PosLinksPage.vue`): the summary of §The review page. Dishes are created by the import, not by the menu-scan wizard any more; recipes are added on the dish page (RecipeBuilder) or from the Menu page's "Sin receta" filter.
- **Mock catalog**: a fixed EUR fixture per mock location, with categories (Tapas, Principales, Bebidas — drinks by name —, Extras), items sold in two sizes ("Burger — Normal / Grande", "Ron Santa Teresa — Chupito / Copa", with `itemName` / `variationName`), and what a real till also holds: one uncategorized open price that never sells ("Importe libre": its sale lines are custom amounts) and two till keys ("17", "34", open price) — all three filtered as till keys; no `priceTaxes` (prices as printed). On an empty menu every other product becomes a dish; with a "Burger" dish the two burger sizes are the page's questions (the offline AI at 0.6). Tests simulate POS edits by writing `posMockCatalog/{merchantId}` (`test/pos-review.test.ts` drops the categories to exercise a catalog without any).

Before the first deploy with this code: run `node scripts/pos-secrets.mjs` — it sets `SQUARE_APP_SECRET` (prompted, or from the environment) and creates `POS_TOKEN_ENC_KEY` if missing; it never regenerates an existing key (that would orphan every sealed token), and `--rotate` prepends a new one. Both are bound to `api`, `posDaily` and `posSync`, so deploy fails without them. With the app id now a code default, a placeholder secret makes Square look configured and OAuth fail — set the real one. Cloud Scheduler must be enabled for `posDaily`. Abandoned OAuth states are swept by a Firestore TTL policy on `posOauthStates.purgeAt` (a Timestamp set to the state's expiry; `expiresAt` stays epoch ms for the code's own check, and TTL only works on Timestamps). The policy is declared in `firestore.indexes.json` and deploys with the indexes; expired states are already refused, TTL just sweeps them.

Open: native OAuth (`@capacitor/browser` + an app URL scheme; no native projects are in the repo yet); a Menu-page nudge when the queue is non-empty.

## Phase 3 — built (2026-10-15)

Order ingestion and projection, on the deterministic mock (`test/pos-orders.test.ts`, 30 tests).

- **Contract** (`types.ts`): `PosOrder` / `PosOrderLine` (net-only money), and on the adapter `listOrders` (the webhook-era `fetchOrder` / `parseWebhook` / `PosEvent` were removed with the poll switch). `revenueSourceSchema` (`manual | pos`) in the shared vocab.
- **Net money** (Square, `normalizeSquareOrder`): line net = `total_money − total_tax_money − total_service_charge_money`. `total_money` already carries the apportioned discounts, and subtracting tax gives the same net whether the seller prices tax-inclusive (Spain) or additive (US), which is why it does not start from `gross_sales_money` (Square deducts inclusive tax from it in the US/CA/JP but not in Europe/AU). Gift-card lines are dropped; custom amounts keep `catalogExternalId: null`. Itemized returns are positive amounts in `returns`; an amount-only refund is `refundedMinor` (net of tax and tip).
- **Raw orders** (`orders.ts`): `restaurants/{rid}/posOrders/{provider}_{orderId}`, upserted in transactions of 100 only when the revision is newer (or the epoch differs). The poll, the deep pass and backfill all land in `ingestOrders`, so re-reads are no-ops.
- **Backfill, poll and late-order sweep are one mechanism** (`syncOrders`): `integrations/{provider}.orderSync = { since, cursor, passStartedAt, backfilling, nextPollAt, idleStreak, deepPassAt }`, checkpointed after every page. The first pass reaches `BACKFILL_DAYS` (90) back; each finished pass sets the next `since` to `passStartedAt − 10 min` and schedules `nextPollAt` (5–30 min, §Order ingestion); once a day the pass reaches 72 h back. Filtered and sorted by `updated_at` so a refund days later is found. `posSync` ticks every 5 min (5 pages per due restaurant); binding a location runs the first 2 pages immediately.
- **No webhooks** (removed 2026-10-17 before ever going live — see §Order ingestion). `posSync` is the smart poll; a revoked grant is a 401 on the next poll; an unknown catalog id in a sale triggers a catalog sync.
- **Projector** (`project.ts`): `restaurants/{rid}/posDays/{provider}_{date}` tracks `dirtySeq` (bumped by every trigger), `dirty`, and `applied`. A day is rebuilt deterministically from its orders and the link table into the revenue entry `pos_{provider}_{date}` (`source: "pos"`, `provider`, `unattributed: {amount, count}`, `refunded`). The business day is computed here (restaurant timezone, default `UTC`, minus `settings.businessDayCutoff`, default 04:00).
- **Pantry delta is exact.** The day doc stores `applied`, the per-ingredient usage the last projection subtracted; the next one moves the pantry by `applied − new` in the same transaction. It never recomputes the "old" usage from current recipes (they may have changed), and an ingredient deleted in the meantime is skipped. If something dirties the day mid-rebuild (`dirtySeq` moved) it stays dirty.
- **Returns reduce revenue, not stock**: the refunded plate was already cooked.
- **Mapping changes re-attribute history**: `writeLinks` compares each link's attribution (which dish it sells as; unmapped and ignored are equivalent) with the stored one and marks every day with POS data dirty if any changed. `PUT …/links/:id` then rebuilds the first 10 days inline; the scheduler does the rest.
- **Unattributed bucket**: unmapped, ignored, stale-link (dish gone or inactive) and custom-amount lines stay in `amount` and are counted in `unattributed`, so the day ties out with the POS dashboard. Pulse shows "X in N unmatched lines — review", linking to the review queue.
- **Manual collision**: `POST /revenue` for a date a POS reports is refused (`409 pos_covers_date`); `PUT`/`DELETE` of a POS entry is `409 pos_entry_readonly`.
- **Routes**: `POST /integrations/:provider/orders/sync` ("sync now": 5 pages + rebuild up to 30 days; returns `nextPollAt`). **Functions**: `posSync` (every 5 min), `posDaily`, `posOauthCallback`.
- **Sync status** (2026-11-05; 2026-11-06): `GET /integrations` also returns `lastSyncAt` (the last complete sales pass), `backfilling` (the initial import is still running), `syncAvailableInMs` (how long Free's daily manual allowance still holds "sync now" — relative, so client clock skew can't matter; `null` when it may run now — same rule as the `429 pos_sync_throttled`), `salesSync` (`live | daily`), `nextSyncInMs` (when the scheduler pulls sales next) and `aiCatalog` (§Plan gating). The Settings card shows them next to its "Sincronizar ventas" button and reloads when the hold lifts. `PUT /integrations/:provider` also returns `catalog` — the first catalog pull's `MatchSummary` (`null` if that pull failed) — for the "connected" card.
- **Provider failures** (2026-11-05): adapters throw `PosProviderError(status)` (Square's `SquareError` is one; an unreachable / timed-out Square is a 503) for anything that isn't an auth rejection, and `withCredentials` turns a 429 into `429 pos_rate_limited` and a 5xx into `503 pos_unavailable` (other 4xx stay `500 internal`: our request was wrong). Neither touches the connection's status. The mock simulates them with `posMockFailure/{merchantId}` = `{ status }`. Every POS error code the routes answer with has its own sentence (and, for `pos_reauth` / `not_connected` / `pos_sync_throttled`, a reconnect or upgrade action) in `app/src/lib/posErrors.ts` + `integrations.error.*`; add a code there when you add one here. `bad_action` (400) is deliberately not mapped — the app never sends an unknown action — and falls to the generic sentence, like `internal` and validation errors.

Deploy chores: `node scripts/pos-secrets.mjs`; Cloud Scheduler must allow `posSync` and `posDaily`; if a `SQUARE_WEBHOOK_SIGNATURE_KEY` secret was ever created, destroy it after the deploy (the script prints the command). Square Developer Console: only the OAuth redirect URL — no webhook subscription (see §Square Developer Console setup).

Known limits / Later: `usageFor` reads the whole catalog per rebuilt day (fine for ≤300 dishes/ingredients, wasteful for a 90-day backfill: load once per run if it shows up in cost); a base-currency change after binding makes that restaurant's orders skip with a warning; no email on `needs_reauth` yet (Phase 4); no UI for the order-sync state beyond "sync now" (route only).

## Phased delivery

1. **Foundation** ✅ (built, unverified) — vocab (`posProviderSchema`, `integrations` perm), `pos/` skeleton with types + mock + Square auth (OAuth state, callback, credential encryption, connections model), Settings connect/disconnect UI.
2. **Catalog + marriage** ✅ (built, unverified) — catalog sync, link table, matcher, review queue (+ import-as-dish via the menu-scan wizard / `draftRecipes`), drift display. **Reworked 2026-11-06 into the import** (§Import): the POS catalog is the menu, prices follow it, removed products archive their dish; the wizard path and the drift display are gone.
3. **Ingestion + projection** ✅ (built, mock-verified; see §Phase 3) — `revenueSource` + `revenueEntry.source`; adapter `listOrders`; the adaptive poll (+ daily 72 h deep pass, unknown-item catalog refresh), chunked backfill, dirty-day projector with delta pantry depletion (dirty-marking hooked into `writeLinks`), unattributed surfacing in Pulse, manual-collision guard.
4. **Hardening** — revocation/reauth flows, plan gating + pause, price-drift warnings, modifier-revenue flagging.
5. **Later** — modifier→ingredient mapping, as-of costing, inventory push back to the POS (opt-in), next provider (Toast per architecture.md, via Standard API access if its terms allow — see §Toast).

## Gap → resolution map

| Gap (from design review) | Resolution |
|---|---|
| Market availability | Spain and the US are both target markets; Square operates in both (re-verify the ES country list + feature parity in the checklist; US Orders API is documented) |
| No declared source of truth | Raw normalized `posOrders` + deterministic dirty-day projection (Principles §3, Projection) |
| Refunds/voids/late updates | Version-guarded upsert; a refund is a new version → day rebuilds |
| Discounts/comps | Per-line `discountMinor` incl. prorated order-level; net-based revenue |
| Taxes & tips | Net = gross − discounts − IVA; tips excluded; invoice-cost IVA consistency flagged as follow-up |
| Unattributed / custom-amount lines | Explicit `unattributed` on the entry; tie-out surfaced in Pulse |
| Decimal quantities | `qty` decimal end-to-end (weight-sold items) |
| Modifiers | v1 fold into parent + "costs unmodeled" flag; id-keyed link table ready for modifier mapping later |
| Combos | Single dish composed of sub-recipe lines; splits stay possible as projector-only change |
| COGS timing | v1 current cost (status quo); v2 as-of costing from dated invoice history — no snapshots |
| Merchant ≠ restaurant tenancy | Merchant-level `posConnections` + per-restaurant reference; refresh once per merchant; revoke on last disconnect |
| Reconnect to different merchant | Epoch counter; links/cursors archived by epoch, never trusted across merchants |
| Auto-match ambiguity | Active-only candidates; ambiguity always queues, never auto-links |
| Matching only at connect | Matcher re-runs on catalog sync, dish create/rename, and on demand; idempotent, never touches confirmed/ignored |
| Dangling links | Matcher requeues links to deleted/inactive dishes on every dish save; projection-time validation → unattributed `stale_link` (guards `expandUsage`'s silent drop) |
| IVA-inclusive price matching | Name-first matcher; price is tiebreaker only, inclusive-vs-inclusive |
| Backfill scale | Chunked, cursor-checkpointed, scheduler-driven; 90-day default window |
| Freshness without webhooks | 5-min tick, per-restaurant backoff to 30 min, "sync now", daily 72 h deep pass, catalog sync on unknown item |
| Business day / timezone | Projector-computed from restaurant tz + cutoff; changes rebuild |
| OAuth hygiene | Single-use `state` docs; `PosAuthError` on the next poll → `needs_reauth` banner (+ email, Phase 4); revision guard makes overlapping re-reads harmless |
| Forwarded consent link (consent phishing) | Callback never completes; the signed-in starter completes via `POST /integrations/oauth` (caller uid must equal state uid) |
| Owner rejects an exact auto-link | "No es este plato" (`unlink`): the product becomes its own dish, `noAuto` — never re-auto-linked |
| Menu must exist before the POS / wrong listing prices | The POS catalog is the menu: import, price follows the POS, archive on removal (§Import) |
| Offline dev / push vs pull | No webhooks: adaptive poll; the mock simulates orders, catalog edits and revocation |
| Plan gating | Every plan, per location; Free capped (2026-11-06: sales each morning + 1 manual sync a day, AI catalog setup on the first import only); no plan-level off switch — a pause would be a per-restaurant flag |
| Disconnect semantics | Data retained, sync stops, token revoked on last reference; purge rides restaurant deletion |
| Double counting vs manual | `source` field; projector owns only pos entries; manual form warns on covered dates |
| Future POS providers | Registry typed against the vocab (compile error until registered); per-provider module owns its secrets; opaque credentials; `connect.kind` union for non-OAuth access; normalized events + adapter-defined order revision; provider-prefixed ids; engine and app provider-blind (§Adding a provider) |

## Verify against live Square docs before going live

**Checked 2026-10-15** (Square developer docs): **(4)** OAuth access tokens expire after 30 days, refresh via `ObtainToken` with `grant_type=refresh_token`, and Square recommends refreshing every 7 days or less; the adapter's 7-day-ahead refresh matches. **(6)** `SearchOrders` takes up to 10 location ids, `limit` default 500 / max 1000, and can filter and sort by created, updated or closed time (we use updated); orders made on a POS in offline mode can reach Square up to 72 hours late (the daily 72 h deep pass covers that). **(3)** Line `total_money` includes apportioned discounts; inclusive tax stays inside `gross_sales_money` in Europe/AU but is deducted from it in the US/CA/JP (hence the total-minus-tax net). **(2)** Spain is on Square's payment-processing country list and the developer docs say the OAuth token acts as if called from the seller's own country; a consumer help page lists the Orders API only for the US, CA, AU, UK and JP, which contradicts that. **Treat Spain Orders-API availability as unconfirmed until a Spanish sandbox account returns orders.** The sandbox exists only in payment-processing regions, so create the test account in Spain.

Still needs a live Spanish sandbox: **(1)** the `Square-Version` to pin (currently defaulting to `2025-01-23`, check the changelog); **(8)** the ListCatalog presence/override fields; the exact shape of `returns` / `return_amounts` on a refunded order (our reading: itemized returns arrive in `returns[].return_line_items`, amount-only refunds in `return_amounts`); that `updated_at` filtering combined with `state_filter` behaves as assumed; and whether the sandbox's `SearchOrders` is healthy (a developer-forum report from 2026-09 says it stopped returning new orders for 40+ hours).

(Still blocked — no web access in the design, Phase 1 or Phase 2 sessions. All are adjustments inside `pos/providers/square.ts`, none change the architecture. Phases 1–2 assumed: API version `2025-01-23`; scopes `MERCHANT_PROFILE_READ ITEMS_READ ORDERS_READ`; `POST /oauth2/token` with `expires_at` ISO; `POST /oauth2/revoke` with `Authorization: Client <secret>`; `GET /v2/locations`; `GET /v2/catalog/list?types=ITEM` with nested `item_data.variations`, `present_at_all_locations` defaulting to true, and `location_overrides[].price_money`.)

1. Current `Square-Version` to pin; recent breaking changes in Orders/Catalog/OAuth.
2. Spain availability of Orders/Catalog/OAuth and any ES-specific gaps; supported currencies (EUR).
3. Exact per-line money semantics: does `total_discount_money` include prorated order-level discounts; tax-inclusive pricing behavior on line totals.
4. OAuth token lifetime (~30 days?) and refresh semantics; PKCE requirements; whether any scope needs app review.
5. ~~Webhooks~~ — not used (smart poll).
6. Rate limits / backoff guidance; SearchOrders page size limits.
7. Whether the Node SDK is worth its bundle weight vs. plain fetch given the esbuild external-deps setup. (Phases 1–2 chose plain fetch.)
8. Catalog: the ListCatalog fields above; whether archived items still list; whether a variation can be absent where its item is present.
9. Before a second provider: see the Toast checklist below.

## Square Developer Console setup (production app `sq0idp--72l5BFDOKatnObhy_fj0w`)

1. **OAuth → Redirect URL**: exactly `https://us-east1-teremu-app.cloudfunctions.net/posOauthCallback` (what `oauthRedirectUrl()` sends), or whatever `POS_OAUTH_REDIRECT_URL` is set to. Square compares it verbatim with the `redirect_uri` we pass — scheme, host, path, no trailing slash.
2. **Credentials**: production application secret → `node scripts/pos-secrets.mjs`. The app id is public and already the code default.
3. **Scopes** are requested per consent, not configured in the console: `MERCHANT_PROFILE_READ ITEMS_READ ORDERS_READ` (read-only).
4. **Webhooks**: none. Do not add a subscription.
5. **Sandbox (optional, recommended before real merchants)**: the sandbox app has its own id (`sandbox-sq0idb-…`) and secret. To test against it, set `SQUARE_APP_ID` to the sandbox id (the host follows) and the sandbox secret, and register the same callback URL in the sandbox tab. Spain-specific Orders-API behavior needs a Spanish sandbox/test account (§Verify).
6. **App Marketplace listing is not required** for other sellers to authorize via OAuth; it is a distribution channel, not a gate (re-check before scaling past friendly restaurants).

## Verify against live Toast docs before building the Toast adapter

The access model in §Toast was checked against Toast's public docs on 2026-10-14. Everything below was not, and each item is a decision input, not just a detail.

1. **Terms first.** Do Toast's terms allow a restaurant to give Standard API credentials to a third-party SaaS vendor, or are they for the restaurant's own use only (with vendors required to go through the partner program)? Read the Standard API access FAQs and the developer terms. If vendors may not use them, path 1 is out and the partner application becomes the critical path.
2. **Markets.** Confirm Toast's country list (believed to be US / CA / UK / IE, not Spain — fine, it is the US adapter) and currency handling per location.
3. **Auth.** The token endpoint and body for Standard API credentials (client-credentials flow with `userAccessType`?), token lifetime, and the scopes a Standard API credential carries. Whether scopes are fixed or chosen at creation (the docs mention fixing scope errors by editing the client's scopes).
4. **Locations.** How a Standard API credential lists the restaurants it covers (an endpoint, or must the owner also paste restaurant GUIDs?). The location's timezone, currency and closeout hour.
5. **Catalog.** The menus API shape: item/variation grain vs our `PosCatalogItem`, stable GUIDs across menu edits, sizes, modifiers.
6. **Orders.** The orders API by business date vs modified date, page limits, and which field serves as `revision` (a modified timestamp?). Voids, refunds and per-line discount/tax/net semantics; whether prices are tax-inclusive outside the US.
7. **Polling limits.** Ingestion is poll-only for every provider: check the orders API rate limits per credential against the 5–30 min cadence.
8. **Rate limits** per credential and per location.
9. **Revocation.** How deleting or editing a credential set in Toast Web shows up to us (expected: 401 on token exchange → `needs_reauth`).
10. **Plan gating.** Whether RMS Essentials is still the minimum, and what happens to the credential when a location downgrades.
11. **Nightly export fallback** (only if needed): self-serve vs Customer Care, SFTP push vs pull, file schema, and whether product mix rows carry item GUIDs.
12. **Partner program.** Application requirements and lead time, in case path 1 is not allowed or webhooks need it.
