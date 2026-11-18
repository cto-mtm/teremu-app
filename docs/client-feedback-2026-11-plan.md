# Client feedback plan — 2026-11-05

Source: a long conversation with a restaurant, notes by Luis, sorted and grounded in the code on 2026-11-05. Each item below is written as a brief an execution agent can take as-is: what the client saw, what the code does today (verified paths), what to build, and what "done" looks like. Items are grouped by priority; inside a tier they are independent unless a dependency is called out. **Nothing here is built yet.**

Guiding constraint from the same conversation, which overrides everything below: *the app stays simple — the target is a starting restaurant owner. Simple graphs, clean screens.* Any item whose implementation grows a new page or a new concept must justify it; prefer a card on an existing page, a tab on an existing chart, a field on an existing form.

Required reading per area is in each brief. Global rules still apply: `CLAUDE.md` (i18n in `es` + `en` together, no hardcoded ports, animations only in `transitions.css`, all LLM calls through `llm.ts`, all mail through `sendMail()`).

## Priority map

| # | Item | Tier | Size | Depends on |
|---|---|---|---|---|
| 1 | Google Places photos don't render (CSP) | P0 fix | hours | — |
| 2 | POS: "connected" confirmation, result counts, dashboard refresh, stale copy, real error messages | P0 fix | 1 day | — |
| 3 | Triage: zoom / pinch on the document image | P0 fix | 1 day | — |
| 4 | Vendor = restaurant misassignment | P0 fix | 1 day | pairs with 8 |
| 5 | Assistant can't answer "how many wines do we have?" | P0 fix | half day | — |
| 6 | Email templates need the logo | P0 polish | half day | — |
| 7 | Taxes on purchase documents (confusing totals, per-rate IVA, discounts) | P1 trust | 3–5 days | — (unblocks 12) |
| 8 | Vendor tax id (CIF / NIF / EIN / RIF) on vendor page | P1 trust | 1–2 days | pairs with 4 |
| 9 | Chart time ranges (week / month / quarter / year) on every "8 weeks" chart | P1 UX | 2–3 days | — |
| 10 | Triage thumbnails instead of the placeholder icon | P1 UX | 1–2 days | — |
| 11 | Recipe editor: tap-to-add ingredients for a dish with no recipe | P1 UX | 2 days | — |
| 12 | Raw materials split into food vs beverage | P2 | 2 days | 7 (net totals) |
| 13 | Square: categories, price import, "find matches" / "sync catalog" UX | P2 | 3–4 days | 2 |
| 14 | Batch upload / "document dump" onboarding | P2 | 1 week | 10 (thumbs in the progress list) |
| 15 | Share from WhatsApp → scan | P2 | PWA: 1 day; native: blocked | `docs/mobile-release-plan.md` |
| 16 | Payroll section | P3 design first | 1 week | 7 |
| 17 | Bank account sync (Plaid / Tink) | P3 roadmap | weeks | `docs/bank-feeds.md` Phase 0 |

Suggested waves for parallel agents (no two writers on the same files):

- **Wave A (now, parallel):** 1 · 2 · 3 · 5 · 6 · 9 · 11 · 4+8 (one agent). Eight agents with disjoint file sets.
- **OCR chain (serial, because `ocr.ts`, `models.ts`, `schemas.ts` and `pipeline.ts` are shared):** 4+8 first (one day, adds the tax-id fields), then 7 (the longest), then 10 (a small hook in `pipeline.ts` plus its own route and component; it can start alongside 7 if its agent rebases on 7 before merging).
- 9 and 7 both touch `domain.ts` and `PulsePage.vue`: give 7 the food-cost function and the tax card, 9 the series functions and the tabs, and merge 9 after 7.
- **Wave B (after 7 lands):** 12, 13, 14.
- **Wave C:** 15 (the PWA part can go in Wave A), 16, 17 once the decisions below are made.

The decisions that shaped the briefs are recorded at the end (§ Decisions). Wave C can start now: 15's PWA part belongs in Wave A, 16 follows 7, and 17 waits only on Luis's Phase 0 quotes.

---

## P0 — fixes the client hit in the demo

### 1. Google Places photos don't show

**Seen:** restaurant setup / listing card shows empty photo slots.

**Today:** `firebase/functions/src/listing/google.ts:268-285` returns Google's short-lived `photoUri` on a `*.googleusercontent.com` host; the client renders it with `<img referrerpolicy="no-referrer">` in `RestaurantSetupPage.vue:542` and `ListingCard.vue:265`. The Hosting CSP added in c46aa49 (`firebase/firebase.json:13`) has `img-src 'self' data: blob:`, which blocks every Google photo host in production. It works under Vite locally because there is no CSP there, which is why it was never caught. Review author avatars (`ListingCard.vue:274`) are blocked by the same rule.

**Do:** add the exact photo hosts to `img-src` (confirm the host of a live `photoUri` from the emulator or prod logs; expect `https://*.googleusercontent.com`, avatars may be `https://lh3.googleusercontent.com`). Update the CSP section of `docs/security.md`. Do **not** add a photo proxy (`docs/restaurant-listing.md:292` rejects it on purpose).

**Done:** on prod, a listing with photos shows them; a `curl -sI` of the app shows the new `img-src`; no CSP violation in the console.

**Files:** `firebase/firebase.json`, `docs/security.md`.

### 2. POS connection: confirmation, counts, refresh, stale copy, error messages

**Seen:** after connecting Square nothing says "you're connected"; the dashboard didn't change after sync; "find matches" / "sync catalog" seem to do nothing; failures are a generic line.

**Today (`app/src/components/IntegrationsCard.vue`, `app/src/pages/PosLinksPage.vue`):**
- The OAuth return sets a small chip "TPV conectado." (`IntegrationsCard.vue:109`) that is easy to miss, then the location picker appears. The card still shows `salesSoon` ("sales import arrives in the next phase", i18n `components/integrations.ts:24/101`) even though sales ingestion is built.
- `saveLocation` (`:82`) reloads integrations and the profile only; it never refreshes the kitchen store, so Pulse keeps the old numbers until a full reload.
- `PosLinksPage.run()` (`:73`) posts `catalog/sync` or `links/match`, parses the `{items, linked, pending}` summary (`schemas.ts:264`) and throws it away. No toast, no counts, no refresh.
- `errorText` (`:58`) maps only `pos_reauth`; everything else is "No se pudo completar".
- `POST …/orders/sync` ("sync sales now", `api.ts:1381`) has no UI caller.

