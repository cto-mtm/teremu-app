# Deploy Runbook (for AI agents)

This is a step-by-step deploy procedure. Execute each step in order. Stop on
any failure and report the error — do NOT continue to the next step.

## Prerequisites

- The Firebase emulators must NOT be running (the scripts boot their own).
- You must be in the repo root: `C:\Users\Kitsune\Documents\Github\MTM\teremu-app`
- **One-time, per project, by a person logged in to it** (not an agent step):
  the secrets the functions bind must exist in Secret Manager. Bank
  statements (`docs/bank-feeds.md`) need `BANK_ACCOUNT_KEY`: run
  `node scripts/bank-secrets.mjs --dry-run`, then `node scripts/bank-secrets.mjs`
  (it generates the key if missing and never regenerates it). POS and email
  have their own (`scripts/pos-secrets.mjs`, `scripts/email-secrets.mjs`).
  `deploy.mjs` checks `BANK_ACCOUNT_KEY` first (a functions or full deploy)
  and stops with this command if it is missing.
  - **Back it up** once it exists: copy the value into the team password
    manager (`npx firebase functions:secrets:access BANK_ACCOUNT_KEY --project teremu-app`).
    On its own it reveals nothing; it only matters next to the stored
    account fingerprints.
  - **If it is ever lost or replaced** (destroyed version, new project):
    no money data is lost, but every stored account fingerprint stops
    matching (uploads stop finding their account; picking it is refused
    as `account_mismatch`). Restore the backed-up value as a new secret
    version if you have it. Otherwise create the new key, deploy, then run
    `npx tsx scripts/bank-rekey.ts --project teremu-app` (dry run: counts)
    and the same with `--apply`. It clears the fingerprints and the
    one-account-one-location claims, and nothing else; each account
    relearns its fingerprint the first time its owner picks it in a
    statement preview.

## Step 1: Integration tests

```
npm run test:integration:exec
```

**What it does:** Kills any stale emulator ports, builds shared + functions,
boots emulators one-shot, runs the API route tests against the emulated
function over HTTP, tears down.

**Success indicator:** Look for `X passing` / `X tests passed` and exit code 0.
**Ignore:** All lines containing `functions: Beginning execution`,
`functions: Finished`, `Loaded environment variables`, build output
(`esbuild:`, `⚡ Done`), and emulator boot logs (`Emulator Hub`, `WebSocket`,
`All emulators ready`).

**If it fails:** Report the failing test name(s) and assertion error. Do not
proceed.

## Step 2: Deploy

```
node scripts/deploy.mjs --skip-tests
```

**What it does:** Runs the deploy pipeline which:
1. Validates `.firebaserc` (refuses if placeholder)
2. Checks prod env vars (warns if `VITE_API_URL` / similar missing)
3. Skips tests (already passed above)
4. Builds shared + functions + Vue app
5. Copies `app/dist` → `firebase/app`
6. Deploys hosting + functions + firestore rules + storage rules
7. Appends to `deploys/LEDGER.md`

**Success indicator:** `✔ Done in X.X min` at the end.
**Ignore:** All esbuild output, Vite build output (`vite v...`, `dist/assets/...`,
`✓ X modules transformed`), firebase deploy progress bars, and resource URLs.

**If it fails:** Report the stage that failed (the `▶` banner) and the error.

## After deploy

The deploy script auto-appends an entry to `deploys/LEDGER.md` (gitignored,
local-only) with the timestamp, git SHA, branch, test status, and duration.
No action needed — it's there for "what shipped last?" questions.

> Since 2026-12-01 the function names the hub's runtime account as its only invoker in code, so every deploy writes the `roles/run.invoker` binding itself. With `invoker: 'private'` a `firebase deploy` reset the binding and the hub got 403 until it was granted again; the grant command below is now only for recovery.

### Partner API (once, after the first deploy that has `partnerApi`)

