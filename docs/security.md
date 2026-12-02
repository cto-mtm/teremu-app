# Security Posture

Teremu handles restaurant financial data (invoices, costs, margins, revenue),
multi-user tenancy and — since the email import — read access to an owner's
Gmail. It is not subject to HIPAA or PCI-DSS (Stripe holds all card data),
but owners trust us with competitively sensitive business data and their
inbox. This document is the as-built security model, the source for
security questionnaires (Google's CASA assessment for `gmail.readonly`
among them), and the operator checklist for production.

## The architecture IS the security model

- **One API gateway:** every read and write of business data goes through
  the `api` Cloud Function (`firebase/functions/src/api.ts`). The client
  ships **Firebase Auth only** — no Firestore or Storage SDK
  (`app/src/lib/firebase.ts`).
- **One private machine API:** `partnerApi` (`firebase/functions/src/partners/`,
  `docs/partner-api.md`) serves the MTM partner hub only. invoker = the hub's runtime account only:
  Cloud Run IAM refuses every caller without `roles/run.invoker`, and the code
  then verifies the Google ID token (audience `PARTNER_API_AUDIENCE`) and checks
  its email against `PARTNER_API_CALLERS`. Either unset = `503`, never open.
  The check is skipped in the emulator only. It answers ids, business names
  and billing — never invoices, costs or the owner's email (a sha256 of it).
- **Deny-all rules:** `firestore.rules` and `storage.rules` deny every
  client read and write (`allow read, write: if false`). The Admin SDK in
  the functions is the only reader; `test/rules.test.ts` pins it.
- **Authentication:** Firebase Auth ID tokens, verified on every request.
  Sign-in is Google (popup) or email + password; there is no self-service
  sign-up with a password — those accounts are created by an admin.
- **Authorization:** membership is resolved from Firestore
  (`restaurants/{rid}/members/{uid}`), not custom claims. Each request
  targets exactly one restaurant (`X-Restaurant-Id`) and every route checks
  the caller's `perms` on that restaurant's member doc
  (`permsSchema` in `shared/src/vocab.ts`). The `owner` role has all
  permissions; staff roles are configurable. The integration suite asserts
  401 / 403 per route.
- **Tenant isolation:** every query is scoped by restaurant id; a user in
  several restaurants (multi-location) is checked against each one
  separately.
- **CORS:** an allow-list of the app's own origins and the native shells
  (`helpers/cors.ts`); `test/cors.test.ts` keeps the emulator's
  allow-any-origin debug layer from masking it.
- **Transmission:** TLS everywhere, HSTS on Hosting and the API. Never put
  financial data, tokens or personal data in URLs or query strings.
- **Log hygiene:** log restaurant, invoice and connection ids — never
  supplier names, amounts, email content, OAuth codes or tokens.

## Headers

Both layers send headers an external scan checks first;
`test/security-headers.test.ts` pins them.

