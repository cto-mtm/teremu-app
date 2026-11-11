# Assistant refinement, stock reminders, notifications, exports (plan, 2026-11-10)

Status: §1 (assistant FAB) and §3a (low-stock banner, mailto: orders, order email removed) are
**committed**; unit, integration and e2e tiers pass; not eyeballed in a browser. Everything else is plan.
Origin: a review of a competitor's public pages (Super, super44.ai) against `assistant/tools.ts` and a
client request for visibility on the theoretical pantry ("remind me to order what's about to run out").

## Decisions (Luis, 2026-11-10)

1. **Teremu does not send orders.** Orders leave from the owner's own mail app (`mailto:`) or WhatsApp
   (`wa.me`). Removed: the in-app button, `kitchen.sendOrder`, `POST /orders`, `orderSchema`,
   `orderEmail` and its copy, the `supplier-order` mail kind and its per-supplier cap. The shared mail
   caps (restaurant, user, invite / claim recipient) stay and are tested through invites.
2. **The low-stock reminder is frontend only**: a banner in the app notice slot with "Ya lo pedí" and
   "Más tarde", answered per browser (§3a).
3. **The daily brief is push only**, from the app. No email brief. There is no push infrastructure yet (§6).
4. **Settings must be restructured** before notification settings are added (§7).
5. **Exports are time-gated like the charts**: the recent window is free, older needs a paid plan (§5).
6. **Recipe edits stay out** of the assistant.

## Principles

1. **Make it easier to do what the chef already wants; never tell them how to cook.** The assistant
   transcribes and does arithmetic; no substitutions, techniques or "cheaper ingredient" suggestions.
   Add this to `assistant/prompt.md` as a hard rule. Business advice (price, vendor, timing) is fine.
2. **Teremu sends nothing the person didn't turn on.** Every proactive message is a setting, defaults
   are off or quiet, and each one can be silenced where it appears.
3. **Drafts, not sends.** Vendor messages are text plus `mailto:` / `wa.me` links built from the
   contact already on file; the person's own app sends them.
4. **Deterministic first.** The brief and the reminders are computed and templated, not written by the
   model: no LLM cost per push, the same numbers the screens show.

## 1. Assistant as a FAB (built, committed)

- `AppShell.vue`: the sidebar "Assistant" row is gone; the phone FAB shows on every viewport. On `md+`
  it sits bottom-right as the primary (ember) FAB; the launcher FAB stays phone-only.
- `PwaBanners.vue`: on `md+` the install banner moves up (`bottom-24`) to clear the FAB.
- To check in a browser: the FAB on Pulse, Pantry, Menu, Triage; pages whose last row has buttons at
  the bottom right (the FAB can cover them; add bottom padding to `main` on `md+` if so); the modal.

## 2. Assistant tools (first batch built: getLowStock + vendor order, 2026-11-10)