`docs/partner-api.md`. A normal deploy ships the function (it is one of the
codebase's functions; nothing lists them). It answers nobody until three things
are done, once:

1. `PARTNER_API_AUDIENCE` and `PARTNER_API_CALLERS` are in
   `firebase/functions/.env.teremu-app` (gitignored; they are, on the machine
   that deploys) — else every call is `503 not_configured`.
2. The hub's runtime account gets the invoker role:
   `gcloud run services add-iam-policy-binding partnerapi --project teremu-app --region us-east1 --member serviceAccount:856021254395-compute@developer.gserviceaccount.com --role roles/run.invoker`
3. The Stripe webhook endpoint is also subscribed to `invoice.paid`,
   `charge.refunded` and `charge.dispute.closed` — else no payment is recorded.

Also deploy the Firestore indexes (a full deploy does): the payments feed needs
`payments (attributed, updatedAt)`.

### Re-read pending documents (once, after the purchase-tax deploy)

The deploy that ships the purchase-tax pipeline (totals block, per-line
tax rates, vendor tax id; docs/client-feedback-2026-11-plan.md #7) leaves
the documents already waiting in Triage as the previous pipeline read
them: no block, so approving them would add nothing to the Pulse tax card.
Run this **after** Step 2 has finished (the re-read uses the code on this
machine, and the documents should only change shape once the deployed app
can show them), once. It is not part of `deploy.mjs` because it spends one
model call per document and writes to the client's data: a person runs it
on purpose.

```
gcloud auth application-default login            # once: Firestore, Storage and Vertex AI on the project
npm run reread:pending -- --project teremu-app   # dry run: per restaurant, count, scan/document dates, model calls, estimated cost
npm run reread:pending -- --project teremu-app --restaurant <rid> --limit 3 --apply   # try a few first, check them in Triage
npm run reread:pending -- --project teremu-app --apply
```

**What it selects:** `needs_review` documents with no totals block that
the previous pipeline read (no `vendorTaxId` field: the current pipeline
always writes it). Never approved, discarded, deferred, processing or
failed ones (a document routed to the bank-statement reader is `failed`),
and never one a person already acted on before approving (reconciled or
marked handled, or marked paid). Triage sends a reviewer's line and header
edits only with the approval, so a pending document carries no unsaved
edits; a person reviewing one in an open page while it is re-read keeps
their edits in the page and approves them as usual.

**What it does:** each document goes through the pipeline's own
`readAgain`, the code `POST /invoices/:id/reprocess` runs, in re-read
mode: no scan is charged, the new read is written in one transaction only
while the document is still pending and unedited, and a read that is not
reviewable (unreadable, not a document, a model error) keeps the old draft
exactly as it was. A re-read that now sees a **bank statement** also keeps
the old draft, as an invoice: an old document is never routed to the
statement reader automatically (that would refund a scan and take it out
of Triage); the person decides in Triage. Two calls in flight, 1.5 s
apart by default (`--concurrency`, max 4; `--delay-ms`).

**Re-running is safe:** a re-read document carries `vendorTaxId` (and
usually a block), so it is skipped; the kept and failed ones are tried
again, one model call each. Exit code 2 when any document failed.

**Cost:** one model call per document, about $0.0024 each on Gemini 3.5
Flash-Lite (docs/llm.md); the dry run prints the estimate. Against the
emulators (`--project demo-app`, emulators running) it uses the offline
OCR mock and never a real model.

### Web build vs native build (base path)

The web build is root-absolute (`base: '/'` in `app/vite.config.ts`); only
the Capacitor build is relative (`base: './'`), set by `CAPACITOR_BUILD=1`
in the `cap:sync` / `cap:ios` / `cap:android` scripts. Never deploy a
`dist/` that a `cap:*` script built — `deploy.mjs` rebuilds the web one.

Why: with `./`, a hard load of a nested route (`/triage/abc`) requested
`/triage/assets/index-*.js`; Hosting's SPA rewrite answered `index.html`
(200 text/html), the module was refused and the page stayed white. That
was the root cause of the "white screen after idle, phones only" reports
(Oct 31 – Nov 5): a resumed PWA reloads its current, usually nested, URL.
bc9f18b (no-cache `index.html`, 404 for missing `/assets/**`) was needed
but not sufficient. The rewrite now excludes every assets folder
(`!**/assets/**`), so a nested asset miss is a 404, never HTML; both rules
are pinned in `firebase/functions/test/security-headers.test.ts`.

Check after a Hosting deploy:

```
curl -s https://app.teremu.com/triage/abc | grep -o '<script[^>]*src="[^"]*"'   # every src starts with "/", none with "./"
curl -sI https://app.teremu.com/triage/assets/x.js | head -1                      # 404, not 200
curl -sI "https://app.teremu.com$(curl -s https://app.teremu.com/triage/abc | grep -o '/assets/index-[^"]*\.js' | head -1)" | grep -i '^content-type'   # javascript
curl -sI https://app.teremu.com/sw.js | grep -i '^content-type'                  # javascript
```

## Quick reference (copy-paste)

### Full deploy (recommended)
```
npm run test:integration:exec
node scripts/deploy.mjs --skip-tests
```

### Emergency deploy (skips all tests)
```
node scripts/deploy.mjs --skip-tests
```

### Hosting only
```
node scripts/deploy.mjs --only hosting --skip-tests
```

### Functions only
```
node scripts/deploy.mjs --only functions --skip-tests
```

### Once, after the purchase-tax deploy (see "Re-read pending documents")
```
npm run reread:pending -- --project teremu-app
npm run reread:pending -- --project teremu-app --apply
```

## Output filtering guidance

When showing results to the user, strip:
- Build tool output (esbuild, vite, tsc)
- Emulator boot/shutdown logs
- Firebase deploy progress spinners and resource URLs
- `functions:` per-request logs (Beginning/Finished execution)
- Stack traces for passing tests

Keep:
- The final pass/fail summary line
- Any FAILED test name + its one-line error
- The deploy completion message
- Any ERROR or WARNING that isn't a known emulator noise line