**Do:**
- Connection success state: after the location is saved, show a clear success card ("Connected to {location}. Catalog: N products, M linked, K to review." plus a button to the review page) and refresh the kitchen / revenue stores. Replace `salesSoon` with the real state (last sales sync time, a "Sync now" button calling `orders/sync`).
- `PosLinksPage`: after "find matches" / "sync catalog" show the summary ("Synced 42 products · 30 linked · 12 to review") and refresh the links list and the kitchen store. Loading state per button. Disable "find matches" when nothing is unlinked and say so.
- Error mapping: surface every error code the POS routes return (`api.ts:1371-1385` and the `pos/` module: reauth, location missing, rate limited, provider down, plan gate for AI matching) with a specific sentence and, where there is an action, a button (reconnect, upgrade).
- Dashboard refresh after a sales sync: Pulse must refetch revenue after a successful `orders/sync`, not only on route change.

**Done:** a fresh connect in the emulator (fake provider) ends on a success card with counts; the Pulse revenue cards change after "Sync now" without a reload; forcing a `pos_reauth` / rate-limit error shows the matching message. i18n keys in `components/integrations.ts` and the pos-links module, es + en.

**Read first:** `docs/pos.md`. **Files:** `IntegrationsCard.vue`, `PosLinksPage.vue`, the kitchen / revenue stores under `app/src/stores/`, `app/src/i18n/locales/components/integrations.ts` and the pos-links locale. Item 13 builds on this; leave the catalog logic untouched here.

### 3. Zoom on the triage document image

**Seen:** the scan is a fixed `<img>` in a scrolling box; small print is unreadable, and pinching does nothing.

**Today:** `TriageDetailPage.vue:542-555` renders the blob URL in a `card max-h-[45vh] overflow-auto` container; page prev/next at `:568-591`. `MenuMatrix.vue:112-194` already has pointer-based pinch / pan / ctrl+wheel code to reuse as a pattern.

**Do:** a lightweight lightbox: tap the image → full-screen overlay, pinch-to-zoom and pan on touch, wheel / ctrl+wheel and drag on desktop, double-tap toggles 1× / 2.5×, close button + Escape + swipe-down. Page prev/next stays available inside the lightbox. Transform and opacity only, 200–350 ms, reduced motion = instant. Also allow pinch directly in the inline card on touch, so a quick look doesn't need the lightbox.

**Done:** on a phone-width viewport in the browser pane, pinch (simulated through pointer events) zooms; keyboard close works; no transition CSS outside `transitions.css`.

**Read first:** `docs/animations.md`. **Files:** new `app/src/components/ImageLightbox.vue`, `TriageDetailPage.vue`, `app/src/assets/css/transitions.css`, i18n `pages/triage.ts` (aria labels).

### 4. Vendor name sometimes becomes the restaurant

**Status (2026-11-05, revised):** the restaurant tax id and its Stripe sync were removed on Luis's call (the CIF is for the owner to see each **vendor's** id, not for our internal use; no coupling to billing). The backstop works without it: `ocr.ts resolveVendor` decides by name (`looksLikeRestaurant`) and by what the model read for both parties — a vendor that looks like the restaurant becomes the other party or null + `vendor_unsure`; an id read for both parties is never kept as the vendor's; the id documents print in the buyer block is learned into `restaurants/{rid}.buyerTaxIds` once documents from two different vendors printed it there and no vendor contact holds it (pending in `buyerTaxIdSeen`; an owner-typed vendor id un-learns it), and such an id is never kept, matched or filed as a vendor's. The "Do" list below is the original brief; its restaurant `taxId` / Settings / BUYER-tax-id parts are superseded.

**Seen:** on invoices where the buyer's name is printed big, the vendor is set to the restaurant itself.

**Today:** the OCR prompt gets only `restaurantName` as the BUYER line (`ocr.ts:406-408`, `pipeline.ts:235-264`); `sanitize()` (`ocr.ts:301-302`) nulls the vendor only on an **exact** normalized-name match against the restaurant name plus the pack's `notVendorNames`. The restaurant has no tax id, so the strongest signal on Spanish facturas (the CIF next to the name) is unused.

**Do (same agent as item 8):**
- Add an optional `taxId` to the restaurant document and to Settings (owner-only, label from the country pack: CIF/NIF · EIN · RIF). Stripe already collects a tax id for billing (`billing.ts:126`, `tax_id_collection`): this is the **same** field, prefilled from the Stripe customer when present and written back on change, so the restaurant never has two tax ids. Pass it in the BUYER context ("BUYER: {name}, tax id {taxId}").
- Extract `vendorTaxId` and `buyerTaxId` in the OCR JSON (item 8 adds the field). In `sanitize()`: if `vendorTaxId` equals the restaurant `taxId`, the vendor is the *other* party or null; if the vendor name fuzzy-matches the restaurant name (token Jaccard ≥ 0.6, or one contains the other after normalization), null it and add a `vendor_unsure` warning so the reviewer is asked instead of silently defaulted.
- Prompt: strengthen the ES / US / VE pack hints with "the buyer may be printed larger than the seller; the seller is the party whose tax id / address appears in the header or footer with the invoice number and series".
- Add 3 record/replay cases from the real corpus where this happened (`docs/real-samples.md` procedure) and a unit test on `sanitize()`.

**Done:** the corpus cases that produced the restaurant as vendor now produce the real vendor or a `vendor_unsure` warning; `npm run test:unit` green; the eval harness in `docs/real-samples.md` shows no regression on totals.

**Read first:** `docs/llm.md`, `docs/real-samples.md`, `docs/multi-currency.md` (country packs). **Files:** `firebase/functions/src/ocr.ts`, `pipeline.ts`, `countries/*/pack.ts`, `models.ts` (restaurant `taxId`), `app/src/pages/SettingsPage.vue` + i18n.