- **Hosting** (the SPA, `firebase/firebase.json`, every path): a
  Content-Security-Policy, `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: strict-origin-when-cross-origin`, HSTS,
  `Permissions-Policy` (camera for the scanner only) and
  `Cross-Origin-Opener-Policy: same-origin-allow-popups` (the Google
  sign-in popup needs it). The CSP:
  - scripts from `'self'` and `https://apis.google.com` (the Firebase Auth
    popup's loader) — **no inline script, no eval**. The first-paint
    language script lives in `app/public/first-paint.js` for this reason;
    don't put a `<script>` body back into `index.html`.
  - styles from `'self'` and Google Fonts; inline `style` *attributes* are
    allowed (`style-src-attr`), `<style>` elements are not.
  - `connect-src`: the API (`us-east1-teremu-app.cloudfunctions.net`) and
    the Firebase Auth endpoints. A new API host (`VITE_API_URL`) or a new
    third-party SDK needs its host here, or the browser blocks it.
  - `img-src`: `'self'`, `data:`, `blob:` (invoice images fetched through
    the API) and `https://*.googleusercontent.com` — the Google Places
    `photoUri` and review-author avatars on the listing card and in
    restaurant setup load straight from Google (no proxy, see
    `docs/restaurant-listing.md`). Any other remote image host needs adding
    here, or it renders as an empty slot in production only (Vite sends no
    CSP).
  - `frame-src`: the Firebase auth domain only; `frame-ancestors 'none'`,
    `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`.
  - The native shells load the bundle locally; Hosting headers don't
    apply there.
- **API and OAuth callbacks** (`helpers/securityHeaders.ts`): they answer
  JSON, an image or a redirect, never a page — `default-src 'none';
  frame-ancestors 'none'`, nosniff, `Referrer-Policy: no-referrer`, HSTS
  and `Cache-Control: no-store` unless a route sets its own (the invoice
  image is `private`).

## Invoice images and documents

Photos and PDFs are uploaded **to the API** (`POST /invoices`, raw image
bodies), which writes them to Storage under the restaurant's path with the
Admin SDK. Nothing in Storage is client-readable; the app fetches an image
through the API with its ID token and shows it as a `blob:` URL. PDFs are
rasterized on the device (`app/src/lib/pdf.ts`) or, for email, in the
function. The Triage card's thumbnail is the same: `GET
/invoices/:id/thumb` needs the same Triage permission as
`GET /invoices/:id/image`, is scoped to the caller's active restaurant,
answers `Cache-Control: private, max-age=3600`, and is shown as a `blob:`
URL (covered by `img-src blob:`).

The batch import (`/imports`, docs/client-feedback-2026-11-plan.md #14)
uploads through the same `POST /invoices`; its `X-Import-Id` must name a
batch of the caller's active restaurant (404 otherwise). `X-File-Hash`
(the picked file's SHA-256, `dedupe.ts`) is client-asserted: it is only
ever matched against the same restaurant's own documents, so a false value
can only hide or flag that restaurant's own duplicates, never reach
another's. `X-File-Name` is display-only (control characters stripped,
200 chars).

## Third-party credentials (POS and Gmail)

- **Sealed at rest:** refresh tokens are encrypted with AES-256-GCM
  (`helpers/sealer.ts`) under a key ring held in Secret Manager —
  `POS_TOKEN_ENC_KEY` and `EMAIL_TOKEN_ENC_KEY`, one per integration.
  Each ciphertext names its key version, so a key rotates without a
  big-bang re-encrypt. A deployed function without the key refuses to
  connect rather than store plaintext. Access tokens are never stored.
- **OAuth state:** single-use, bound to the user and restaurant that
  started it, expired by a Firestore TTL policy. The callbacks
  (`posOauthCallback`, `emailOauthCallback`) hold no secrets: they only
  bounce the browser back to the app, and the signed-in user completes the
  code exchange through the API.
- **Revocation:** disconnect revokes the grant at the provider and deletes
  the token fields. A grant revoked on the provider's side flips the
  connection to `needs_reauth` and tells the owner once.

## Gmail data (the `gmail.readonly` scope)

Read docs/email-ingestion.md for the full design; the security-relevant
facts:

- **Scope:** `gmail.readonly` plus `openid email` — read only, never send,
  modify or delete mail.
- **What we read:** the last 31 days once, then only new mail. Messages in
  spam, trash, chats, sent, social and forums are skipped.
- **What we keep:** per message a dedup record (`emailIngests`) — ids,
  sender, subject, date, verdict. A message we reject keeps no preview; an
  accepted one keeps its preview and the vendor / amount hints only while
  it waits to be imported (`PREVIEW_FIELDS` in `email/sync.ts`). An
  imported invoice becomes the restaurant's own record, like a scan.
- **Where it goes:** every model call on email content — classification
  and extraction, page images included — runs on the `vertex` backend
  (Gemini on Google Cloud, docs/llm.md); nothing from Gmail reaches any
  other provider. No email data is used to train models, sold, or used for
  advertising (Google's Limited Use requirements; the privacy policy on
  teremu.com states them).
- **Who sees it:** members of the restaurant the inbox feeds, through the
  same permission checks as any invoice (triage / integrations areas).
- **Deletion:** disconnect keeps imported invoices (the restaurant's
  records) and the dedup ids (so a reconnect doesn't re-import);
  `DELETE /restaurants/:rid` detaches the inbox, revokes its grant and
  recursively deletes everything under the restaurant.

## Outbound requests

Every outbound call goes to a fixed host from config, except reading a
restaurant's website for the listing import, which goes through
`helpers/safeFetch.ts`: public addresses only (no loopback, private,
link-local or metadata ranges), the check made at connect time against
DNS rebinding, redirects re-checked per hop, size, time and content-type
limits.

## Abuse limits

- Per-plan document meter (`consumeScan`) and daily caps on AI calls
  (`helpers/dailyCap.ts`; batch imports spend the same meter: at most
  1000 files declared per batch and never more documents than declared
  (`reserveUpload`, one transaction with the meter); what the meter can't
  hold waits as "deferred" — stored, not read — in a per-restaurant queue
  capped at one month of the plan's scans, released at most up to 80 % of
  each month's meter (`imports.ts`)); the assistant meters its own (`aiUsage`).
- Mail: per-user and per-recipient daily caps (`consumeMailQuota`,
  `mail.ts`; the partner API's owner invite has no user and draws on the
  restaurant's and the recipient's); all mail goes through `sendMail()` to the shared mailer,
  authenticated with a Google ID token.
- `maxInstances` bounds the API function.

## Secrets (Secret Manager)

Set each with `firebase functions:secrets:set <NAME>`:

| Secret | Used by | Notes |
|--------|---------|-------|
| `NVIDIA_API_KEY` | The LLM provider's key (docs/llm.md) | absent → randomized offline mock (offline dev works) |
| `STRIPE_SECRET_KEY` | Checkout and the customer portal | absent → checkout 500s |
| `STRIPE_WEBHOOK_SECRET` | `stripeWebhook` signature check | absent → webhook 400s |
| `POS_TOKEN_ENC_KEY` | Sealing POS tokens | key ring `ver:base64key[,…]` |
| `SQUARE_APP_SECRET` | Square OAuth | docs/pos.md |
| `EMAIL_TOKEN_ENC_KEY` | Sealing Gmail refresh tokens | key ring `ver:base64key[,…]` |
| `GMAIL_CLIENT_SECRET` | Gmail OAuth | `GMAIL_CLIENT_ID` is public env config |
| `BANK_ACCOUNT_KEY` | HMAC key of bank account fingerprints (`bank/accounts.ts`, docs/bank-feeds.md) | any long random string; **must exist before the next deploy** (the `api` function binds it); never rotate casually: a new key stops recognising existing accounts. Back the value up in the team password manager; if it is lost, `scripts/bank-rekey.ts` makes the accounts relearn their fingerprints (`docs/deploy-runbook.md`). The emulator uses a fixed dev key |

Vertex calls authenticate as the function's service account — no key.

## Dependencies

`npm audit --omit=dev` must report 0 vulnerabilities before a deploy that
a security review will look at (it did on 2026-10-29). The root
`package.json` `overrides` lifts `@grpc/grpc-js` under the browser
Firebase SDK, which pins a vulnerable range but never ships grpc to the
browser (the app imports Auth only). Drop the override once
`@firebase/firestore` moves past it.

## Platform checklist (before production)

1. **Blaze plan** — required for Cloud Functions egress and scheduled jobs.
2. The Firebase project id in `firebase/.firebaserc` (the deploy script
   refuses while the placeholder remains).
3. Secrets provisioned in Secret Manager (table above).
4. `app/.env.production` carries the Firebase web config (`app/.env.example`).
5. Firestore indexes and TTL policies, Firestore rules and Storage rules
   deployed (`firestore.indexes.json`, `firestore.rules`, `storage.rules`).
6. Firebase Auth: a password policy (minimum length, mixed character
   classes) on the Email/Password provider, and email enumeration
   protection on.
7. After a Hosting deploy, sign in with Google once and check the console
   for CSP violations.

## Bank statements (docs/bank-feeds.md)

A statement shows a business's whole money flow, so Phase 1 keeps the
minimum:

- **Structured files never leave the device.** Norma 43, CSV, Excel and
  OFX are parsed in the browser (`shared/src/bank/`); only normalized rows
  are sent, re-validated strictly (`models.ts` `createBankStatementSchema`),
  re-masked and re-checked (the balance check is recomputed server-side,
  never taken from the client). Same trust model as the batch import's
  client-asserted file hash: the restaurant's own assertion about its own
  account.
- **A new CSV / Excel layout: only its top rows reach a model, once.**
  `POST /bank/mappings` receives at most 20 rows × 30 cells (the preamble,
  the header and ~10 movements), masked on the device and again on the
  server (`mappingSample`: IBANs and card numbers to their last 4), and
  sends them through `llm.ts` on the `vertex` backend (label
  `bank-mapping`). The model answers column indexes only; code reads every
  row. The confirmed mapping (indexes, no data) is saved on the account, so
  that layout never goes to a model again.
- **No account numbers.** A file's full number is sent once and turned
  into `HMAC-SHA256(BANK_ACCOUNT_KEY, IBAN)` (a plain hash of a Spanish
  account number is brute-forceable from bank and branch); the number is
  never stored, logged or returned, and the fingerprint is never returned
  either. IBANs and card numbers inside descriptions are masked to their
  last 4 at parse (`bank/mask.ts`), on the device and again on the server.
- **No employee names.** Payroll movements (Norma 43 concept 15 or a
  payroll keyword) keep only the institution or the keyword (`NOMINA`,
  `TGSS`), never the counterparty.
- **PDF and photographed statements** are read on the `vertex` backend only
  (labels `bank-statement` / `bank-statement-text`, never logged verbatim).
  A PDF is kept in Storage at `bankStatements/{rid}/{id}.pdf` only until
  confirmed; a photo or scan the scanner's classifier routed here keeps its
  page images (`receipts/{rid}/{invoiceId}…`) and its Triage pointer only
  until confirmed too. Unconfirmed read statements (rows, file, pages) are
  deleted by the hourly `bankSweep` after 7 days (`deleteAfter`); an
  unsaved routed statement hands its document back to Triage instead.
  A read's pending rows wait in Storage (`{id}.rows.json`), never in
  Firestore, and go with the statement. Text pages are masked before the
  model sees them. Without Vertex a deployment refuses statement reads:
  the offline mock never writes rows in production.
- **Reconciliation** stores only links (document kind, id, amount) and a
  person's decisions on the transaction; no document data is copied into
  the bank layer. Quick expenses go through the normal `POST /expenses`.
- **Retention.** Transactions and statement records carry `expireAt`, a
  Firestore TTL 24 months after the booking / upload date.
- **One account, one location.** `bankAccountClaims/{fingerprint}` refuses
  the same account in a second location; deleting a location releases its
  claims and its statement files.
- **Access.** Every bank route needs `finance: read` to view and
  `finance: edit` to upload, confirm, delete, resolve or change (including
  `PUT /invoices/:id/payment`). Bank data is not in the assistant's tools.
- **GDPR / DPIA note.** Teremu processes data the restaurant already holds
  and chooses to upload (no aggregator). Descriptions name third parties
  (suppliers, sometimes people): minimised as above, deletable with the
  statement, expired at 24 months.

## Freemium & entitlements

The billing gate (`free` / `pro` / `max`) is enforced server-side on every
paywalled route. A lapsed subscription restricts writes but never deletes
data — the restaurant can always read and export its own information.

## What we do NOT store

- Card numbers (Stripe handles all payment data). The `payments` collection
  (docs/partner-api.md) keeps amounts, dates and Stripe ids only
- Passwords (Firebase Auth handles credentials)
- Plaintext third-party tokens, or access tokens at all
- Email we rejected beyond its dedup record, or any mail outside the
  31-day window and the new mail since
- Customer PII beyond what the restaurant already has in its own invoices
- Bank statement files of the structured formats (parsed on the device), a
  PDF or photographed statement after it is confirmed (at most 7 days
  unconfirmed), any full bank account or card number, or employee names on
  payroll transfers (see Bank statements above)
- Per-employee payroll data. A payslip or payroll summary
  (docs/client-feedback-2026-11-plan.md #16) keeps its FIGURES only —
  period, employee count, gross, net paid, employer cost. The extraction
  prompt forbids copying names, ids, NIF / NIE / SSN, social-security
  numbers or bank accounts, and `ocr.ts payslipResult` drops every field
  that could carry them whatever the model replied (vendor, buyer, tax
  ids, lines, title). The approve body is `.strict()`
  (`payslipFiguresSchema`), so a client cannot add any. Whenever a
  document becomes a payslip — read as one, or re-typed by the reviewer
  at approval — `forgetPayslipText` (pipeline.ts) deletes the stored text
  it was read from (`text.txt` of an emailed text-layer PDF or body; the
  doc keeps `email.textPath` only if that delete failed, so it can be
  retried), blanks the email's subject, drops a batch file's name, and
  scrubs the message's `emailIngests` record (subject, preview, the
  classifier's vendor / amount hints, attachment file names). A batch
  import's `duplicateFiles` keeps no name for a repeat of a payslip.
  Not linked to any document, a batch's `failedFiles` (files the client
  could not send, so never read) keep the names the client reported.
  Document replies (labels `ocr` / `ocr-text`) are never logged verbatim
  on a parse failure (`parseModelJson` logs length + hash). The email
  classifier does not import payroll mail at all. The page image stays,
  under the same per-restaurant Storage rules as every document
  (deny-all to clients; served only through the API to `triage` members).
