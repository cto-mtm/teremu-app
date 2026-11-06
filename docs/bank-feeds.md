# Bank reconciliation (monthly statement upload first; Plaid / Tink feeds later)

Status: **Phase 1a built 2026-11-05 (uncommitted; see §Phase 1a — as built); 1b, 1c and later are design.** Markets: **Spain and the US** (both targets, 2026-10-24). Phase order (decisions 2026-11-05, below):

1. **Monthly bank statement upload** — every plan, every bank, no aggregator. The owner uploads last month's statement in the file their bank already gives them; Teremu stores normalized transactions and reconciles them against approved invoices and expenses. No commercial or compliance dependency: it can start as soon as an agent is free.
2. **Plaid Transactions, a paid feature (Pro / Max)**, once Phase 0 (Luis) confirms Plaid's Spanish coverage. It writes into the **same** normalized transaction store and runs the **same** matcher, so nothing built in Phase 1 is thrown away.
3. **Cross-location matching**: an account owned by one location is matched against the invoices of every location its owner runs.

Tink stays the second adapter behind the Phase 2 interface if Plaid's Spanish coverage falls short (§Later).

> **Decision 2026-11-05 (Luis), second of the day: statement upload first, no aggregator.** Plaid pay-as-you-go (Transactions ≈ $0.30 per Item per month plus $0.12 per refresh) is too costly for now. Phase 1 becomes: a monthly "upload last month's statement" banner (dismissible / snoozable, owner and finance only), an upload that accepts the formats owners actually have (Spain: Norma 43 / AEB 43, bank Excel and CSV exports, PDF statements; US: CSV, OFX / QFX, PDF), and a reconciliation view with three lists: **paid but no receipt**, **receipt but not paid**, **matched**. Plaid and Tink become Phase 2+ adapters feeding the same normalized store and matcher. This replaces the earlier same-day decision ("Plaid ships first", `docs/client-feedback-2026-11-plan.md` item 17, decision 7); the provider interface designed for it is kept, unchanged, in §Phase 2.

> **Decision 2026-11-05 (Luis), same day, refined: Plaid is worth it as a paid feature.** At $0.30 per Item per month (`business-model.md` §4 "Bank feeds (Plaid)") a sync-only connection is under 1 % of Pro, so Plaid returns as **Phase 2 for Pro and Max**, after Phase 0 confirms Spanish coverage, feeding the same store and matcher. Never on Free. `/transactions/refresh` ($0.12 a call) runs only on an owner's tap, capped per day, never on a schedule. **Phase 3 is cross-location matching**: each account (a Plaid link or an uploaded statement's account) is still owned and billed by exactly one location, but the matcher searches the invoices of every location the owner also runs (§Multi-location). Phase 1 is built single-location-safe so Phase 3 needs no migration.

Purpose (founder framing): **bookkeeping consolidation**. Money leaves the restaurant's bank account; Teremu knows whether a registered invoice or expense explains it. Whatever is unexplained gets flagged (*"pagado sin factura"*) and the owner resolves it in seconds; whatever was billed but never left the account gets flagged the other way (*"factura sin pagar"*). This is the inverse of scanning: scanning captures what the vendor handed you; the statement catches what nobody handed you (the SaaS charge, the direct-debited utility, the supplier you paid but whose factura never got photographed).

Read this before touching any bank code. Companion docs: `pos.md` (the Phase 2 provider-abstraction, connection-tenancy and review-queue patterns mirror it), `llm.md` (PDF statements are read through `llm.ts` like everything else), `business-model.md` (tier math), `email-ingestion.md` (the PDF text-layer / vision split this doc reuses), `multi-currency.md` (statement currency vs base), `security.md` (what we store), `client-feedback-2026-11-plan.md` items 14 (batch import: the upload flow pattern) and 16 (payslips: payroll debits).

## Principles

1. **One transaction store, many sources.** Statement files (Phase 1) and aggregator feeds (Phase 2+) normalize into the same `bankTransactions` docs with the same key rule, so a restaurant that uploaded statements and later connects Plaid never sees a duplicate. Parsers and adapters are the only code that knows a source format.
2. **Read-only, always.** Teremu reads statements; it never moves money. **No Payment Initiation (PIS), ever**, in any phase.
3. **Raw transactions are immutable facts; matching state is a rebuildable layer on top.** A transaction doc is created or merged only by its dedupe key. Match status, flags and counterparty rules are derived or human-authored metadata that never change the underlying fact, so the matcher can re-run forever without corrupting anything (the same commitment `pos.md` makes for orders).
4. **Money is integer minor units (cents) + currency code inside the bank layer**, converted to the app's float base amounts only where a value crosses into existing shapes (an expense filed from a flagged debit). Amounts are **signed**: negative = outflow. Phase 1 reconciles **outflows only**; inflows are stored and shown, not processed.
5. **Deterministic first, AI only to read PDFs.** Norma 43, CSV, Excel and OFX are parsed by code, with no model call. The matcher is pure and deterministic; the LLM residue tier from the earlier design waits for Phase 2 (§Later), because a monthly batch has no latency pressure and the rule table does the work.
6. **Minimum data.** Full account numbers are never stored, statement files are not kept once read, payroll transfers keep no employee names, and the owner can mark any transaction personal (§Privacy).
7. **Everything works offline.** Parsers need no network; PDF statements have a deterministic offline mock; Phase 2 adds a mock provider. No keys needed in the emulator.

## The monthly loop