### 5. Assistant: "how many wines do we have?"

**Seen:** the assistant can't count or list ingredients by category.

**Today:** `firebase/functions/src/assistant/tools.ts` has `searchIngredients` (name-prefix only, no category in the row) and `getCounts` (total count only). Vocab has `alcohol → wine | beer | spirits` and `beverage → water | soft_drinks | juice | coffee_tea` (`shared/src/vocab.ts:79-114`).

**Do:** a `listIngredientsByCategory` query tool: input `{ category?, subcategory?, inStockOnly? }`, output count, up to 50 rows (name, stock, unit, last price, vendor) and total stock value. Add `category` / `subcategory` to `IngredientRow` so existing tools can mention them. Teach the row's `.meta()` labels the natural phrasings in es / en ("cuántos vinos", "how many wines", "qué cervezas tenemos"). Fixtures, mock script, eval case, conformance run per the skill.

**Follow-up rows (after items 7 and 12 land, same skill, same agent or a later one):** `getTaxSummary` ("¿cuánto IVA he pagado este trimestre?", by rate, same numbers as the Pulse card) and a beverage-vs-food cost answer from the new grouping ("what's my beverage cost this month"). Add `net` / `tax` to `getInvoiceLineItems` and `getRecentInvoices` rows when the tax block exists.