**Built:** `getLowStock` (one tool: without `vendor` what is running out; with it, that vendor's order lines and whether an email / phone is saved), `groceryList` moved to `@teremu/shared`, the prompt rules (running low, never *not ordered*; never tell the chef how to cook). **The vendor message UI (Luis, 2026-11-10):** no new card format in the package; the message and its Email / WhatsApp / Copy buttons live in the app (`VendorOrder.vue`): in the Pantry grocery sheet and as a *Suggested order* card on the vendor page, with *Add a contact* when neither is saved. The assistant writes the message and opens the sheet. The prompt prefix is at its 20000-character budget: the next batch must trim before it adds. **Second batch (built, 2026-11-10):** `getSales` (`getDishSales` + `getSalesTrend` as one tool with `by`), `compareVendors`, `getCostImpact` (`getPriceChangeImpact` + `simulateCostChange` as one: no `changePct` = the last real change), `getTriageQueue` (a `query` row), `getPosStatus`, `getBankStatus`, `proposeRevenue`, `proposeExpense` (`POST /revenue` now accepts a day with no dishes), and `bank` as an `openScreen` target. Prompt prefix 23.4k of a 25k budget: the next batch trims first.

**Not built, and why:** `proposeDishPrice`, `proposeStockCount` and `proposeApproveInvoice` need `PUT /menu-items/:id`, `PUT /ingredients/:id/count` and `PUT /invoices/:id/approve`; a propose row's `confirm.path` is static in `@mtmcya/assistant` (`vue/actions.ts`), so an id in the path needs a package release (placeholders filled from the input, like handoff paths) shared with the other apps. Until then the assistant hands off (`openDish`, `openIngredient`, `openTriage`). `proposeNotificationSetting` is moot: notifications are a per-device browser setting (§4) the server cannot change. `priceQuestion` / `missingItem` vendor drafts: `getLowStock` covers the order; the other two kinds would need the invoice line in the message and a place in the app for the buttons (the vendor page is the natural one).


**Read:** `getLowStock`, `getDishSales` (portions by dish from `itemsSold`), `getSalesTrend` (week /
weekday), `getPriceChangeImpact`, `getBankStatus`, `getTriageQueue` (list, not just count),
`getPosStatus`, `compareVendors`, `simulateCostChange`.

**Draft (no side effects):** `draftVendorMessage`, kinds `order` (from the grocery rows),
`priceQuestion` (an invoice line vs the previous price), `missingItem`. The card shows the text and
Email (`mailto:`), WhatsApp (`whatsappLink()`) and Copy buttons.

**Propose (confirm card, then endpoint):** `proposeDishPrice`, `proposeRevenue`, `proposeExpense`,
`proposeApproveInvoice`, `proposeStockCount` (the existing true-up), `proposeNotificationSetting`.

**Handoffs:** `openScreen` lacks `bank`, the POS review page, export and the new Settings groups. Add
them to the enum and to `getAppHelp`'s `open` field.

Prerequisites this needs (gaps found in review):
- **`groceryList` moves to `@teremu/shared`.** It lives in `app/src/lib/domain.ts`, but tools run on
  the server. It already depends only on `expandUsage` (shared), so the move is mechanical; the app and
  the tool then compute the same rows.
- **The assistant can't see "Ya lo pedí".** That answer is in the browser (decision 2). `getLowStock`
  must say "running low", not "you haven't ordered"; the prompt should not nag about it.
- **A draft card with link buttons may need a package change.** Today's rows are `query` / `code` /
  `propose` / `handoff`; a card whose buttons are `mailto:` / `wa.me` links is not one of them. Check
  `@mtmcya/assistant` card formats first (`assistant-tool` skill); if missing, it is a package release
  shared with the other apps.
- **Prompt budget.** `tools.ts` notes the prompt prefix has a budget. ~16 new rows on top of 23 is a
  lot: merge where possible (`getDishSales` + `getSalesTrend` as one tool with a `by` input) and ship
  in batches, each with its fixtures, mock script and eval case (`assistant-tool` skill).
- **Every row needs a permission** (`finance:read` for sales and bank, `pantry:read` for stock,
  `vendors:read` for vendor drafts) and the existing plan gate (assistant turns) covers cost.

## 3. Stock reminders (theoretical pantry)

`groceryList()` computes usage per day from the last 14 days of sales and `daysLeft`; the Pantry
grocery sheet groups rows by last vendor with Email (`mailto:`), WhatsApp and Copy.

Next, after §3a:
- **"Low" chip and filter in Pantry** for the same rows the banner uses.
- **Configurable thresholds** (Settings → Restaurant, stored on the restaurant doc so every member and
  device agrees): banner threshold (`LOW_STOCK_DAYS`, today 3) and cover window (`GROCERY_COVER_DAYS`,
  today 7).
- **Vendor lead time and order days** on the vendor contact, so the banner can say "order today"
  (`daysLeft - leadDays <= 0`). Default lead time 1.
- **Per-ingredient mute** (never remind me about salt): a field on the ingredient, so it needs a
  backend change; it is the one piece of the reminder that is not frontend-only.
- **Honest limits:** show "last counted N days ago"; no reminder without usage data. Without a POS or
  logged revenue the feature is silent, and the grocery sheet's empty state should say why.

### 3a. Built (committed)

- `lib/lowStock.ts` (+ test): rows with real usage and under `LOW_STOCK_DAYS = 3` days of stock.
  "Ya lo pedí" marks those ingredients done until they stop being low and run low again; "Más tarde"
  hides the banner for the local day. State: `localStorage` key `teremu-lowstock:<rid>`. "Done" is only
  pruned against a finished store load, so a location switch does not forget it.
- `lib/appNotice.ts`: notice id `lowStock`, last in priority (never covers the POS or bank notices).
  `composables/useAppNotice.ts` builds it from `groceryList()`.
- `lib/mailto.ts` (+ test): prefilled link; the body is dropped past ~1900 characters (use Copy).
- Known limits: it needs `pantry` access AND loaded revenue (`finance`), so a cook without finance
  access never sees it; answers are per browser, so a shared kitchen tablet and the owner's phone each
  ask once; the computation runs on every page (cheap today, revisit with large menus).

## 4. Notifications (built: browser reminders, 2026-11-10)

**Decision (Luis, 2026-11-10): browser notifications with no backend.** Built: Settings → You → Browser notifications (`NotificationsCard.vue`, `composables/useBrowserNotify.ts`, `lib/browserNotify.ts`). While Teremu is open but out of sight (a background tab, the installed app's window) for 3 seconds, the notice in the app slot (low stock, POS products to confirm, bank statement) is also raised as a system notification through the service worker, with the notice's action and *later* as buttons (Chromium shows buttons; other browsers the notification only). A click focuses the app and navigates where the banner would (`public/sw.js` `notificationclick` posts the in-app path; only paths, never another site); *later* does what the banner's *later* does. Once a day per notice text, per device (`localStorage` `teremu-notify`); the permission is asked from the button, never on load; not offered in the native shell. Limits: nothing with the app closed (that is push, §6); one notice at a time, the one the slot shows. The rest of this section (push topics, the daily brief) still stands for §6.


Channels: **in-app notice** (exists) and **push** (§6). No email for briefs or reminders (decision 3);
existing transactional emails (invites, listing claims, email-quota, re-auth) are unchanged.

Settings live in two places:
- **Per member** (`users/{uid}`, follows them across devices): which topics reach me by push, brief
  time and days, "skip when nothing changed".
- **Per restaurant** (restaurant doc): thresholds (low stock, price hike %, margin slip), closed days.

Topics: `dailyBrief`, `lowStock`, `priceHikes`, `marginSlip`, `bankMonthly`, `posToConfirm`.
- **Defaults are off.** The brief is offered once (notice slot) after the person has data worth a
  brief; "no" is remembered.
- **At most one push per member per day** from Teremu; topics roll into the brief.
- **Content follows permissions.** A member without `finance` gets no sales numbers; the brief is built
  per member, never one text for everyone.
- **Multi-location.** A member of several locations gets one brief per location they turned on, or one
  combined: decide (open decision below).
- In chat: "stop the brief" → `proposeNotificationSetting`, confirmed by the person.

What the brief says (to decide; draft): yesterday's net sales vs the same weekday last week, food-cost %
this month, ingredients about to run out, invoices waiting in triage, POS products to confirm. Each line
only when it has something to say; nothing to say = no push.

## 5. Exports (built: CSV, 2026-11-10)

**Decision (Luis):** the free window is the current period only. Built as the current calendar quarter on Free (`402 export_history` for an earlier start), any period on a paid plan. Datasets so far: invoices, invoice lines, expenses, revenue, tax paid by rate (`docs/architecture.md` § Data exports). Not built: vendor spend, stock value, dish costs, XLSX, the accountant ZIP and the expiring link. Note the cost of the choice: on Free, last quarter's books are out of reach in the first weeks of the next one, which is when they are filed.

The original plan, kept for the reasoning:

1. **Export sheet** (screen `export`, permission `finance:read`; invoices also need `triage:read`):
   pick a dataset and a period. Datasets: invoices (header and lines), expenses, revenue, tax paid by
   rate, vendor spend, stock value, dish costs.
2. **Locale-correct CSV**, mirroring the import conventions: Spain `;` and decimal comma, UTF-8 with
   BOM; US `,` and decimal point; ISO dates. Base currency, document currency in its own column.
3. **XLSX** after CSV (a minimal writer; the repo has a reader and a fixture builder).
4. **Accountant package**: a zip of the CSVs, a one-page summary and the original document images.
   Needs a store-only ZIP writer (`shared/src/zip.ts` only reads). Built on the server for big periods.
5. **Send to accountant** (later): an expiring download link, not an attachment.
6. Assistant: `openScreen` to the export sheet; no tool returns the export data itself.

**Time gate (decision 5) — a trap to avoid.** The charts' Free window is `historyDays: 90` (rolling).
A rolling 90 days cuts the previous quarter for anyone filing tax in the first 20 days of the next one
(e.g. 20 Oct − 90 days = 22 Jul, so 1–21 Jul of Q3 is missing). The free window should be **whole
calendar periods**: the current and the previous quarter (or month), not a rolling count of days.

Unverified: which formats Spanish gestorías import (A3, Sage, ContaPlus); ask clients before building a
vendor-specific one. QuickBooks bill-CSV columns: check before promising.

## 6. Push notifications (not built)

Nothing exists: no `@capacitor/push-notifications`, no FCM in `app/` or `functions/`.
- **Native (Capacitor):** `@capacitor/push-notifications`; `google-services.json` /
  `GoogleService-Info.plist`; an APNs auth key uploaded to Firebase (account-owner console steps).
- **PWA / web:** FCM web push through the service worker; iOS only for an installed PWA. Ask permission
  on the opt-in tap, never on load (a denied prompt can't be asked again).
- **Backend:** device tokens at `users/{uid}/devices/{token}` (platform, locale, last seen), dropped on
  `UNREGISTERED`, on sign-out from that device, and on account deletion; a scheduled function (hourly)
  sends each member's brief at their local time through `firebase-admin` messaging. The member's time
  zone: the restaurant's, unless the device reports another.
- **Tap → screen:** the payload carries an `openScreen`-style target; the app routes it on launch
  (Capacitor `pushNotificationActionPerformed`, web `notificationclick`).
- **Docs:** `docs/security.md` (device tokens are new personal data) and the privacy policy.
- **Tests:** integration for the token routes (401 / 403 / happy path) and the brief builder (pure,
  unit-tested: permissions, "nothing to say", closed days); FCM mocked offline like the other providers.

## 7. Settings restructure (built: tabs and search, 2026-11-10)

**Decision (Luis): tabs, plus a search box.** Built: six tabs (You, Restaurant, Money, Connections, Team, Plan; a tab with no card the member can see is hidden) and a search over every card's title and description, accent- and case-insensitive; while it has text the tabs step aside. lib/settingsGroups.ts maps card to tab; the open tab is remembered for the session (sessionStorage), and ?card= opens the card's tab. The OAuth returns from the POS and the reauth email now carry card= so they land on their card; a return from Checkout with no card opens Plan. The proposal below is kept for the reasoning; per-member notification settings (§4) still need their place in You.

`SettingsPage.vue` is one ~700-line scroll of 14 cards (`SETTINGS_CARDS`, plus `import`, which is a card
but not in the list). Proposal: groups, each its own page (sidebar on desktop, drill-down on phones).
Gap found: language and units are **per person** (every member sees them), the rest is per restaurant;
mixing them under "Restaurant" would confuse staff.

| Group | Cards | Who |
|---|---|---|
| You | language, units, notifications (§4, per member) | everyone |
| Restaurant | location, listing, region, low-stock thresholds | owner |
| Money | currency, tax, labor | owner |
| Connections | integrations (POS), email, bank, import | by permission |
| Team | team | owner |
| Plan | plan | everyone (read), owner (change) |

Constraints: every `#card-<name>` and `?card=` link (assistant `openScreen`, emails, Stripe Checkout's
`returnCard`) must land on its card, so a card name maps to its group. Many e2e specs open cards in
Settings: the restructure includes updating those locators (`e2e/flows/*`), not deleting specs.

## Order

1. Commit what is built (§1, §3a). Run the unit, integration and e2e tiers first.
2. ~~Settings restructure (§7)~~ — built (tabs + search).
3. Exports (§5) — independent; highest value for owners and gestorías.
4. `groceryList` → shared, then `getLowStock`, `draftVendorMessage` (after the card check),
   `getTriageQueue`, `getPosStatus`; then the Pantry "Low" chip and thresholds.
5. Push plumbing (§6), then the brief (§4).
6. The rest of the read tools, then the propose tools.

## Open decisions

- Push: is the Apple Developer account and the Firebase project ready for APNs / FCM keys?
- Brief: per member (recommended) or per restaurant; one per location or combined for multi-location?
- Exports' free window: current + previous quarter (recommended), or current + previous month?
- Settings: grouped pages as above, or tabs?
- Should a cook without `finance` access see the low-stock banner? That needs usage without revenue
  numbers (a server-computed "days left" list), which ends "frontend only".