1. **The banner.** From the 1st of each month (in the restaurant's timezone, `todayIn` in `shared/src/dates.ts`) until last month is covered for every active account, Pulse shows *"Sube el extracto de octubre"* / *"Upload October's statement"* with **Upload**, **Remind me in 3 days** and **Not this month**. Only members with `finance: edit` see it (owners always). Snooze and dismiss are per member and per month, stored server-side so they follow the person across devices (`restaurants/{rid}/memberNotices/{uid}`, `{ bankStatement: { period, snoozedUntil?, dismissed? } }`); `GET /me` returns `bankStatementDue: { period, accounts: [{ id, label }] } | null` after applying them. The banner appears **only once a bank account exists** (the first upload creates it); before that, discovery is the Pulse bank card's empty state and the Settings card, never a nag.
   - Why Pulse and not the shell: `AppShell.vue` has no notice slot, `PwaBanners.vue` is reserved for install and offline, and a global strip would compete with the launcher, the onboarding tour and the assistant. Pulse is the landing route for exactly the people the banner is for (`finance`), and the Triage email banner already sets the in-page pattern (`TriagePage.vue` `waiting-banner`).
2. **Upload — through the one scanner, like every other document (decision 2026-11-05).** There is no separate bank upload: the banner's **Upload** opens the normal scanner, and statements also arrive through batch import, the share target and email. The owner never picks a document type; Teremu routes it:
   - **Structured bank files** (Norma 43, CSV, Excel, OFX) are recognised on the device by content sniffing in the scanner's shared `ingest()` (record `11` header for Norma 43, `OFXHEADER`/`<OFX>`, a CSV/Excel header that matches a bank preset or has date + amount + balance columns). They go to the statement parser with no OCR call and no scan from the quota.
   - **PDFs and photos** go through the normal classifier, which gains a `bank_statement` doc type (vision prompt, text path and offline mock, plus pack hints such as *extracto*, *movimientos*, *saldo anterior* / *statement*, *beginning balance*). A statement is handed to the statement pipeline (§PDF statements), its scan is **refunded** and it counts against the PDF statement allowance instead (§Plan gating).
   - Every type lands where it belongs: invoices, delivery notes, credit memos and payslips in Triage; a statement opens its preview (account, period, row count, balance check) and, once confirmed, the reconciliation on `/bank`.

   `/bank` (§Reconciliation UI) shows reconciliation only, never an upload of its own. The owner confirms the account and, the first time for an unknown layout, the column mapping in the statement preview. Confirm writes the transactions and runs the matcher.
3. **Review**: the Pulse card shows the month's numbers; the page lists what needs a decision. Resolving a row is one tap (link, file a quick expense, dismiss, make a rule).
4. **Optional email** (Pro / Max, §Alerts): a reminder on the 3rd if nothing was uploaded, and a short digest after the upload.

A restaurant can upload any time and any period (a whole quarter at once, a week, a statement overlapping the last one); the banner just asks for the month that is missing.

## Formats and parsers

**Where parsing happens: on the device for structured files, on the server for PDFs.** Norma 43, CSV, Excel and OFX are parsed in the browser by pure TypeScript in `shared/src/bank/` and only normalized rows are sent (`POST /bank/statements`), so the file itself never leaves the device and there is nothing to retain. The column mapper needs the raw rows client-side anyway, and pure parsers in `shared/` run in the unit tier with no emulator. The server re-validates every row strictly (`models.ts`), recomputes the keys, and treats the rows as the restaurant's own assertion about its own account, the same trust model as the batch import's client-asserted `X-File-Hash` (`security.md`). PDFs need the model, so they are uploaded and read server-side (§PDF statements).

Every parser returns the same shape, `ParsedStatement = { format, account: { number? (full, transient), last4?, bankCode?, currency? }, periodFrom?, periodTo?, openingMinor?, closingMinor?, rows: ParsedRow[], integrity, warnings }`, with `ParsedRow = { bookedOn, valueOn?, amountMinor (signed), description, balanceAfterMinor?, scheme?, creditorId?, reference?, checkNumber?, sourceId? }`. Descriptions are cleaned **before** they leave the parser: any IBAN or card-number pattern is masked to its last 4 (`ES12 •••• 1234`), whitespace collapsed, capped at 200 characters.

- **Norma 43 / AEB 43 / CSB 43 (`.n43`, `.txt`, `.aeb`, `.q43`)** — `shared/src/bank/n43.ts`. Fixed-width 80-character records, Latin-1, one account block per `11`…`33`:
  - **`11` account header**: bank (4), branch (4), account (10), start and end date (YYMMDD), opening balance sign + amount (14, two implied decimals), currency as **ISO 4217 numeric** (`978` = EUR), information mode, short holder name.
  - **`22` movement**: origin branch, operation date, value date, **common concept** (2 digits: `03` direct debits, `04` transfers, `11` ATM, `12` cards, `15` payroll and social security, `17` interest and fees, `99` other, …), own concept (3), debit/credit key (`1` debit, `2` credit), amount (14), document number, reference 1 (12), reference 2 (16).
  - **`23` complementary concepts**: up to 5 per movement, 2 × 38 characters each. This is where the counterparty name, the SEPA remittance text, the **creditor identifier** of a direct debit and often the invoice number live; they are joined into `description` and mined for `creditorId` and `reference`.
  - **`24` currency equivalence** (original currency and amount of a foreign movement): kept as a hint, not used for matching in Phase 1.
  - **`33` account footer**: number and total of debits, number and total of credits, closing balance, currency. **This is the integrity check**: the parsed `22`s must reproduce both totals and opening + movements = closing, or the statement is refused with the gap shown (a truncated download is the usual cause).
  - **`88` end of file**: record count, checked.
  - Common concept maps to `scheme` (`03` → `direct_debit`, `04` → `transfer`, `11` → `atm`, `12` → `card`, `15` → `payroll`, `17` → `fee`); the account number (bank + branch + check digits + account → IBAN) is the one place a full number appears, and it is used once, transiently, for the account fingerprint (§Data model).
- **CSV** — `shared/src/bank/csv.ts`. Delimiter (`;` `,` tab) and encoding (UTF-8, Windows-1252) sniffed; header row found by scanning the first 20 lines for a date-like column next to an amount-like one (Spanish exports put the account name and period above the table). Dates `dd/mm/yyyy`, `dd-mm-yy`, `mm/dd/yyyy`, ISO; decimal comma or point, thousands separators, `1.234,56-` trailing minus, parentheses; amount as one signed column **or** separate debit / credit columns. Ambiguity (`03/04/2026`) is settled per file by the column's values (a day above 12 decides) and else by the preset or the restaurant's country.
- **Excel** — `shared/src/bank/xlsx.ts`. `.xlsx` is a ZIP of XML: read with the dependency-free reader the batch import already ships (`app/src/lib/zip.ts`, moved to `shared/src/zip.ts`; it needs only `Blob` and `DecompressionStream`, which Node 22 has too), first sheet, shared strings, Excel serial dates; then the same column logic as CSV. **Legacy `.xls`**: many Spanish banks' "Excel" downloads are really an HTML table or SpreadsheetML 2003 XML with an `.xls` name. Both are sniffed and parsed. A true BIFF8 binary is not: the owner is told, per bank, how to download Norma 43 or CSV instead. No spreadsheet library: the npm SheetJS build is stale with open advisories, and `security.md` holds `npm audit` at 0.
- **OFX / QFX** — `shared/src/bank/ofx.ts`. OFX 1.x (SGML, unclosed tags) and 2.x (XML): `BANKACCTFROM` / `CCACCTFROM` (account), `CURDEF`, `STMTTRN` rows (`DTPOSTED`, `TRNAMT`, `TRNTYPE`, `FITID`, `NAME`, `MEMO`, `CHECKNUM`), `LEDGERBAL` for the closing-balance check. QFX is OFX with an Intuit header. `FITID` is kept as `sourceId`, **not** used as the key (it doesn't exist in the other formats, §Dedupe).
- **Column mapping, per-bank presets and the one-time mapper.** CSV and Excel have no standard layout. `shared/src/bank/presets.ts` holds a preset per known export, keyed by a **header signature** (normalized header cells, hashed): Spain — CaixaBank, Santander, BBVA, Sabadell, Bankinter, Unicaja, ING, Kutxabank, Abanca, Cajamar, Ibercaja, Openbank; US — Chase, Bank of America, Wells Fargo, Citi, Capital One, US Bank, Amex. A preset match is still shown once ("Parece un extracto de CaixaBank, ¿correcto?") with the first 5 parsed rows. An unknown signature opens the **mapper**: the first rows as a table, one tap per role (date, description, amount, or debit + credit; optional value date and balance), live preview of the parsed values in the restaurant's money format. The confirmed mapping is saved on the account (`bankAccounts/{id}.mappings[signature]`) so the next month's file goes straight to the preview. Presets are written from **real exports from the pilot restaurants** (gitignored under `docs/samples/real/`, `docs/real-samples.md`); synthetic fixtures in `shared/src/bank/fixtures/` reproduce each layout for the tests.
- **Integrity, every format.** Norma 43 has its footer; Excel and CSV often carry a running balance (each row's balance = previous + amount); OFX has `LEDGERBAL`; PDFs print opening and closing balances. Whatever the file offers is checked and recorded on the statement (`integrity: 'balanced' | 'unchecked' | 'mismatch'`). A mismatch never blocks a structured file (the owner may have filtered it), but it is shown in the preview, and a PDF mismatch sends the statement to review (§PDF statements).

### PDF statements

Many owners only have the PDF their online banking produces. `POST /bank/statements/pdf` uploads it (≤ 10 MB, ≤ 40 pages); `firebase/functions/src/bank/pdf.ts` reads it with the email path's tools: `inspectPdf` / `rasterizePdf` from `email/pdf.ts` (page cap made a parameter; the email default stays 8), **text layer first** (bank PDFs are almost always digital), page images through vision only when a page has no text. Calls go through `chatCompletion` in `llm.ts` on the **`vertex` backend** (bank data stays on Google Cloud, like email data; `llm.md` §Two backends), labels `bank-statement-text` and `bank-statement` for `llm_usage`, `json_schema` structured output: a header `{ bankName, last4, currency, periodFrom, periodTo, opening, closing }` and rows `{ date, valueDate?, description, amount, balance? }`. Pages go in chunks of ≤ 5 so no reply nears its `max_tokens`; the prompt asks for the last 4 digits of the account only, and the server masks any IBAN-shaped string in the reply anyway. Opening + Σ rows must equal closing (and each printed running balance must chain); a gap sends the statement to `review` with the break highlighted, and nothing is written until the owner confirms. The file lives in Storage at `bankStatements/{rid}/{id}.pdf` only until confirmation, deleted then, and swept after 7 days if never confirmed. Offline: a deterministic mock seeded from the text (the email text mock's pattern); exact assertions on real PDFs go through record / replay (`docs/real-samples.md`).

**Cost and quota.** `business-model.md` §4 "Bank feeds (Plaid)" files a statement at ~$0.003–0.01, the price of a multi-page scan; that holds for a short statement. Statements are output-heavy (every row is written back): a busy month of ~150–400 rows over 5–15 pages is ~2K input tokens a page and ~30 output tokens a row, ~30K in + ~12K out ≈ **$0.04** at the `gemini-3.5-flash-lite` prices ($0.30 / $2.50 per 1M); scanned pages through vision roughly double it; the 40-page cap bounds the worst at ~$0.15. Either way it is cents per account per month; `llm_usage` will settle it. **Proposal: statements do not consume the scan quota; PDF statements have their own small monthly allowance** (`PLAN_LIMITS.bankPdfStatements`: Free 1, Pro 3, Max 10; structured formats are unmetered because they cost no AI). Reasoning from `business-model.md`: the scan meter is the value metric for *purchase documents* ("a restaurant scanning 60+ invoices a month is running its purchasing through Teremu"); a statement is a control document, one a month, and charging it would make the monthly ritual compete with the invoices it exists to chase. The real conversion pressure is downstream and already metered: every *paid but no receipt* row asks the owner to scan the missing factura, which spends scans. A separate allowance is the abuse valve the menu wizard and listing import already use (`helpers/dailyCap.ts` style, monthly), not a paywall.

## Data model

All under the restaurant; one top-level collection for account claims.

- **`restaurants/{rid}/bankAccounts/{accountId}`** (random id): `{ label (owner-editable, default "BBVA ••1234"), bankName?, bankCode?, last4, kind: 'checking' | 'card' | 'other', currency, country, fingerprint?, mappings: { [headerSignature]: ColumnMapping }, coveredFrom?, coveredThrough?, status: 'active' | 'archived', createdAt, createdBy }`. `coveredThrough` (the latest booked date any confirmed statement covers) drives the banner.
  - **Account identity, without the account number.** When a file carries the full number (Norma 43 always, OFX usually, some CSV headers), the client sends it once with the rows; the server computes `fingerprint = HMAC-SHA256(BANK_ACCOUNT_KEY, normalized IBAN or account number)` and discards the number: it is never stored, logged or returned. A plain hash would not do: a Spanish account number is guessable from bank and branch, so an unkeyed SHA-256 is brute-forceable. The fingerprint recognizes the same account on the next upload (any format that carries the number) and lets the server refuse an account already claimed by another location. When the file carries no number (most CSV and Excel), the owner picks the account in the preview or creates one by label and last 4. `BANK_ACCOUNT_KEY` is a new Secret Manager secret (`security.md` table); the emulator uses a fixed development key.
  - **`bankAccountClaims/{fingerprint}`** (top level): `{ rid, ownerUid }`. One account belongs to one location (§Multi-location). A collision answers "this account is already used by another location" (naming it only when the caller is a member there too).
- **`restaurants/{rid}/bankStatements/{statementId}`**: `{ accountId, format: 'n43' | 'csv' | 'xlsx' | 'xls_html' | 'ofx' | 'pdf', presetId?, fileName (display only, control characters stripped, 200 characters), fileHash (SHA-256 of the file, computed where it was parsed), periodFrom, periodTo, openingMinor?, closingMinor?, integrity, counts: { rows, added, merged, inflows, outflows }, status: 'reading' | 'review' | 'confirmed' | 'failed', pdf?: { storagePath, pages, deleteAfter }, uploadedBy, createdAt, confirmedAt? }`. An identical `fileHash` on the same account answers "already uploaded" before anything is parsed (the batch import's `dedupe.ts` rule, applied to statements).
- **`restaurants/{rid}/bankTransactions/{txKey}`**: `{ accountId, bookedOn (YYYY-MM-DD), valueOn?, amountMinor (signed), currency, description, counterparty?, scheme?: 'direct_debit' | 'transfer' | 'card' | 'atm' | 'fee' | 'payroll' | 'check' | 'bizum' | 'other', creditorId?, reference?, checkNumber?, balanceAfterMinor?, sourceIds: { fitid?, plaid?, tink? }, statementIds: string[], personal?: true, resolution: Resolution, expireAt }`.
  - `Resolution = { status: 'unmatched' | 'suggested' | 'matched' | 'flagged' | 'dismissed' | 'ruled', links?: [{ rid, kind: 'invoice' | 'expense', id, amountMinor }], by?: 'reference' | 'exact' | 'combo' | 'installment' | 'rule' | 'manual', confidence?: 'high' | 'medium' | 'low', candidates?: [...], dismissReason?: 'personal' | 'own_transfer' | 'tax' | 'loan' | 'other', ruleId?, resolvedAt?, resolvedBy? }`. `links` carry amounts so one debit can pay several invoices and several debits one invoice. **Every link carries the `rid` of the document it points at**, always the owning location in Phase 1; Phase 3's cross-location links are the same shape with another rid, so they need no migration (§Multi-location).
- **`restaurants/{rid}/bankCounterparties/{ruleId}`** (the learned rule table, §Alerts and rules).
- **Invoice side**: no derived payment state is stored on invoices (it is rebuilt from `links`). The only invoice field is human-authored: `payment?: { method: 'cash' | 'card_other' | 'other_account' | 'not_tracked', note? }` (`PUT /invoices/:id/payment`), which takes the invoice out of *receipt but not paid*.
- Vocabulary (`shared/src/vocab.ts`, per the schemas rule): `BANK_STATEMENT_FORMATS`, `BANK_SCHEMES`, `bankTxResolutionSchema`, `bankDismissReasonSchema`; Phase 2 adds `bankProviderSchema = z.enum(["plaid", "tink"])`.

### Dedupe: re-uploading an overlapping statement never duplicates

Statement formats share no transaction id (Norma 43 has none; OFX's `FITID` exists only in OFX), and the same movement is described differently by the bank's Excel and its Norma 43. So the key uses only what every format agrees on:

`txKey = sha256(accountId | bookedOn | amountMinor | n)`, where **n** is the occurrence index of that `(bookedOn, amountMinor)` pair among the statement's rows in file order (two identical 3,50 € card charges on one day are `n = 0` and `n = 1`).

- Overlap: September 15 – October 15, then October 1 – 31: the 1–15 rows produce the same keys and merge (their `statementIds` grow); nothing duplicates. Same with a CSV this month and a Norma 43 next month for the same days.
- A later statement with *more* identical pairs on a day (the first was downloaded mid-day) adds only the extra `n`. One with fewer deletes nothing.
- On merge the richer description wins (Norma 43 / OFX over CSV over PDF), and `valueOn`, `creditorId`, `reference`, `balanceAfterMinor` fill in when missing. Resolution is never touched by a merge.
- Phase 2 feeds use the same key for **booked** transactions (the provider id goes to `sourceIds`), so a statement and a feed covering the same days converge; pending feed rows live apart until booked.
- Known limit: a bank that books the same movement on a different date in two export formats (operation date in one, value date in the other) would split it. Presets always map the **operation (booking) date**; the test fixtures pin it per bank.

## The matching engine

**Where: `shared/src/bankMatch.ts`, pure; run by `firebase/functions/src/bank/reconcile.ts`.** Pure because the earlier design's invariants (never overwrite a human, ambiguity never auto-matches, rules before guesses) are only trustworthy with hermetic tests, and `shared/src` is the unit tier. Shared because it stands on the same name folding as delivery-note reconciliation (`shared/src/reconcile.ts`: `reconVendorKey`, `foldName`, `normalizeName`, `vendorKey` from `utils.ts`; reconcile's vendor key gets exported rather than copied) and on `shared/src/taxid.ts` for CIF / EIN normalization, and because the assistant may read it later. It **runs on the server** and its results are persisted, because the alerts and the email digest must not depend on someone opening the app: on statement confirm, on invoice approval, expense creation or deletion, on a resolution, and on demand from the page. The runner loads the open window (unresolved transactions of the last 120 days plus the candidates in reach), calls the pure function, and writes only the docs whose resolution changed. Every candidate carries its `rid` and the function takes a list of candidate sets, one per location; Phase 1 passes one (the owning location), Phase 3 passes the owner's other locations too, with no change to the function (§Multi-location). It **never touches `matched` by `manual`, `dismissed`, or rule-made resolutions** made by a person.

**Candidates** (all in base, printed gross totals, §Spain money notes):

- **Approved facturas** (`docType: 'invoice'`, food and diverted expense bills) and **credit memos** (as negative legs only), printed `total`, `invoiceDate`, `vendorName`, `vendorTaxId` (item 8);
- **Expenses** (`expenses` collection: `amount`, `date`, `tag`, `vendorName`; a diverted bill appears once, through its invoice, not twice);
- **Payslips** (item 16): the payslip document's `netPaid` against the payroll transfer, never its employer cost (§Spain);
- **Delivery notes** only when the reconciliation in `reconcile.ts` left them unmatched (a vendor paid per albarán on delivery), and then only as a `low` candidate, never auto.

**Tiers, strongest signal first.** Each produces a confidence:

1. **Reference** (`high`): the description or `reference` carries the candidate's document number, or a SEPA **creditor identifier** whose embedded NIF equals the vendor's tax id (a Spanish creditor id is `ES` + 2 check digits + 3-character business code + the NIF), and the amount agrees within 1 cent. Unique → **auto-match**. Needs the invoice number, which OCR does not extract today: adding an optional `documentNumber` to the extraction is a one-field change in the OCR chain (`ocr.ts`, `models.ts`, `schemas.ts`), proposed for 1b.
2. **Exact single candidate**: amount within 1 cent, date in window (facturas −5…+60 days from the invoice date, since restaurants pay on delivery, by direct debit before the scan, or at 30/60 days; expenses ±5 days; payslips the period's last 5 days to the 10th of the next month), and a name signal (normalized counterparty ≈ vendor name by `reconVendorKey`, or a `match_vendor` rule). Unique with a name signal → **auto-match** (`high`). Unique without one → `suggested` (`medium`, pre-selected, one tap). Two candidates at the same amount **never auto-match**: both are listed (`pos.md`'s ambiguity refusal).
3. **One payment, several invoices (combo)**: one outflow equals the sum of 2–4 open invoices from the *same vendor* in the window, optionally minus one credit memo. Bounded subset-sum, at most 12 candidates per vendor (≤ 1,800 subsets), else skip to flagged. A unique combination with a name signal → auto (`high`); otherwise `suggested`; several valid combinations → flagged with the options.
4. **Several payments, one invoice (installments, partial payments)**: 2–4 same-vendor outflows in the window summing to one invoice → `suggested`. A single outflow below an invoice's total with a reference or name signal → `suggested` as a **partial** payment; the invoice then shows "pagada en parte, quedan 230 €" and stays on *receipt but not paid* for the rest.
5. **Near misses** (`low`, listed, never pre-selected): the amount off by ≤ 0.5 % or ≤ 3 units (a transfer fee, an early-payment discount), same vendor.
6. **Counterparty rules** apply around the tiers: a `match_vendor` rule supplies the name signal for tiers 2–4; `auto_expense`, `explained` and `dismiss` rules resolve what has no document (§Alerts and rules). A rule never overrides a `high` document match.

Claiming is global and stable: candidates are walked in date order, a claimed invoice amount is not offered again, and the output is deterministic for the same input (the sort is total), so a re-run produces no churn.

## Reconciliation UI

**One Pulse card, one page.** The plan's guiding constraint is that the app stays simple; the reconciliation is still a list of rows that each need a decision, which no card can hold, so it gets **one page, `/bank`, with no nav tab**. It is reached from the Pulse card, the banner and Settings, exactly like `/import` (item 14). Triage is not reused: Triage reviews *documents*; mixing bank rows into it would confuse the one queue owners already understand.

- **Pulse: `BankCard.vue`**, `finance` read. *"Banco · octubre: 128 cargos · 117 cuadrados · 4 sin factura (412 €) · 3 facturas sin pagar (1.230 €)"*, each number linking to its list. It follows the **statement month**, not the range tabs (like pantry value, it is a point-in-time ledger and says which month). Empty state before the first upload: *"Sube tu extracto bancario y Teremu te dirá qué pagos no tienen factura"*, dismissible.
- **`/bank` (`BankPage.vue`)**: a month picker and the account chip at the top, then three segments:
  - **Pagado sin factura / Paid, no receipt**: unresolved booked outflows over the threshold and past the settle days (§Alerts). Per row: date, description, amount, the best candidate if any. Actions: **link** (candidate list pre-ranked, `suggested` pre-selected), **scan the receipt** (opens the scanner; the matcher re-runs on approval and the row clears itself), **quick expense** (form pre-filled with date, amount, counterparty as vendor, a suggested tag; lands through the existing `POST /expenses` path, so `spendByTag`, Pulse and vendor derivation need nothing new), **dismiss** with a reason (personal, own transfer, tax payment, loan, other), and **always do this** (creates a rule).
  - **Facturas sin pagar / Receipt, not paid**: approved invoices past their terms with no linked debit, while the statements cover that date (§Alerts). Actions: **it was paid** (link a transaction), **paid another way** (cash, another card or account: `PUT /invoices/:id/payment`), **dispute or wait** (snooze 30 days).
  - **Cuadrado / Matched**: pairs and groups with their confidence; `suggested` rows first with one-tap confirm, then auto matches (collapsed), each with **unlink**.
  - Inflows and sub-threshold outflows live behind an "everything" toggle; they never nag.
  - **No upload on the page.** Statements come in through the scanner like every other document (§The monthly loop, step 2); the page links to it ("Subir extracto" opens the scanner). The mapper and the statement preview open as a bottom sheet (`BottomSheet.vue`) wherever the statement was dropped, so the page stays one page.
- **Small hooks elsewhere (1b)**: Triage detail of an approved invoice shows a chip *"Pagada 12 oct · BBVA ••1234"* or *"Sin pago en el banco"*; Settings gets a **Bank** card (`SETTINGS_CARDS` + `'bank'`): accounts (label, last 4, archive, which location), the "not paid" terms in days, the flag threshold, and the email toggle.

## Alerts and rules

**Paid but no receipt.** An unresolved booked outflow older than `flagSettleDays` (default 5: give invoices time to be scanned) with |amount| ≥ `flagThresholdMinor` (default 20 € / $20) is `flagged`. Settings per restaurant on the Settings Bank card.

**Receipt but not paid.** An approved factura, expense bill or payslip with no linked outflow covering its amount `unpaidAfterDays` after its date (default **35**: Spain's legal maximum is 60 days and most restaurant suppliers bill at 30; US net 30) **and** the uploaded statements cover through that day for at least one account. Without coverage the invoice is "not verifiable yet", never flagged: a missing statement is not a missing payment. In 1c the terms learn per vendor: once a vendor has 3 matched payments, its window is the median days-to-pay plus 7, never below the restaurant default. A vendor marked "I pay them in cash" (a rule on the vendor) never appears here. Manual expenses never appear here (typing it means it was paid).

**Counterparty rules** (`restaurants/{rid}/bankCounterparties/{ruleId}`): keyed by a normalized descriptor stem, or the SEPA `creditorId` when present (stable where display strings drift). Fields: `{ stem, creditorId?, action: 'match_vendor' | 'auto_expense' | 'explained' | 'dismiss', vendorKey?, expenseTag?, dismissReason?, learnedFrom: 'resolution' | 'manual' | 'seed', updatedAt }`.
- `match_vendor`: this counterparty is vendor X (gives tiers 2–4 their name signal).
- `auto_expense`: file the outflow as an expense with tag T (rent, software, the gestoría); the expense carries `bankTxKey`, so a re-run or a deleted statement never files it twice, and a manual expense of the same amount in the window is linked instead.
- `explained`: already counted elsewhere, no expense, no flag (the social-security debit, explained by the Staff expenses).
- `dismiss`: not a business cost (own transfers, the card settlement, tax payments, loans, personal).
- **Teaching**: the second time the owner links the same counterparty to the same vendor, or files it under the same tag, the row offers *"Hacerlo siempre"*. Rules are listed and deletable on the Settings Bank card.
- **Seeds per country pack** (`countries/es/pack.ts`, `countries/us/pack.ts`, behaviour only in packs per `multi-currency.md`), so day one isn't noise: ES — comisión / cuota / mantenimiento → `auto_expense` bank fees; TGSS / Seguridad Social → `explained` by Staff; AEAT / Agencia Tributaria → `dismiss: tax`; reintegro cajero → `dismiss: other` (cash, shown once); liquidación / cargo tarjeta → `dismiss: own_transfer`; traspaso → `dismiss: own_transfer`. US — service charge / monthly fee → bank fees; IRS / EFTPS / state tax → `dismiss: tax`; ADP / Gusto / Paychex / payroll → `explained` by Staff; ATM withdrawal; credit card payment → `dismiss: own_transfer`.

**In-app**: the banner (upload due) and the Pulse card's counts are the alert surface; the shell's Pulse nav item gets no badge (the Triage badge stays the only one). **Email (Pro / Max, the "email alerts" line of `business-model.md` §3)**, through `sendMail()` in `mail.ts` only: `bankReminderEmail` on the 3rd if last month is still missing (one per restaurant and month, guarded on the restaurant doc in a transaction like `emailQuotaNudged`), and `bankDigestEmail` after a confirmed upload ("4 pagos sin factura · 412 €, 3 facturas sin pagar · 1.230 €" with a link to `/bank`), amounts in base, no descriptions in the mail. A daily `onSchedule` `bankMonthly` (us-east1 like every function) sends the reminders and sweeps unconfirmed PDFs.

## Spain money & scheme notes

- **IVA**: a debit is what left the account, IVA included, and invoice `total` is the printed gross total (item 7 keeps it canonical), so matching compares gross to gross with no tax math. Net food cost and the tax card are unaffected.
- **SEPA direct debits (adeudos)** are how utilities, rent, insurance and many food vendors collect. In Norma 43 they arrive with concept `03` and the creditor identifier in the `23` records: the best matching signal there is, and the reason tier 1 reads the NIF out of it.
- **Remesas**: a vendor paid by one transfer for several facturas is tier 3; a restaurant paying several vendors in one remesa shows as separate `22` movements in Norma 43, so it needs nothing special.
- **Payroll** (item 16): a payslip's expense is the **employer cost**, but the bank shows the **net pay** transfers (often one remesa *NÓMINAS*, concept `15`), the **TGSS** debit (employer and employee social security) and, quarterly, **AEAT** (IRPF withheld, modelo 111). So: the payroll transfer matches the payslip's `netPaid`; TGSS is `explained` by the Staff expenses, never a quick expense (that would count the employer's social security twice); AEAT is `dismiss: tax`. Individual payroll transfers name employees: rows with concept `15` or a payroll keyword keep **no counterparty name** (blanked at parse), consistent with "no per-employee data" (`security.md`).
- **Card settlements and POS payouts are inflows** and out of scope for Phase 1 (`pos.md` owns daily net revenue); stored untouched to keep that door open.
- **Bizum**: descriptor-recognizable (`BIZUM …`), small, often personal or the fish market. Above the threshold it is flagged with **quick expense** as the expected answer (there is almost never a factura).
- **Cash withdrawals**: never matched; flagged once above the threshold with dismiss as the expected answer.
- **Bank fees**: seeded `auto_expense` rules.

**US notes.** ACH debits carry the payee in the descriptor (`ACH DEBIT SYSCO 0123`); checks carry a check number (OFX `CHECKNUM`, a CSV column on most US exports), which tier 1 uses when the invoice number or a manual note names it; card charges carry the merchant. Sales tax is inside the printed total, as IVA is.

## Multi-currency

The three currencies of `multi-currency.md` apply, plus the **statement currency** (the account's: Norma 43 record `11`, OFX `CURDEF`, the preset, or asked once in the preview). Transactions keep it; nothing converts them at rest.

- **Account in base currency** (the normal case): compared with each candidate's base amount (`baseTotal`, expense `amount`). A foreign-currency invoice paid from a base account (a USD invoice in Venezuela paid in VES) depends on the day's rate, so it is matched within ±2 % and **never auto-matched**: `suggested` at most.
- **Account in another currency** (a USD account of a VE or ES restaurant): compared with candidates whose **document** currency equals the account's, on the printed `total`, with the normal tiers.
- **Quick expense from a foreign-account debit** needs a rate: the expense sheet shows the same rate step Triage does for a foreign document (`fx/convert.ts`, rate of the booking date, the owner's to correct), and the expense lands in base.
- The card, the lists and the digest show base amounts through `useMoney()` (display lens); the row detail also shows the printed bank amount in its currency.

## Multi-location

Today each location is its own restaurant: its own data, plan and Stripe subscription, and nothing is shared between locations (`docs/multi-location-plan.md`; being owner of A grants nothing at B). The bank design keeps that and adds one bridge, in Phase 3.

**Ownership (every phase): each account, a Plaid link or an uploaded statement's account, is owned and billed by exactly one location**, chosen when it is first uploaded or linked (default: the active location). Its transactions live under that location (`restaurants/{owningRid}/bankTransactions`), its Plaid Item counts against that location's plan, and the claim (`bankAccountClaims`) refuses the same account in a second location, because the same debit stored in two restaurants would be reconciled twice. Moving an account to another location is an owner action in Settings that moves the claim and the transactions and re-runs the matcher.

**Phase 1: single location.** Candidates come only from the owning location's invoices and expenses. A multi-location owner with one account paying for three locations sees the other locations' bills as *paid but no receipt* and dismisses them ("otro local", a `dismiss` reason), or waits for Phase 3. Nothing in Phase 1 assumes one rid where Phase 3 needs several: links carry `rid`, the matcher takes candidate sets per location, rules are per owning location.

**Phase 3: cross-location matching.** The matcher searches the invoices of **every location the account's owner also owns**, and a match is recorded on the location whose invoice it is.

- **Which locations**: the owning location plus each location where the account owner (`bankAccountClaims.ownerUid`, the person who uploaded or linked it, normally the owner) is a member with `finance: edit`, resolved from `users/{uid}/memberships` at each run and re-checked: a lost membership or permission drops that location from the next run and unlinks its auto matches (manual links stay until a person removes them). A location can opt out in its own Settings ("no buscar pagos de otros locales"). Never locations the owner cannot see.
- **Where things live**: the transaction stays on the owning location; its `resolution.links[]` gets `{ rid: otherRid, kind, id, amountMinor }`. The other location gets a **match record** `restaurants/{otherRid}/bankMatches/{owningRid}_{txKey}` = `{ owningRid, accountLabel, last4, bookedOn, amountMinor, currency, links: [{ kind, id, amountMinor }], by, confidence, createdAt, resolvedBy? }`: a copy of only what its members need, written in the same batch as the link and deleted with it (the matcher's diff write covers both docs). That location's *receipt but not paid* reads its own `bankMatches` plus its own account's links, so its invoice clears without it ever reading another restaurant's collection.
- **Unmatched debits stay on the owning location's queue**: *paid but no receipt* is always the owning location's list, because that is where the money left; the row's candidates may come from other locations, labelled with the location's name.
- **Permissions**: resolving a row that links to another location requires `finance: edit` there too (checked per link server-side); linking is offered only across locations where the acting user has it. Members with `finance: read` at the other location see the match record on their invoice; they get no route to the owning location's transactions.
- **Privacy**: a location's members see only the transactions matched to their own location's invoices, as match records (date, amount, account label and last 4, never the description of other movements), **never the whole account**. The owning location's page shows the whole account to its own finance members, with cross-location links named by location.
- **Plan and billing**: the account is billed to the owning location (its Plaid Item, its PDF allowance); cross-location matching needs every location involved on a plan that has reconciliation (all plans, as proposed).
- **Unlink / move / delete**: unlinking deletes the match record; moving or deleting the account, or a location being deleted, removes its links and records on every side (the restaurant deletion handler sweeps `bankMatches` that reference it).
- Splitting one debit across locations (a supplier paid once for two locations' invoices) is just a combo whose legs sit in two rids: the same subset-sum, each leg recorded where its invoice lives.

## Privacy, retention and security

A statement is one of the most sensitive things an owner can hand us: it shows the business's whole money flow and, on a small business's account, personal transfers. What is stored, and for how long:

- **Not stored**: the statement file for structured formats (parsed on the device); the PDF after confirmation (and at most 7 days unconfirmed); the full account number of the restaurant's account or of any counterparty (fingerprint + last 4 only; IBANs and card numbers in descriptions masked at parse); employee names on payroll transfers.
- **Stored**: normalized transactions (date, amount, masked description, counterparty, scheme hints), with a Firestore TTL **24 months after the booking date** (`expireAt`; the reconciliation never needs more than ~4 months, and 24 covers a year-over-year view and a tax year with margin). Statement records (period, counts, integrity) for the same 24 months.
- **Personal transactions**: any row can be marked **personal**: its description and counterparty are blanked at once (amount and date stay, since the dedupe key needs them), it leaves every list, and *"siempre personal"* makes it a `dismiss: personal` rule.
- **Deletion**: deleting a statement removes the transactions only it contributed and their resolutions (expenses filed from them stay: they are the owner's bookkeeping); archiving an account keeps its history until the TTL; `DELETE /restaurants/:rid` recursively deletes everything and releases the claims.
- **Access**: every bank route requires `finance: read` to view and `finance: edit` to upload or resolve, enforced server-side. No new permission area in Phase 1 (no external connection); Phase 2's live feeds add the `integrations` area on top.
- **Assistant**: bank data does not enter the assistant's tools in Phase 1; adding it is a deliberate later decision with its own permission gate.
- **Logs**: restaurant, statement and account ids only; never amounts, descriptions, last 4 or file names (the `security.md` log rule).
- **Model calls**: PDF statements on the `vertex` backend only; no bank data to a third-party model provider; no training.
- **GDPR**: Phase 1 makes Teremu the processor of data the restaurant already holds and chooses to upload; there is no aggregator relationship. A short DPIA note still belongs in `security.md` (third parties' names in descriptions, minimization above). `security.md` gains a "Bank statements" section, the `BANK_ACCOUNT_KEY` secret, and the list above under "What we do NOT store".

## Plan gating (decided 2026-11-05)

Phase 1's marginal cost is Firestore cents (~400 writes and a few thousand reads a month) plus, for PDFs, ~$0.04–0.15 per statement. The earlier design kept bank feeds off Free because of the aggregator's per-connection fee, a recurring hard-currency cost; that reason disappears with uploads. Proposal:

| | Free | Pro $39 | Max $59 |
|---|---|---|---|
| Accounts per location | 1 | 3 | 10 |
| Structured statements (N43, CSV, Excel, OFX) | ✓ | ✓ | ✓ |
| PDF statements per month | 1 | 3 | 10 |
| Reconciliation, the three lists, rules | ✓ (within the 90-day history window) | ✓ | ✓ |
| Email reminder and digest | — | ✓ | ✓ |
| Plaid-linked accounts per location (Phase 2) | 0 (statement upload only) | 2 | 5 |
| Plaid on-demand refresh (owner tap) | — | daily-capped | daily-capped |
| Cross-location matching (Phase 3) | ✓ | ✓ | ✓ |

Why reconciliation is on Free: it is the most concrete driver of the scan meter there is (each *paid but no receipt* row asks for a document), which is exactly the upgrade pressure Free is designed around, and it costs nothing to serve. Pro gets the email surfaces (as with every other alert) and more accounts. **Plaid is Pro / Max only** (decision 2026-11-05): $0.30 per Item per month is more than a whole free user's blended cost (`business-model.md` §4, §9). The **Plaid caps were decided 2026-11-05**: 2 linked accounts on Pro is at most $0.60 a month sync-only (1.5 % of $39), 5 on Max at most $1.50 (2.5 % of $59). Linked accounts count toward the plan's account total; statement upload stays available for every account the plan's Plaid cap leaves out. `/transactions/refresh` ($0.12 a call) runs only when the owner taps "Actualizar" on the account, capped per location per day (`helpers/dailyCap.ts`, 2 a day), **never on a schedule**; the regular `/transactions/sync` reads are covered by the Item fee. All caps live in `plan.ts` `PLAN_LIMITS` next to the others: `bankAccounts`, `bankPdfStatements`, `bankLinkedAccounts`, `bankRefreshPerDay`. The counter for PDFs lives on the restaurant doc like `scanPeriod` / `scanCount` (`bankPdfPeriod`, `bankPdfCount`) and is refunded when a PDF fails to read. A plan that drops below its linked count keeps the newest links up to the cap and pauses the rest (Item removed at Plaid, the account falls back to the upload banner), so the bill never outlives the plan.

## Dev & testing

Three tiers, per `docs/testing.md`:

- **Unit (`npm run test:unit`, `shared/src`)**: `bank/n43.test.ts` (record parsing, the `33` totals and `88` count checks, Latin-1, multi-account files, `23` concatenation, creditor id and reference mining, concept → scheme); `bank/csv.test.ts` and `bank/xlsx.test.ts` (delimiter and encoding sniffing, header detection under preamble rows, date ambiguity, decimal comma, trailing minus, debit / credit columns, running-balance integrity, every preset against its synthetic fixture, HTML-as-`.xls`); `bank/ofx.test.ts` (SGML and XML, `LEDGERBAL`); `bank/mask.test.ts` (IBAN, card numbers, payroll names); `bankMatch.test.ts` (key stability under overlap and cross-format, `n` handling, window edges, cent tolerance, ambiguity refusal, combo uniqueness and its cap, credit-memo leg, installments, partial payments, rules never beating `high`, never touching manual / dismissed / rule resolutions, payslip `netPaid`, foreign-currency `suggested` ceiling, determinism of a re-run).
- **Integration (`npm run test:integration:exec`, `firebase/functions/test/bank.test.ts`)**: upload → confirm → transactions; re-upload of an overlapping statement adds only the new days; identical file refused by `fileHash`; account claim across two locations; fingerprint never stored (scan the written docs); perms 401 / 403 per route; PDF on the offline mock (review on a balance gap, file deleted on confirm, sweep after 7 days, allowance spent and refunded); matcher re-run on invoice approval and on `POST /expenses`; quick expense through the existing path; `auto_expense` idempotence; statement delete keeps filed expenses; banner state in `GET /me` with snooze and dismiss; the reminder mail sent once per month. Real PDFs: 2–3 pilot statements in `docs/samples/real/` with record / replay cassettes (`docs/real-samples.md`).
- **E2E (`npm run test:e2e`, `e2e/tests/pulse/bank.spec.ts`)**: banner on the 1st (clock set) → drop a Norma 43 fixture into the normal scanner → preview → confirm → card counts → resolve one *paid but no receipt* row by quick expense and one by dismiss → banner gone. A CSV with an unknown layout drives the mapper once and is recognized the second time.
- **Seed**: `seed.ts` gains one account and two overlapping Norma 43 statements built from the seed's own invoices and expenses (a few matched, a direct debit with a creditor id, a combo, a Bizum, a TGSS debit, an unpaid factura), so the dev dataset shows all three lists. Demo profiles stay untouched (the Harbor Bistro pinned numbers must not move; bank data creates no expense unless a person resolves a row).
- **i18n**: a per-feature `bank` locale module, `es` written first (this is money language owners read closely), `en` mirrored in the same change; the banner, card, page, mapper, mails.

## Phased delivery

**Phase 1a: parsers, store, banner** (about a week). Done when a Norma 43, a CSV from an unknown bank (via the mapper), an Excel and an OFX upload in the emulator, overlap without duplicates, and the banner appears on the 1st and leaves after upload.
- `shared/src/vocab.ts` (formats, schemes, resolution and dismiss enums); `shared/src/bank/{types,n43,csv,xlsx,ofx,presets,mask}.ts` + fixtures + tests; `shared/src/zip.ts` (moved from `app/src/lib/zip.ts`, the app re-exports it); `shared/src/index.ts`.
- `firebase/functions/src/bank/{statements,store,accounts,pdf,mock}.ts` (rows → keys → upsert in batches, fingerprint HMAC, claims, PDF read and sweep); `models.ts` (strict upload, confirm, account and notice schemas); `api.ts` routes: `POST /bank/statements` (rows), `POST /bank/statements/pdf` (file), `GET /bank/statements`, `POST /bank/statements/:id/confirm`, `DELETE /bank/statements/:id`, `GET /bank/accounts`, `PUT /bank/accounts/:id`, `PUT /me/notices/bank-statement`; `GET /me` `bankStatementDue`; `plan.ts` (`bankAccounts`, `bankPdfStatements`); `email/pdf.ts` (page cap parameter); `index.ts` (`bankMonthly` sweep); `firestore.indexes.json` and the `expireAt` TTL policy; `test/bank.test.ts`.
- `app/src/pages/BankPage.vue` (upload, preview, mapper sheet; the lists arrive in 1b), `app/src/components/BankStatementBanner.vue` on `PulsePage.vue`, `app/src/stores/bank.ts`, `app/src/lib/{api,schemas}.ts`, `app/src/router/index.ts` (`/bank`), the Settings Bank card (`SettingsPage.vue`, `SETTINGS_CARDS`), `app/src/i18n/locales/pages/bank.ts` (es + en).
- `docs/security.md` (Bank statements section, secret, what we do not store), `docs/business-model.md` §3 row.

**Phase 1a — as built (2026-11-05).** Decisions made while building, for review:
- **PDFs are routed on the device, not by the OCR classifier.** The scanner rasterizes PDFs before upload, so the server-side classifier never sees the file a statement reader needs. Instead `ScanPage.vue sendPdf` reads the first page's text layer (`lib/pdf.ts pdfFirstPageText`) and, when two statement hints match (`looksLikeBankStatementText`) and the person has `finance: edit`, uploads the original PDF to `POST /bank/statements/pdf` — no scan is ever spent, so there is nothing to refund. **Deferred to 1b:** a `bank_statement` doc type in the OCR chain for photos and scanned (text-less) statement PDFs, which today still go through the invoice path.
- **Structured statements are written on POST.** The preview and the mapper run on the device before the upload, so `POST /bank/statements` writes and confirms in one call; `POST /bank/statements/:id/confirm` is the PDF's step out of `review`. A PDF is read synchronously inside the request (chunks in parallel), and its rows wait on the statement doc (`pending`) until confirmed. `GET /bank/statements/:id` (not in the route list above) returns them for the review sheet.
- **A Norma 43 whose 33 / 88 records disagree is refused in the preview** (the save button is disabled); CSV, Excel, OFX and PDF mismatches are shown, never blocking — the server stores what the client asserts.
- **Coverage slack.** Last month counts as covered when an account's `coveredThrough` reaches within 4 days of the month's end (`shared/src/bank/period.ts`): CSV and Excel state no period, only movements, and month ends are often weekends.
- **`descriptionFrom`** is stored on each transaction (the format that wrote the description) so "the richer description wins" can be applied on a merge.
- **Duplicate files are refused per location** (not per account): the same bytes can't belong to two accounts. A multi-account Norma 43 is staged as one preview per account, each with the hash of (file hash, block index).
- **OFX integrity is always `unchecked`**: the file prints a closing balance (`LEDGERBAL`) but no opening, so it can't be checked against itself; the opening is derived and stored.
- **`account_claimed` never names the other location** (the "naming it only when the caller is a member there too" refinement is left for Phase 3).
- **The scanner's PDF tool is now "Archivo / File"** and its picker also accepts `.n43 .aeb .q43 .txt .csv .tsv .xls .xlsx .ofx .qfx`. Batch import (`/import`) and email ingestion do not route statements yet (1b).
- **Not verified** ("Verify before building"): the Norma 43 positions follow the published layout and pass the synthetic fixtures only; the 9 CSV / Excel presets (CaixaBank, Santander, BBVA, Sabadell; Chase checking and card, Bank of America, Wells Fargo, Amex) are documented headers, not real exports, and Bankinter, Unicaja, ING, Kutxabank, Abanca, Cajamar, Ibercaja, Openbank, Citi, Capital One and US Bank have no preset (the mapper covers them). Real files go in `docs/samples/real/` before the presets are trusted.
- **Before the next deploy:** create the `BANK_ACCOUNT_KEY` secret (the `api` function binds it; `docs/security.md`), and deploy `firestore.indexes.json` (TTL on `expireAt`, the collection-group index the sweep needs).

**Phase 1b: matcher and reconciliation UI** (about a week). Done when the seeded dataset shows correct matched / suggested / flagged rows, every resolution action works, and an approval clears its row.
- `shared/src/bankMatch.ts` + test; `shared/src/reconcile.ts` (export `reconVendorKey`); `firebase/functions/src/bank/reconcile.ts` (window load, run, diff write) with hooks in `pipeline.ts` (approve, approve-as-expense, discard), the `POST/PUT/DELETE /expenses` routes in `api.ts`; routes `GET /bank/reconciliation?month=&accountId=`, `POST /bank/transactions/:key/resolve` (link / unlink / quick expense / dismiss / personal), `PUT /invoices/:id/payment`.
- `app/src/components/BankCard.vue` on `PulsePage.vue`; the three segments in `BankPage.vue`; the payment chip in `TriageDetailPage.vue`; i18n `pages/bank.ts`, `pages/pulse.ts`, `pages/triage.ts`.
- Optional, same phase, OCR chain owner: `documentNumber` in the extraction (`ocr.ts`, `models.ts`, `schemas.ts`, the mock) for tier 1, with the record / replay cases re-checked.

**Phase 1c: alerts and rules** (3–4 days). Done when seeded rules silence the usual noise on a real pilot statement, a taught rule resolves next month's row, and the reminder and digest mails render in the mailer preview.
- `bankCounterparties` rules and teaching in `bank/reconcile.ts` + `bankMatch.ts`; seeds in `countries/es/pack.ts` and `countries/us/pack.ts` (+ `countries/types.ts`); the learned per-vendor terms; Settings Bank card (thresholds, terms, rules list, email toggle).
- `mail.ts` builders `bankReminderEmail` and `bankDigestEmail` (via `sendMail()`, `docs/mtmcya-mailer.md`), the once-a-month guard, `bankMonthly` reminders; `e2e/tests/pulse/bank.spec.ts`; `seed.ts` bank fixtures.

**Phase 0 (Luis, no code, can run during Phase 1)**: Plaid sandbox and a quote for EU (Spain) pricing, minimum commitments, and a per-institution check of Plaid's Spanish coverage for the pilot restaurants' banks (CaixaBank, Santander, BBVA, Sabadell, the regional cajas; business accounts included). The ES agent-registration question in writing.

**Phase 2: Plaid Transactions for Pro / Max** (after Phase 0). `bank/{provider,plaid,mock,sync,webhook}.ts` behind the `BankProvider` interface, writing **into the same `bankTransactions` store with the same key**, then the same matcher; vocab `bankProviderSchema`; Plaid Link in the Settings Bank card; `PLAN_LIMITS.bankLinkedAccounts` / `bankRefreshPerDay`; the "Actualizar" button through `dailyCap.ts`; `BANK_TOKEN_ENC_KEY` sealing; consent-renewal banner and mails. The upload banner switches off for a linked account; upload stays available for every other account.

**Phase 3: cross-location matching** (§Multi-location). `bank/reconcile.ts` widens the candidate sets to the owner's other locations with `finance: edit`; `restaurants/{rid}/bankMatches` written in the same batch as the link; `GET /bank/reconciliation` and the invoice payment chip read them; the per-location opt-out in Settings; restaurant deletion sweeps match records; integration tests for the permission and privacy rules (a member of B sees only B's match records, never A's transactions).

**Later**: Tink as the second adapter if Plaid's Spanish coverage falls short or for leverage; an LLM residue tier (one batched call per statement through `llm.ts`, suggestion-only, for descriptor soup a rule hasn't learned yet; ≤ $0.01 a month); remesas beyond 4 legs; inflow and card-settlement reconciliation with the POS integration; bank data in the assistant (permission-gated); a "statement of account" from vendors (estado de cuenta) reconciled against the same ledger.

## Phase 2: live feeds (Plaid for Pro / Max; Tink later)

Kept from the earlier design, now a paid feature: it starts after Phase 0 confirms Spanish coverage, for Pro and Max only, within the caps in §Plan gating. Everything above stays: the adapter replaces the upload as the source of rows for one account, nothing else.

### Provider abstraction

`firebase/functions/src/bank/` adds `provider.ts` (interface), `plaid.ts`, `tink.ts` (only if needed), `sync.ts`, `webhook.ts`; `mock.ts` serves both phases.

```ts
interface BankProvider {
  createLinkSession(opts: { state, redirectUri, locale, market }): { url: string }
  exchangeLinkResult(params): BankConnection        // provider connection id + tokens + consent expiry
  listAccounts(conn): BankAccount[]                 // externalId, last4, name, type, currency (+ number only transiently, for the fingerprint)
  fetchTransactions(conn, accountExternalId, cursorOrWindow): { txs: BankTx[]; cursor: string | null }
  renewConsentUrl(conn, state): string              // re-SCA when the 180-day consent lapses
  refresh(conn): BankTokens                         // provider token refresh (distinct from consent renewal)
  revoke(conn): void
  verifyWebhook(headers, rawBody): BankEvent | null
}
```

`BankTx` normalizes to the Phase 1 `ParsedRow` plus `status: 'pending' | 'booked'` and `pendingReplacesExternalId?`. Booked rows take the Phase 1 key (provider id in `sourceIds`); pending rows are stored apart, grey, never matched, and tombstoned when their booked twin arrives.

### Connections and consent

- `bankConnections/{provider}_{connectionId}` (top level): sealed tokens (`helpers/sealer.ts`, a `BANK_TOKEN_ENC_KEY` key ring like POS and Gmail), status (`active | consent_expiring | needs_reauth | revoked`), `consentExpiresAt`, institution, owning `uid`. A connected account is a Phase 1 `bankAccounts` doc with a `connection` pointer, so the claim, the location rule and the history are the same.
- Link flow: single-use `bankLinkStates/{nonce}` binding `{ rid, uid }`, server-side exchange, deep link back (the `pos.md` OAuth pattern).
- **Consent expiry**: PSD2's amended RTS (Delegated Regulation (EU) 2022/2360, at banks since 25 July 2023) made renewal every **180 days** ([eba.europa.eu](https://www.eba.europa.eu/eba-consults-amendment-its-technical-standards-strong-customer-authentication-and-secure), [vixio.com](https://www.vixio.com/insights/pc-90-becomes-180-eba-makes-key-sca-change)). A product surface, not an error: banner and `sendMail()` nudge at T−14 and T−3, one-tap re-link on the same connection doc; a lapsed consent pauses the feed and **brings back the monthly upload banner** for that account, so the reconciliation never silently goes stale. Treat 180 as config (PSD3 / FIDA may move it).
- Ingestion: `/transactions/sync` with cursors (covered by the Item fee, no per-call charge), driven by webhooks (`SYNC_UPDATES_AVAILABLE`, Tink refresh events) verified and answered by pulling, never by trusting the payload, plus a daily `onSchedule` `/transactions/sync` pass as the correctness backstop, checkpointed per page. **`/transactions/refresh` ($0.12) is never scheduled**: only the owner's "Actualizar" tap calls it, capped per location per day (`PLAN_LIMITS.bankRefreshPerDay`, `helpers/dailyCap.ts`). Backfill at first connect: the most the bank grants during the initial SCA, matched for the last 90 days.
- Disconnect: transactions that came only from the feed are deleted after a 30-day grace banner; statement-sourced rows and rules stay.

### Provider choice and cost

| | **Plaid** | **Tink** |
|---|---|---|
| Spanish coverage | Spain since 2019, app-to-app redirect auth, ~2,000 EU institutions ([plaid.com/blog/plaid-in-france-spain-and-ireland](https://plaid.com/blog/plaid-in-france-spain-and-ireland/)); long-tail cajas must be verified per institution | Native strength via Eurobits (BBVA / Santander / Sabadell lineage), public Spain status page ([tinkspain.statuspage.io](https://tinkspain.statuspage.io/)) |
| US | Best in class; 24-month history | Not a US provider |
| Pricing | Pay-as-you-go **Transactions ≈ $0.30 / Item / month + $0.12 per refresh call** (figures behind the 2026-11-05 decision; [plaid.com/docs/account/billing](https://plaid.com/docs/account/billing/)) | Reported ~€0.50 / connected user / month standard tier ([merchantmachine.co.uk](https://merchantmachine.co.uk/open-banking-payments/tink/)) |
| License | Registered AISP (FCA 804718; Plaid B.V. for the EU) | Tink AB, Swedish FI, passported EU-wide |

Plaid stays first for Phase 2 (one adapter for both markets, the best sandbox, the `/transactions/sync` cursor model); Tink is the second adapter behind the unchanged interface. Sync-only, an Item is $0.30 a month (0.8 % of Pro); a daily forced refresh would make it ~$3.90 (10 %), which is why refresh is tap-only and capped, and why Plaid is Pro / Max with 2 / 5 linked accounts per location (proposal, §Plan gating; the full table is `business-model.md` §4 "Bank feeds (Plaid)"). AI cost stays noise in every phase.

### Compliance (feeds)

- **Teremu is not a licensed AISP and never handles bank credentials**: the provider holds the license and the consent / SCA relationship. Verify per provider, for Spain, that no Banco de España agent registration is needed, in writing in the contract.
- **Read-only AIS, no PIS**, minimum scopes (accounts + transactions).
- **GDPR**: a full DPIA before the feed launches (it is a new processor relationship, unlike Phase 1); each provider's role (processor or independent controller) settles the privacy-policy wording; only assigned accounts are fetched.

## Gap → resolution map

| Gap | Resolution |
|---|---|
| Aggregator cost | Phase 1 = monthly statement upload, every plan, no aggregator; Plaid = Phase 2, Pro / Max only (proposal: 2 / 5 linked accounts per location), same store and matcher; refresh tap-only, daily-capped, never scheduled |
| Which formats | ES: Norma 43, Excel (`.xlsx`, HTML / XML `.xls`), CSV, PDF; US: CSV, OFX / QFX, PDF. True BIFF `.xls` → guidance to export N43 / CSV |
| Unknown CSV / Excel layouts | Per-bank presets by header signature, confirmed once; a one-time mapper saved per account |
| Re-upload of overlapping statements | `txKey = sha256(account, booked date, amount, occurrence n)`: format-independent, merges, never duplicates; same key for Phase 2 booked rows |
| Truncated or edited files | N43 `33` / `88` checks, running balance, OFX `LEDGERBAL`, PDF opening + Σ = closing; PDF mismatch → review |
| Storing account numbers | Never: HMAC fingerprint with a Secret Manager key + last 4; IBANs and card numbers in descriptions masked at parse |
| Personal transfers on the account | Mark personal (description blanked, out of every list), "always personal" rule; payroll rows keep no names |
| Statement file retention | Structured files never leave the device; PDFs deleted on confirm, swept at 7 days |
| PDF reading cost / quota | Not the scan quota; own small monthly PDF allowance (Free 1 / Pro 3 / Max 10); `vertex` backend, ≤ ~$0.15 a statement worst case |
| False-positive matches | Ambiguity never auto-matches; auto only with a name, CIF or reference signal; combos need a unique solution; foreign-currency at most `suggested` |
| One transfer, several invoices | Bounded subset-sum (≤ 4 legs, ≤ 12 candidates, optional credit memo) |
| Partial payments, installments | Tier 4 suggestions; invoice shows what remains |
| "Not paid" false alarms | Only when statements cover the date; 35-day default terms, learned per vendor; cash vendors and "paid another way" excluded |
| Payroll double counting | Transfer ↔ payslip `netPaid`; TGSS `explained` by Staff; AEAT `dismiss: tax` |
| Queue fatigue | Threshold + settle days, seeded rules per country pack, taught rules, sub-threshold silent |
| Simplicity | One Pulse card + one page without a nav tab; banner on Pulse only, finance-edit only, snooze / dismiss |
| Shared account, several locations | One account → one owning, billing location (claims); Phase 3 matches against every location where the owner has `finance: edit`, recorded on the invoice's location as a `bankMatches` record; members of other locations see only their own matches, never the account |
| Multi-currency | Statement currency kept; base accounts vs base amounts; foreign accounts vs same-currency documents; quick expense asks for a rate |
| Offline dev | Parsers are pure; PDF mock; seed statements |

## Verify before building

1. **Norma 43 layout** against the AEB / CSB 43 specification (the record fields above are from the published layout; confirm positions, the concept table and the `24` record) and against one real Norma 43 per pilot bank.
2. **Real exports from the pilot restaurants**: one month from each bank in Norma 43, Excel and CSV (and the PDF), into `docs/samples/real/` (gitignored, `docs/real-samples.md`). Which banks' `.xls` are HTML, which are BIFF; whether each format books on operation or value date.
3. **US exports**: Chase, Bank of America, Wells Fargo CSV headers; OFX from one of them; Amex CSV.
4. **PDF statements**: page counts and text-layer presence on 3–4 Spanish banks and 2 US banks; the measured `llm_usage` cost per statement against the estimate above.
5. **Plaid commercial and Spanish coverage** (Phase 2 only): per-Item price, refresh pricing, the institutions list against the pilot banks, business accounts.

## Decisions (Luis, 2026-11-05)

1. **One entry point**: bank statements are scanned or uploaded like every other document and routed automatically (§The monthly loop, step 2).
2. **Plan gating**: the statement upload and reconciliation are on every plan, including Free (1 account, 1 PDF statement a month, no email). Plaid is a paid option, Pro and Max only.
3. **PDF allowance**: PDF statements don't use the scan quota; they have their own monthly allowance, Free 1 / Pro 3 / Max 10.
4. **Plaid caps (Phase 2)**: Pro 2 linked accounts per location, Max 5; refresh only on an owner tap, at most 2 a day per location, never scheduled.
5. **"Not paid" terms**: 35 days after the invoice date by default, learned per vendor after 3 payments.
6. **Groups**: Phase 3 waits for a real multi-location customer on one account. Phase 1 already records the invoice's location on every match, so it extends without migration.