**Follow-up status (2026-11-05):** implemented, not committed — `getTaxSummary` (`code/taxSummary.ts`, the same `invoiceView.ts` `taxesPaid` read as `GET /taxes`), `getFoodBeverageCost` (`code/foodBeverage.ts` over the new `shared/src/spend.ts` and `shared/src/reconcile.ts` — `realtimeSpend` / `reconcileDeliveryNotes` moved from the app's `domain.ts`, which now re-exports them — so food cost uses `seriesDocs` and beverage `breakdownDocs` exactly as Pulse), `net` / `tax` on both invoice rows; integration cases in `test/assistant.test.ts`.

**Done:** the eval case "¿cuántos vinos tenemos?" returns the count and names; conformance passes. The follow-up rows have their own eval cases when they land.

**Use the `assistant-tool` skill.** **Files:** `assistant/tools.ts`, `assistant/code/*` if the list needs computation, fixtures and evals under the assistant test folder.

### 6. Email templates need the logo

**Today:** `mail.ts:208` `layout()` uses plain bold text "Teremu" as the header, with a deliberate "no images" comment. The mailer (`docs/mtmcya-mailer.md:205-221`) allows PNG/JPG at a public HTTPS URL on our domain, no SVG, no base64, and the mail must read fine with images blocked. Repo assets are SVG only.

**Do:** export the logo as PNG at 2× (e.g. 320×80 for a 160×40 slot, plus a square mark) into `app/public/email/` so Hosting serves it from the app domain; the header becomes an `<img>` with width, height and the text fallback in `alt`. The base URL comes from existing config, not a string per template. Check every builder (`inviteEmail`, `claimCodeEmail`, `emailQuotaEmail`, `emailReauthEmail`, `claimTransferredEmail`) in the mailer's preview, with and without images.

**Done:** preview screenshots with and without images; the domain comes from config.

**Read first:** `docs/mtmcya-mailer.md`. **Files:** `firebase/functions/src/mail.ts`, `app/public/email/*`, `docs/mtmcya-mailer.md` (note the asset).

---

## P1 — trust and daily usability

### 7. Taxes on purchase documents

**Status (2026-11-05):** implemented, not committed — totals block in all three extraction paths, `firebase/functions/src/taxes.ts` (identity, per-line attribution, approval keeps the printed block only while it matches the lines), shared `shared/src/purchaseTax.ts` (tolerance, `keepsTaxBlock`, `sumTaxesPaid`), `GET /taxes` + Pulse `TaxPaidCard.vue`, net food cost. Open: the Vertex re-recording for the replay cases (`test/real/purchase-taxes.test.ts`) and the 246/248 check.

**Seen:** the triage total doesn't match the printed total, so the owner thinks the OCR is wrong. They also pointed out that food and alcohol carry different rates, and that some invoices print a discount, so "which number is the total" is ambiguous.

**Today:** the invoice schema has `total` only (`models.ts:158`); lines have `qty`, `unitPrice`, `total` with no rate; no subtotal, tax or discount fields. The prompt asks for the printed grand total and skips tax lines (`ocr.ts:63-65`; the ES pack skips IVA / recargo). Spanish facturas print **net** line prices with IVA added at the bottom, so `sum(lines)` is net and `invoice.total` is gross. The two UIs disagree: `InvoiceCard.vue:93` shows `invoice.total` (gross); `TriageDetailPage.vue:278/415/822` shows `sum(lines)` (net) while in review, and `invoice.total` once approved. Validation (`pipeline.ts:182-187`) tolerates the gap (0.98×–1.25×), so nothing flags it. Tax-aware margins exist only for **menu prices** (`docs/us-market-readiness.md` A6, `taxSettingFor()`); A7 there noted that food cost % wrongly uses gross `inv.total`. Negative lines are dropped (`ocr.ts:316`) and discounts are not modelled. Nothing distinguishes 10 % food from 21 % alcohol.

**Design (recommended; the alternative is in Open decisions):**

Extract the totals block the document prints, not a rate per line. Spanish facturas print a per-rate breakdown ("Base 10 %: 120,00 · IVA 12,00 · Base 21 %: 30,00 · IVA 6,30"); US invoices print subtotal / sales tax / total; VE prints base / IVA / IGTF. That block is far more reliable than inferring a rate for each line.

- Schema (`models.ts` strict, `schemas.ts` lenient): `subtotal` (net, after discount), `discount` (amount ≥ 0, optional), `taxes: [{ rate, base, amount, kind?: 'vat' | 'sales' | 'surcharge' | 'other' }]` (optional); `total` stays the **printed gross** and remains the canonical money figure. Add `baseSubtotal` for foreign documents, like `baseTotal`. Optional per-line `taxRate`, filled only when the document prints it per line (ES sometimes has a "% IVA" column).
- Prompt (`ocr.ts` + packs): extract the block; rules: `subtotal + Σ taxes.amount = total` within 0.5 %; a discount is a **positive** amount in `discount`, never a negative line; if only one of subtotal / total is printed, derive the other from the taxes block; never invent rates.
- Validation (`pipeline.ts`): use the real identity when the block exists; keep the 0.98× / 1.25× heuristic as the fallback. New warnings: `tax_mismatch`, `discount_unclear` (printed discount but subtotal ≠ Σ lines − discount).
- **Subtotal repair (2026-11-05).** The printed subtotal is the figure the model misreads most (a real ticket: subtotal read 551,70, lines 531,70, IVA 18,32 + 73,19, total 623,21; real-corpus albaranes where the model wrote the subtotal BEFORE the discount). When net lines − discount + Σ taxes (withholdings subtract) = the printed total — within 0.1 % or 5 ¢, tighter than the 0.5 % money tolerance so a missing line on a big invoice is not absorbed — but subtotal + Σ taxes ≠ total, the subtotal is the only odd figure: it becomes Σ lines − discount. One rule, `repairedSubtotal` in `shared/src/purchaseTax.ts`, applied at extraction (`taxes.ts repairSubtotal`, before the identity check and the rate attribution; adds the informational `subtotal_repaired` warning and keeps the model's reading in `subtotalRead` for the notice, both cleared at approval) and at approval / in the Triage preview (`keepsTaxBlock`, so a document extracted before the repair, already flagged `tax_mismatch`, keeps its printed total too). Gross-printed lines and a subtotal the reviewer typed are never repaired; a block the lines don't satisfy either stays flagged and approval re-sums the lines. Triage's "lines differ" highlight is `!keepsTaxBlock(...).linesMatch`, the check approval runs.
- **Per-line rate attribution (deterministic, no LLM).** A mixed invoice prints one base per rate but not which lines belong to which rate. After extraction, give every line a `taxRate` in this order: (1) a rate the document prints on the line (a "% IVA" column or a rate code, which the prompt copies when present); (2) otherwise the rate the country pack assigns to the line's category: ES `produce, meat, poultry, seafood, dairy, bakery, dry → 10 %`, `beverage.water / soft_drinks / juice / coffee_tea → 10 %`, `alcohol → 21 %`, `cleaning, other → 21 %` (keep the map in `countries/es/pack.ts`; bread, milk, eggs, fruit and vegetables are 4 % in Spain, so `produce` and `bakery` need a subcategory-level entry); US: one `salesTaxRate` with a taxable / exempt flag per category (grocery food exempt in most states, prepared items and supplies taxed); VE: the pack's IVA with the exempt list. Then **reconcile**: group lines by the attributed rate, sum the net line totals per group and compare with the printed base for that rate (tolerance 0.5 % or 0.05). If every group matches, mark `taxAttribution: 'confirmed'` and keep the per-line rates. If a group is off, try the single-line move that fixes both groups (one miscategorised line); if that works, apply it and add a `category_suspect` warning on that line; otherwise mark `taxAttribution: 'unresolved'`, keep the printed totals block and drop the per-line rates (never store a guess that the document contradicts). Where lines are printed **gross** (cash-and-carry tickets, supermarket receipts: the prompt reports `linePricesIncludeTax: true` when the line sum equals the printed total rather than the subtotal), net line cost = gross ÷ (1 + rate) using the confirmed rate; without a confirmed rate the document keeps gross lines and gets a `tax_mismatch` warning so the reviewer sees it. The reconciliation also doubles as a categorisation check: a drink filed under `dry` shows up as a 21 % base that doesn't add up.
- UI, one rule everywhere: **the big number is the printed total (gross)**, with the breakdown under it ("Base 150,00 · IVA 18,30 · Total 168,30", and "Descuento −10,00" when present). Triage card and detail page both show it; in review the detail page shows the *printed* total and highlights the line sum only when it disagrees with the subtotal. Vendor page and recent invoices use `total`.
- Reports: food cost % and spend charts use **net** (`subtotal`, fallback Σ lines), which closes A7. The "taxes window" the client asked for is **one card on Pulse** ("IVA soportado this quarter: 1 234 €", by rate on tap) with quarter / year tabs. In Spain this is the number they hand the gestor for modelo 303. No new page unless Luis decides otherwise.
- Card vs detail: the triage **card** shows only the gross total with a small "IVA incl." / "tax incl." hint; the full breakdown lives on the detail page. Keep the list clean for the target owner.
- Detail page (Nov 18, after a client asked "where is the tax?"): tax is **never a line** (it would become an ingredient). The breakdown is the receipt's footer, under the last line (Base / IVA 10 % / Total), with one note that is true for the document: kept out of dish costs and added up on Pulse; subtracted (credit memo); or "these tax-inclusive prices could not be split, the cost includes it" (gross lines, attribution not confirmed). No note on a delivery note, nor while approval would drop the block. A purchase with **no block at all** says Pulse will not count its tax (the card's `missing`), and in review the reviewer can **type the tax** (rate + amount): `@teremu/shared withReviewerTaxes` turns it into the block for both the preview and the approval (approve and expense bodies carry `taxes`); approval attributes the rates to the lines like a printed block.
- Expense bills: a scan approved as an expense keeps its tax block on the invoice document (`expenseDocSchema` has only `amount` and the `invoiceId` link). The Pulse tax card follows that link to count the bill's tax; manual expenses have no tax and are not guessed.
- Credit memos subtract their tax in the card; delivery notes are excluded (the matching factura carries the money, as everywhere else). Both are in the "done" check.
- Multi-currency: every `taxes[]` entry carries `baseAmount` (and `baseBase`) converted like `baseTotal`, per `docs/multi-currency.md`; the card sums base-currency amounts.
- All three extraction paths emit the block: the vision prompt, the text path (`ocr-text`, emailed PDFs and body-only invoices) and the **offline mock** (`mockExtraction`), otherwise local dev, the e2e tier and the demo never show the card. Demo profiles and `seed.ts` get a tax block derived from the country pack rates so the demo account's card is populated; totals stay equal to the line sums, so the pinned numbers hold.
- Migration: existing documents keep `total`; no backfill of approved documents (subtotal falls back to the line sum). Documents still pending in Triage are re-read once after the deploy (`npm run reread:pending`, `firebase/functions/src/reread.ts`, docs/deploy-runbook.md) so they are approved with a block. The tax card counts the period's approved documents that have no block apart ("12 documentos sin desglose de IVA (no incluidos)", `sumTaxesPaid` `missing`) and so does `getTaxSummary`, so a quarter that mixes old and new documents never reads as complete.
- Tests: unit on validation and on the attribution (confirmed, one-line fix, unresolved, gross-printed lines); record/replay on 10 corpus facturas with mixed rates, 3 with a discount and 2 gross-printed tickets (`docs/real-samples.md`); the Harbor Bistro pinned numbers must not move.

**Done:** card and detail page show the same number for every document in triage; the Pulse tax card shows IVA for the quarter, including expense bills, minus credit memos, without delivery notes, and is populated on the seeded demo; the eval still shows 246/248 totals on the corpus.

**Read first:** `docs/multi-currency.md`, `docs/us-market-readiness.md` (A6 / A7), `docs/llm.md`, `docs/real-samples.md`. **Files:** `models.ts`, `schemas.ts`, `ocr.ts`, `countries/*/pack.ts`, `pipeline.ts`, `domain.ts` (food cost), `InvoiceCard.vue`, `TriageDetailPage.vue`, `PulsePage.vue`, i18n `pages/triage.ts`, `pages/pulse.ts`.

### 8. Vendor tax id on the vendor page

**Status (2026-11-05, revised):** built as briefed (OCR `vendorTaxId`, contact `taxId` first wins, `taxIdConflicts` notes, vendor page display/edit with the pack label and "looks wrong" hint), plus **matching by tax id**: after extraction, on every path (`pipeline.ts runExtraction` → `vendorByTaxId`), a read id that exactly one vendor contact holds renames the document to that contact's name — only when the printed name is not a known vendor itself (no contact of its own, no approved documents under its key) (`vendorNamePrinted` keeps what the page printed; Triage shows it under the vendor field). No match, two contacts holding the id, or a printed name that is already a known vendor leave the name as read (a different id on its contact goes through the conflict note at approval). The restaurant's own CIF is guarded without being stored as a setting: the id each document prints in the buyer block (or beside the restaurant's name, after a swap) is learned into `restaurants/{rid}.buyerTaxIds` (max 10, from two distinct vendors, never an id a contact holds — `pipeline.ts learnBuyerTaxId`), and such an id is dropped from `vendorTaxId` at extraction, never matched to a contact and never filed on one at approval. Merging two existing vendors that share an id stays a hint on the vendor page: vendor names live on invoices, expenses and ingredients' `lastVendorName` with no vendor entity, so a one-tap merge needs the alias table below.

**Seen:** they want the vendor's CIF (Spain), EIN (US), RIF (Venezuela) visible with the vendor.

**Today:** no vendor entity. Vendors are derived from `invoice.vendorName` (`domain.ts:618`); stored vendor data is `vendorContactSchema` (name, email, phone, `models.ts:647`). No tax id anywhere: not extracted, not shown.

**Do (same agent as item 4):** add `vendorTaxId` to the OCR output and the invoice; add `taxId` to `vendorContactSchema`; when an approved invoice carries a `vendorTaxId` and the vendor contact has none, store it (first wins; a conflicting value later adds a `vendor_taxid_conflict` note on the vendor page rather than overwriting). Packs supply `taxIdLabel` (CIF/NIF · EIN · RIF) and a light format check (ES: letter + 7 digits + control character; VE: J-12345678-9; US: 12-3456789), used only to show a "looks wrong" hint. Show it on `VendorDetailPage.vue` under the name, editable in the contact sheet. **Not in this brief:** merging two name variants that share a tax id. Vendors are keyed by name with no entity (`domain.ts:618`), so a merge needs a vendor alias table mirroring the ingredient identity work (`docs/ingredient-identity-plan.md`); that is a separate item once tax ids have accumulated. For now the vendor page may show "same tax id as {other vendor}" as a hint, nothing more.

**Done:** a corpus factura shows the vendor's CIF on the vendor page after approval; editing works; i18n in `pages/vendors.ts`.

**Files:** `models.ts`, `schemas.ts`, `ocr.ts`, `countries/*/pack.ts` + `types.ts`, `domain.ts`, `VendorDetailPage.vue`, the vendor contact sheet, i18n.

### 9. Chart time ranges

**Seen:** every chart is "8 weeks". They want quick tabs (weekly, monthly, quarterly, yearly) on every chart in the app.

**Today:** `domain.ts:566 weeklySeries()` always builds 8 weekly buckets; `WINDOW_DAYS = 56` (`:1033`); seven charts share it (Pulse ×3, `SpendDrilldown`, `DishDetailPage` units sold, vendor spend in `VendorDetailPage` and `ProvidersPanel`, `IngredientDetailPage` purchases). Titles hardcode "8 semanas / 8 weeks" in the `pulse`, `menu`, `pantry` and `vendors` locales and in `assistant/code/appHelp.ts:106,146`. No shared range selector. The API already accepts `?days=` (`api.ts:143 windowDays`, capped by `PLAN_LIMITS.historyDays`: free 90, pro/max 3650), but the client never sends it; list defaults are 180 / 365 / 365 days with `limit(500)`.

**Do:**
- One `RangeTabs` component and one `useRange()` composable (single source of truth, persisted in `localStorage`, shared across pages so the owner picks once). Ranges: **4 weeks · 12 weeks · Quarter · Year** (bucket = day for 4w, week for 12w and quarter, month for year). Free plan: Quarter / Year show the upsell state the plan already uses elsewhere (90-day history cap).
- `weeklySeries` → `bucketSeries(range)`; migrate the seven charts; titles lose the "8 weeks" suffix (the tabs say it). Update `appHelp.ts` copy and `docs/product.md:59`.
- Stores pass `days=` for the selected range. A year of invoices for a heavy Pro is more than 500 documents, so the Year tab needs either pagination or a small `GET /stats/series?days=` rollup. Recommend the rollup: it also cuts Firestore reads, which `docs/business-model.md` names as the next COGS line.
- The Pulse **stat cards** (expenses, revenue, food cost %, and the tax and beverage cards from items 7 and 12) follow the same selected range, with their labels ("this week" → "last 4 weeks" / "this quarter" / "this year"), so the page never contradicts itself. Pantry value is a point-in-time number and ignores the range.
- Keep it simple: tabs sit once at the top of Pulse and once on each detail page; no custom date pickers.

**Done:** every chart that said "8 weeks" responds to the tabs; the choice persists across pages; the free plan sees the cap state; `npm run test:unit` covers `bucketSeries` for the four ranges including year boundaries.

**Read first:** `docs/animations.md` (tab transitions); the `dataviz` skill for bucket and axis rules. **Files:** `domain.ts`, new `app/src/components/RangeTabs.vue` and `app/src/composables/useRange.ts`, the seven chart pages / components, stores (`invoices.ts`, revenue, expenses), optional `api.ts` rollup, four locale files, `appHelp.ts`, `docs/product.md`.

### 10. Triage thumbnails

**Seen:** the triage list shows the same receipt icon for every item; the owner can't tell invoices apart.

**Today:** `InvoiceCard.vue:64-71` is a placeholder box that doubles as the view-transition hero source. No thumbnail exists anywhere: scans live at `receipts/{rid}/{invoiceId}.jpg`, emailed documents at `receipts/{rid}/{id}/p{n}.jpg`; `GET /invoices/:id/image` returns the full 1600 px JPEG (`api.ts:490`). Functions already depend on `@napi-rs/canvas`.

**Do:** generate a 240 px-edge JPEG (quality 0.7, about 10 KB) **server-side** in the pipeline right after the first page is stored (one place covers camera, PDF, email and share paths) at `receipts/{rid}/{id}/thumb.jpg`; expose `GET /invoices/:id/thumb` with the same auth and cache headers as the image route; set `thumbReady: true` on the document. `InvoiceCard` shows it (icon fallback while pending or for text-only email invoices) and keeps the hero `view-transition-name`. Backfill is lazy: the thumb route generates on first miss for old documents.

**Done:** new scans show their thumb within seconds; old ones after the list is first opened; the hero morph still works; emulator integration test for the thumb route.

**Read first:** `docs/animations.md` (hero rule), `docs/email-ingestion.md` (storage layout). **Files:** `pipeline.ts`, `api.ts`, `email/ingest.ts` (same helper), `InvoiceCard.vue`, `app/src/stores/invoices.ts`, `models.ts` / `schemas.ts` (`thumbReady`).

### 11. Recipe editor: tap-to-add ingredients

**Seen:** adding ingredients to a dish with none is tedious: a native select per row, no search, one row at a time.

**Today:** an inline overlay in `MenuPage.vue` (`:570-672`): "+ Add ingredient" pushes an empty row with a `<select>` listing preps, dishes and every pantry ingredient; qty + unit per row; "Create new" inline. A searchable `IngredientPicker.vue` already exists (search, Suggestions, All) but is used only by the link / merge sheets.

**Do:** for a dish with no lines (and as the "add" action for any dish), open a full-height picker: a searchable list of pantry ingredients and preps as tappable rows; tapping toggles selection; a sticky footer says "N selected · Continue". Continue turns the selection into rows that ask only qty + unit, with the stock unit preselected and focus on the first qty. A Suggestions section on top (ingredients the AI drafted for similar dishes, or the most used). Reuse `IngredientPicker.vue` with a multi-select mode. The same picker replaces the per-row select in edit mode ("change ingredient"). "Create new" lives in the picker's empty-search state.

**Done:** from an empty dish, 5 ingredients are added with 5 taps and 5 quantities; edit uses the same picker; `docs/prep-recipes.md` rules untouched (preps selectable, dishes as sub-recipes stay).

**Read first:** `docs/prep-recipes.md`, `docs/animations.md`. **Files:** `MenuPage.vue`, `IngredientPicker.vue`, i18n `pages/menu.ts`.

---

## P2 — features the client expects next

### 12. Raw materials: food vs beverage

**Status (2026-11-05):** implemented, not committed — `categoryGroup` / `CATEGORY_GROUPS` in `shared/src/vocab.ts` (`other` → supplies: it is the catch-all for what is not a recognisable food); `beverageSpend` / `drinksRevenue` / `beverageCost` and the grouped `spendTree` in `app/src/lib/domain.ts`; the Beverage card beside food cost on Pulse (follows the range; says "of drinks sales" or "of total sales"). Drinks revenue is the POS's net per dish (`itemsNet`, written by `pos/project.ts`) when present, else an estimate at qty × net menu price. Spend lines are walked once (`eachSpendLine`); a category whose credit memos outweigh its purchases clamps to 0 in both the card and the drilldown. Drilldown supplies label: "Limpieza y otros" / "Cleaning & other". Beverage spend comes from the breakdown set, so it equals the drilldown's Beverage slice. Food cost % unchanged; demo-profile tests pass unpinned.

**Seen:** they think in two buckets, food and drinks, each with its own cost %.

**Today:** categories are `produce, meat, poultry, seafood, dairy, bakery, dry, beverage, alcohol, cleaning, other`; there is no food / beverage grouping; "food" in `domain.ts:33` means "not an expense or a delivery note", and food cost % includes beverage and alcohol.

**Do:** one derived grouping in `shared/src/vocab.ts`: `categoryGroup(category) → 'food' | 'beverage' | 'supplies'` (beverage + alcohol → beverage; cleaning → supplies). No schema change on ingredients. **Food cost % keeps its current definition** (decision 5: it still includes drinks, so the pinned Harbor Bistro numbers do not move); a new **Beverage %** card shows beverage + alcohol spend vs revenue next to it. The spend-by-category drilldown gets Food / Beverage / Supplies as its first level. Vendor and dish pages unchanged. Depends on item 7 so both ratios use net. Revenue split stays simple: if POS categories (item 13) tag drinks, beverage % uses drinks revenue; otherwise it uses total revenue and the card says so.

**Done:** Pulse shows the new Beverage % next to the unchanged food %; demo profile tests pass without re-pinning (`docs/demo-profiles.md`).

**Read first:** `docs/demo-profiles.md`. **Files:** `vocab.ts`, `domain.ts`, `PulsePage.vue`, `SpendDrilldown.vue`, i18n `pages/pulse.ts`, demo tests.

### 13. Square: categories, prices, catalog UX

**Seen:** menu prices weren't right, Square categories aren't used, the integrations page needs to fit "our structure".

**Today (`firebase/functions/src/pos/providers/square/catalog.ts`):** one item per variation; price from `location_overrides[location].price_money`, then `price_money`; `VARIABLE_PRICING` → null; multi-variation names become "Item — Variation". Categories are not fetched (`types.ts:41` has no `category_id`). Our menu has only a free-text `section` (`models.ts:235`). Menu prices are never overwritten by Square; a mismatch only appears as a drift line. Imported dishes come through `MenuScanWizard` with name + price.

**Do:**
- Reproduce the price problem first: put the client's catalog shape (variations, location overrides, variable pricing, modifiers) into a fixture and assert. Likely causes: items with several variations where the dish maps to one of them, prices stored only as overrides for a *different* location, and tax-inclusive prices (Square `price_money` is pre-tax in the US and may be tax-inclusive in ES: respect `pricesIncludeTax` from the country pack).
- Fetch `CATEGORY` objects and each item's `categories` / `reporting_category`; carry `category` on `PosCatalogItem`; on import, set the dish `section` from the category name and tag beverage categories so item 12 can split revenue.
- Review page: group unlinked items by Square category; one-tap "create all in this category" and "ignore category" (modifiers, retail). An "Apply Square price" action on drift lines (explicit, never automatic).
- Builds on item 2's messaging; this brief owns the catalog logic only.

**Done:** fixture tests for the price cases; a connect in the emulator groups by category; applying a price updates the dish.

**Read first:** `docs/pos.md`, `docs/multi-currency.md`. **Files:** `pos/providers/square/{catalog,types}.ts`, `pos/catalog.ts`, the matcher, `PosLinksPage.vue`, `MenuScanWizard.vue`, `models.ts`, i18n.

### 14. Batch upload / document dump

**Status (2026-11-05):** built, uncommitted. `ImportPage.vue` (`/import`, from Settings and the scanner's tool row; ZIP via a dependency-free reader, `lib/zip.ts`, on the platform's `DecompressionStream`), batches in `restaurants/{rid}/imports` (`imports.ts`), uploads through `uploadDocument` (the scanner's path, `X-Import-Id`), one fingerprint for scans, imports and email (`dedupe.ts`, `imageHashes` holds the original file's SHA-256), the meter's overflow stored as invoice status `deferred` and read by the hourly `importRelease`, Triage's batch chip + approve-all. Tests: `test/imports.test.ts` (incl. 150 files from `docs/samples/dummy`), `lib/zip.test.ts`, `lib/batchImport.test.ts`, `e2e/tests/scan/import.spec.ts` (not run yet). Review fixes (same day): approve-all runs one by one, oldest first, behind the first-approval currency prompt; approval only rolls an ingredient's price forward from a document at least as recent as the price's own (`lastPriceDate`, `pipeline.ts priceMovesForward`); batch uploads take a slot atomically with the meter (no more documents than declared); the deferred queue (`importDeferredCount`) is capped at one month of scans, released fairly across restaurants up to 80 % of each month, dismissable in Triage; an emulator plan upgrade releases right away (the Stripe webhook binds no LLM key, so production waits for the hourly tick).

**Seen:** a switching restaurant wants to bring a year of documents at once and needs a guided process, even a plain dump.

**Today:** the scanner inputs accept multiple images / PDFs and upload in parallel (`ScanPage.vue:289`), PDFs through a serial queue; there is no progress list, per-file status, dedupe, or guidance. Quota is per document (`consumeScan`; free 25 / pro 500 / max 1500 per month); the cap shows an upsell card. Email backfill is 31 days once.

**Do (after the pricing decision in Open decisions):**
- A guided "Import your documents" flow reached from Settings and from the scanner's overflow: step 1 explains what to drop (photos, PDFs, a folder, a ZIP) and the quota it will use; step 2 is a drop zone / multi-picker with a live list (name, pages, status: queued · uploading · reading · done · duplicate · failed, retry per row), client concurrency 3; step 3 is a summary ("128 documents · 112 read · 9 duplicates · 7 need review") with a button to triage filtered to the batch.
- Backend: a `batchId` on each document; duplicate detection **reuses the email ingestion fingerprint** (`docs/email-ingestion.md`, one implementation shared by both paths, so an invoice that arrived by email and again in a dump is caught) plus an image hash before any OCR spend; a batch document with counters so the list survives reloads; the quota check happens once up front ("this will use 128 of your 372 remaining") instead of failing at document 26.
- Triage gets a "batch" filter chip and approve-all for batch documents without warnings.
- Pricing: documents count against the normal monthly quota (`consumeScan`, decision 4). The pre-check says "this will use 128 of your 372 remaining this month"; when the batch doesn't fit, the flow offers to import what fits now and queue the rest for next month, or to upgrade. No new plan field.

**Done:** 150 mixed files from `docs/samples/` import in the emulator with correct counts; duplicates are not re-OCR'd; the quota pre-check blocks early on Free and offers the partial import.

**Read first:** `docs/business-model.md`, `docs/email-ingestion.md` (dedupe already exists there), `docs/testing.md`. **Files:** new `app/src/pages/ImportPage.vue`, `ScanPage.vue` (shared `ingest()`), `api.ts`, `pipeline.ts`, `models.ts`, `plan.ts`, a new i18n module.

### 15. Share an invoice from WhatsApp

**Status (2026-11-05):** web part built (manifest `share_target`, `sw.js` handler, Cache Storage inbox in `shareTarget.ts`; unit-tested), **untested on a device**. Native part unchanged.

**Seen:** "share to Teremu" from WhatsApp and have it scanned.

**Today:** fully designed and coded (`docs/share-target.md`, commit 1a86689): a local Capacitor plugin with Android intent filters and an iOS Share Extension template, the pull-based bridge `shareTarget.ts`, and a confirm card in `ScanPage.vue`. **Never compiled**: `app/android` and `app/ios` don't exist, `cap add` was never run (`docs/mobile-release-plan.md`, status "nothing built").

**Decided (8): PWA now, native later. Two parts:**
- **Now (about a day, web):** PWA Web Share Target: add `share_target` (POST, multipart, files `image/*` and `application/pdf`) to the manifest, a service-worker fetch handler that stores the files and redirects to `/scan`, and have `shareTarget.ts` pull from that store the way it pulls from the native inbox. An installed Android Chrome PWA then appears in WhatsApp's share sheet. iOS Safari doesn't support it; that stays native.
- **Native:** blocked on the store-release plan (generate the shells, Xcode target for the extension, App Group, URL scheme). Do it as the first task of that plan, not here.

**Done (web part):** on an installed PWA on Android, sharing a photo from WhatsApp lands on the scanner card; a unit test covers the store → `pendingShare` path.

**Read first:** `docs/share-target.md`, `docs/mobile-release-plan.md`. **Files:** the web manifest, the service worker, `app/src/lib/shareTarget.ts`, `docs/share-target.md`.

---

## P3 — design before building

### 16. Payroll section

**Seen:** payroll is the other huge expense; it's a document they'd scan, not an invoice.

**Today:** not modelled. Doc types are `invoice | delivery_note | credit_memo`; payroll is only a user tag ("Personal") on expenses in seeds and demo profiles. `docs/bank-feeds.md` treats recurring payroll debits through counterparty rules.

**Recommendation (keep it simple):** no payroll page. Add a doc type `payslip` the classifier recognizes (nómina / payslip / recibo de salarios / pay stub), extracted into an expense with the "Staff" tag and fields `period`, `employeeCount` (optional, from a summary sheet), `gross`, `netPaid`, `employerCost` (gross + employer social security; in Spain the "coste empresa" line). The expense amount is the employer cost, which is what hits the P&L. Pulse's expense card and the spend drilldown already show tagged expenses, so "labour %" is one more derived number on the existing card (employer cost vs revenue), next to food / beverage %. Monthly summary sheets from the gestoría cover every employee at once, which is what owners actually have; single payslips also work. Privacy: payslips carry names and IDs, so store only the figures, keep the image under the same per-restaurant rules, and redact in the assistant.

**Decided (6):** labour % on Pulse, figures only, never per-employee data. One agent: classify + extract + expense mapping + Pulse number, about a week, after item 7. The brief above is the spec.

### 17. Bank account sync

**Seen:** cross-reference payments against documents: paid-but-no-receipt and receipt-but-not-paid.

**Today:** `docs/bank-feeds.md` is a complete design (provider interface, matching tiers, flag queue, compliance); no code. It recommended Tink first for Spain and Plaid for the US. Phase 0 is no-code: pricing quotes, the ES agent-registration question, a DPIA. Phase 1 (foundation) was targeted for Nov 2026 after email ingestion, which shipped Oct 31.

**Decided (7): Plaid first, for both markets.** Phase 0 (Luis, not an agent): Plaid quote and sandbox access, plus a per-institution check of Plaid's Spanish coverage for the banks the pilot restaurants hold; Tink stays the second adapter behind the same interface if coverage falls short. Then one agent updates `docs/bank-feeds.md` (provider order, Phase 1 = `plaid.ts` + mock) and starts Phase 1. The "receipt-but-not-paid" direction is in the doc's "Later" list (invoice ↔ transaction ledger) and moves into Phase 3, since it is what the client asked for.

**Re-decided (Luis, 2026-11-05, later the same day):** Phase 1 is a monthly bank statement upload on every plan (Norma 43, Excel, CSV, OFX, PDF; no aggregator) with the three lists (paid but no receipt, receipt but not paid, matched); Plaid becomes Phase 2, Pro / Max only, after Phase 0; cross-location matching is Phase 3. The spec and the 1a / 1b / 1c build list are in `docs/bank-feeds.md`.

---

## Decisions (Luis, 2026-11-05)

All eight open questions were settled the same day. The briefs above are written to these answers.

1. **Tax model (item 7): totals block,** plus deterministic per-line rate attribution from the category map, reconciled against the printed per-rate bases (added the same day for mixed food-and-drinks invoices and gross-printed tickets). The LLM never infers a rate. The big number everywhere is the printed gross total.
2. **Taxes window: a Pulse card** with quarter / year tabs. No Taxes page.
3. **Chart ranges (item 9): 4w · 12w · Quarter · Year**, the same tabs in every market. Free plan sees Quarter / Year as the history-cap upsell.
4. **Batch import (item 14): counts against the monthly quota.** No import pack, no `importAllowance`. The flow shows the quota it will use up front and points to Pro / Max when it doesn't fit; the pricing hook in the brief is dropped.
5. **Food vs beverage (item 12): keep food % as it is** (it still includes drinks) **and add Beverage %** as a second number. The Harbor Bistro pinned numbers do not move.
6. **Payroll (item 16): labour % on Pulse, figures only.** No per-employee data is ever stored.
7. **Bank feeds (item 17): Plaid first, for Spain and the US.** This reverses the order in `docs/bank-feeds.md` (which chose Tink for Spain). Phase 0 for Luis: Plaid quote and sandbox, and a per-institution check of Spanish coverage for the banks the pilot restaurants use (CaixaBank, Santander, BBVA, Sabadell, the regional cajas) before committing. The adapter interface in the doc is unchanged, so Tink stays the second adapter if Spanish coverage falls short.
8. **Share target (item 15): PWA Web Share Target now**, native when the store-release plan generates the shells.
