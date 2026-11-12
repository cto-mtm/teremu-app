# Teremu E2E Tests

End-to-end tests using Playwright. They run against the live Vite dev server +
Firebase emulators — no seed script needed. Teremu bootstraps a solo restaurant
for a caller with no membership on their first authenticated request
(`tenancy.ts`), so `auth.setup.ts` signing in through the UI *is* the seed, and
every spec builds its own state from there (ingredients, dishes, invoices,
sales) through the app.

## Running

```bash
# From the repo root — works with OR without the emulators running:
# if they're up it uses them; if not, it builds shared+functions and boots
# the emulator set one-shot (functions included) via emulators:exec.
npm run test:e2e            # headless
npm run test:e2e:headed     # see the browser
npm run test:e2e:ui         # interactive UI mode (great for debugging)

# Or, with emulators already running, from the e2e/ folder:
npx playwright test
npx playwright test --headed
npx playwright test --ui
npx playwright test --debug   # step through with inspector
```

First time only: `npm install` at the repo root (e2e is a workspace), then
`npx playwright install chromium` to fetch the browser.

For the dev loop, keep the emulators running yourself (`cd firebase &&
npm run emulators`) — the one-shot boot is slow. Playwright auto-starts the
Vite dev server if it isn't already up.

In one-shot mode the console shows results only; the **full raw output**
(including the functions emulator's per-request logs, which are filtered from
the console) streams to `e2e/last-run.log`. `--verbose` adds Playwright's
per-action `pw:api` stream to that file.

## Structure

```
e2e/
├── constants.ts             # test owner, STORAGE_STATE, emulator URLs, samples
├── run.mjs                  # repo-root runner: reuses or one-shot-boots the emulators
├── playwright.config.ts     # projects: setup → chromium + mobile
├── global-setup.ts          # emulator + api reachability check, then data wipe
├── global-teardown.ts       # flattens per-test videos into recordings/
├── fixtures.ts              # suppresses the first-run overlays (see below)
├── flows/                   # DRY reusable flow functions
│   ├── data.ts              # unique() — per-project name namespacing
│   ├── auth.flow.ts         # the Auth emulator's fake Google account picker
│   ├── pantry.flow.ts       # create ingredient, read stock, physical count
│   ├── menu.flow.ts         # create dish or prep (+ recipe lines, units), set a dish's section
│   ├── plan.flow.ts         # setPlanEverywhere() — specs set the plan they need
│   ├── pos.flow.ts          # a fresh location + mock POS connect / disconnect; setPosMockFailure()
│   └── invoice.flow.ts      # upload → wait for OCR → approve (golden path + per-scan-id helpers)
└── tests/
    ├── auth.setup.ts        # sign in → skip "find your restaurant" → first steps (hidden) → saves storageState
    ├── auth/login.spec.ts   # signed-OUT: login page + route guard
    ├── menu/                # dish costing, target-margin flagging, prep recipes, archive → restore,
    │                        #   a dish with no recipe → AI suggestion / tap-to-add on its own page,
    │                        #   the Menu by section (chips, "Sin receta"; sections via menu.flow setDishSection)
    ├── pantry/              # manual ingredient creation, physical count, archive → restore,
    │                        #   possible duplicates → merge
    ├── pulse/               # revenue entry → pantry depletion; bank statements (Norma 43 via the
    │                        #   scanner → preview → /bank, the monthly reminder in the app notice slot
    │                        #   (a fresh location: the discovery prompt after last month's expense), a CSV layout inferred
    │                        #   once then read from its saved mapping, quick expense + dismiss, the card)
    ├── scan/                # the golden path: scan → triage → approve; batch import (drop → pre-check → summary → Triage batch filter)
    ├── triage/              # dismiss → restore → approve as expense; albarán ↔ factura reconciliation;
    │                        #   payroll sheet → payslip figures → Staff expense → Labour % card;
    │                        #   link a line to an existing ingredient ("Nuevo" → picker → alias);
    │                        #   first-approval main-currency prompt (fresh location);
    │                        #   empty queue → connect an inbox → the email card in Settings
    ├── vendors/             # directory search, vendor page, ordering contact
    ├── settings/            # team invite + per-area permissions (second signed-in user),
    │                        #   location name / labor rate / units / health, new location + POS
    │                        #   + email import (fake inbox: connect → check now → Triage;
    │                        #   at Free's limit: waiting count → pricing → upgrade → imported)
    │                        #   the app-wide "POS products to confirm" notice (desktop + phone:
    │                        #   connect → notice → review → count follows → Más tarde → resolve)
    ├── pricing/             # plan page, free vs pro gates
    └── setup/               # "find your restaurant": a FRESH owner imports a listing (fake Places
                             #   backend + fixture websites) → review → save → recipe hand-off
```

## How it works

1. **`global-setup.ts`** checks the Auth/Firestore/Storage emulators *and* that
   the `api` function is actually being served (a functions emulator that failed
   to load the code still answers port 5001 — the first request cold-starts the
   worker, so the check retries for up to a minute before calling it down),
   then wipes Auth + Firestore.
2. **`auth.setup.ts`** signs in through the Auth emulator's Google picker →
   server bootstraps the restaurant → lands on "find your restaurant" (a new
   owner's first step, docs/restaurant-listing.md) and skips it, for good →
   checks the dashboard's first steps and hides them → saves the
   session to `STORAGE_STATE` (`playwright/.auth/owner.json`, gitignored).
3. **All other specs** reuse that session (storageState) — they start signed in
   as the owner of one empty restaurant.
4. Specs create their own data through the UI.

### Why sign-in goes through a popup

Teremu has no email/password path — `app/src/lib/firebase.ts` only exposes
`signInWithGoogle()` → `signInWithPopup`. Against the emulator that popup is
**firebase-tools' own** sign-in widget, so `flows/auth.flow.ts` drives it with
layered locators (stable ids first, role/text fallback) and fails with a message
naming that file if a firebase-tools upgrade moves the markup. Nothing in the app
changes when that happens.

### The two overlays fixtures.ts kills

- **MobileLauncher** — AppShell auto-opens the full-screen hub once per app
  session on phones. Its flag lives in `sessionStorage`, which `storageState`
  does **not** carry, so without suppression every mobile-project test would
  open on the launcher. `fixtures.ts` sets `teremu-launcher-seen` before mount.
- **First steps** — not an overlay: the card on Pulse (`FirstSteps.vue`) a
  new owner sees until menu, first scan and first approval are done. While it
  shows on an empty workspace, Pulse swaps its charts for one line.
  `auth.setup.ts` hides it ("Ocultar", flagged in `localStorage` under
  `teremu-first-steps-hidden:<uid>`), and `storageState` carries the flag, so
  every other spec sees the full dashboard. The launcher also skips a
  person's first session (`teremu-onboarded:<uid>`, set by AppShell).

Authenticated specs must therefore import `{ test, expect }` from
`../../fixtures`, not from `@playwright/test`.

## Invariants the specs must keep

- **Per-project names.** The `chromium` and `mobile` projects run the same specs
  against the **same restaurant**. Everything a spec names goes through
  `unique(testInfo, …)` — ingredients are keyed server-side by normalized name,
  so a collision is a flat 409, not just a strict-mode error. The same goes
  for any value a spec later finds by its text: two projects logging the same
  takings on the same day render two identical rows (see `revenue.spec.ts`).
- **One sample receipt per project.** `POST /invoices` refuses bytes the
  restaurant already holds (409 `duplicate_image`). `SAMPLE_RECEIPT` and
  `SCAN_SAMPLES` in `constants.ts` map a different `docs/samples/dummy/*.jpg` to
  each (spec × project); a new scanning spec needs new files, not shared ones.
  Address a scan by the id `uploadScan()` returns, never "the first card".
- **Set the plan you need.** The plan is shared restaurant state and spec order is
  not guaranteed — a spec that depends on Free or Pro calls
  `setPlanEverywhere()` first (`flows/plan.flow.ts`).
- **One run at a time.** `test:e2e` and `test:integration:exec` both free the
  emulator ports before booting their own, so two concurrent runs (another
  terminal, another agent session) kill each other's emulators. The e2e runner's
  `.run.lock` only guards against a second *e2e* run. Never reach into
  `docs/samples/real/` — that's the gitignored customer corpus.
- **Structural assertions on OCR.** What a scan comes back with depends on the
  emulator: with no LLM key the pipeline falls back to a *randomized* offline
  mock, with one it reads the photo for real. Specs assert that line items
  exist and that approval moved the numbers — never a specific vendor or item.
  The one-shot runner forces the mock via `TEREMU_TEST_MOCKS=1`; a run against
  your own already-running emulators uses whatever they were started with.
  The one deterministic exception is a **payslip**: a page whose top-left
  corner is a solid magenta tab (`docs/samples/dummy/payslip-summary-*.jpg`,
  rendered by `scripts/demo-receipts/payslip.ts`) makes the mock return a
  payslip with fixed figures (`MOCK_PAYSLIP` in `firebase/functions/src/ocr.ts`).
  It is a pixel mark because the app re-encodes every capture before upload,
  so neither a file name nor JPEG metadata survives.

## Real-data specs (opt-in, not in the gate)

`npm run test:e2e:real` runs `playwright.real.config.ts`: `tests-real/` drives
the UI over a real client month seeded into the emulator from recorded model
replies (`scripts/real-samples/seed-account.ts --emulator`). It needs the
gitignored corpus and skips without it; set `TEREMU_REAL_MODEL` when several
recorded models exist. The default config never picks these specs up. Their
traces, videos and `last-run.log` show client documents — all gitignored,
never attach them anywhere. See `docs/real-samples.md`.

## Deploy gate (instead of GitHub CI)

E2E (and integration) tests deliberately don't run on GitHub Actions. They run
locally as the pre-deploy gate: `npm run deploy` executes `npm run test:unit`,
`npm run test:integration:exec` and `npm run test:e2e` before building or shipping anything (the `testGate` array in
`scripts/deploy.mjs`; `--skip-tests` bypasses it for an emergency redeploy).

## Debugging

- `npx playwright test --debug` — step through with the Playwright inspector
- `npx playwright test --ui` — interactive UI with time-travel
- `npx playwright show-report` — the HTML report after a run
- Failed tests auto-capture a screenshot **and a trace** in `test-results/`
  (`trace: retain-on-failure`); open one with
  `node node_modules/@playwright/test/cli.js show-trace <trace.zip>`
- Every test records video; `recordings/` holds them flattened after each run
