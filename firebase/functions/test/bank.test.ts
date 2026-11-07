import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import {
  addDays,
  cccControlDigits,
  findSavedMapping,
  lastDayOf,
  mappingSample,
  normalizeAccountNumber,
  parseN43,
  previousMonth,
  readCsv,
  readStatementTable,
  signatureAt,
  todayIn,
  type ColumnMapping,
  type ParsedStatement,
} from "@teremu/shared";
import { FAKE_PDFS } from "../src/email/fake";
import { statementDue } from "../src/bank/accounts";
import { sweepStatements } from "../src/bank/statements";
import { processInvoiceText } from "../src/pipeline";
import { buildCsv, buildN43, type N43Options } from "../../../shared/src/bank/fixtures/build";
import {
  api,
  clearStorage,
  del,
  FUNCTIONS_BASE,
  get,
  makeOwner,
  makeUserToken,
  pollUntil,
  post,
  put,
  seedExpense,
  seedInvoice,
  seedMember,
  setPlan,
  upload,
  uniqueId,
  waitForStatus,
  type Owner,
} from "./helpers";
import { NO_PERMS } from "./pos-helpers";

// Bank statements and reconciliation (docs/bank-feeds.md): rows parsed on
// the device → POST /bank/statements → transactions keyed by (account, day,
// amount, n); overlapping uploads merge; the same file twice is refused;
// one account belongs to one location; the account number is never
// stored; a CSV layout's mapping inferred once (offline heuristic) and
// saved; PDFs and classifier-routed photos read by the offline mock, their
// balances checked in code, spending their own allowance; the two-pass
// matcher on statement confirm, approval and expenses; the resolution
// actions; the monthly reminder in GET /me (accounts missing last month,
// or none yet after a month with activity; feed-linked accounts never) with
// snooze and dismiss.

const db = () => getFirestore();
const newOwner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
/** An owner whose base currency is the Norma 43 fixtures' (EUR): the matcher compares like with like. */
async function euroOwner(): Promise<Owner> {
  const o = await newOwner();
  await db().doc(`restaurants/${o.rid}`).set({ currency: "EUR" }, { merge: true });
  return o;
}
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** Days relative to the restaurant's today (UTC: no timezone set). */
const today = () => todayIn("UTC");
const lastMonth = () => previousMonth(today());
const monthBefore = () => previousMonth(`${lastMonth()}-01`);
const day = (period: string, d: number) => `${period}-${String(d).padStart(2, "0")}`;

/** What the app sends for a parsed statement (bank store `confirm`). */
function body(s: ParsedStatement, file: string, account: unknown = { new: {} }, extra: Record<string, unknown> = {}) {
  return {
    format: s.format,
    fileName: "extracto.n43",
    fileHash: sha(file),
    account,
    ...(s.account.number ? { accountNumber: s.account.number } : {}),
    ...(s.account.bankCode ? { bankCode: s.account.bankCode } : {}),
    currency: s.account.currency ?? "EUR",
    ...(s.periodFrom ? { periodFrom: s.periodFrom } : {}),
    ...(s.periodTo ? { periodTo: s.periodTo } : {}),
    ...(s.openingMinor !== undefined ? { openingMinor: s.openingMinor } : {}),
    ...(s.closingMinor !== undefined ? { closingMinor: s.closingMinor } : {}),
    rows: s.rows,
    ...extra,
  };
}

// Account numbers are claimed across the whole emulator (one location
// per account), so every test uses its own.
const randomAccount = () => String(Math.floor(Math.random() * 1e10)).padStart(10, "0");
let account = randomAccount();

const n43For = (period: string, over: Partial<N43Options> = {}): N43Options => ({
  account,
  from: day(period, 1),
  to: lastDayOf(period),
  openingMinor: 500_000,
  movements: [
    { date: day(period, 2), amountMinor: -12_345, concept: "03", texts: ["ENDESA ENERGIA SAU", "ID ACREEDOR ES12000A81948077"] },
    { date: day(period, 5), amountMinor: -350, concept: "12", texts: ["COMPRA TARJ. 4111 1111 1111 1234"] },
    { date: day(period, 5), amountMinor: -350, concept: "12", texts: ["COMPRA TARJ. 4111 1111 1111 1234"] },
    { date: day(period, 20), amountMinor: 250_000, concept: "04", texts: ["TRANSFERENCIA CLIENTE"] },
  ],
  ...over,
});

async function uploadN43(o: Owner, opts: N43Options, account: unknown = { new: {} }) {
  const file = buildN43(opts);
  const [s] = parseN43(file);
  return post("/bank/statements", o.token, body(s, file, account), o.rid);
}

const txCount = async (rid: string) => (await db().collection(`restaurants/${rid}/bankTransactions`).count().get()).data().count;
const aiCount = async (rid: string) => ((await db().doc(`restaurants/${rid}`).get()).get("bankAiCount") as number | undefined) ?? 0;

beforeEach(async () => {
  account = randomAccount();
  await clearStorage();
});

describe("permissions", () => {
  it("401 without a token on every bank route", async () => {
    for (const [method, path] of [
      ["GET", "/bank/accounts"],
      ["GET", "/bank/statements"],
      ["POST", "/bank/statements"],
      ["POST", "/bank/statements/pdf"],
      ["DELETE", "/bank/statements/abc"],
      ["POST", "/bank/mappings"],
      ["GET", "/bank/reconciliation"],
      ["POST", `/bank/transactions/${"a".repeat(64)}/resolve`],
      ["PUT", "/invoices/abc/payment"],
      ["PUT", "/me/notices/bank-statement"],
    ]) {
      expect((await api(path, { method, ...(method === "GET" ? {} : { body: {} }) })).status, `${method} ${path}`).toBe(401);
    }
  });

  it("finance read may look, only finance edit may upload or change; none sees nothing", async () => {
    const o = await newOwner();
    const reader = `reader-${uniqueId()}`;
    const stranger = `none-${uniqueId()}`;
    await seedMember(o.rid, reader, { ...NO_PERMS, finance: "read" });
    await seedMember(o.rid, stranger, NO_PERMS);
    const readerToken = await makeUserToken({ uid: reader, email: `${reader}@test.local` });
    const strangerToken = await makeUserToken({ uid: stranger, email: `${stranger}@test.local` });
    const created = await uploadN43(o, n43For(lastMonth()));
    expect(created.status).toBe(201);
    const [tx] = (await db().collection(`restaurants/${o.rid}/bankTransactions`).limit(1).get()).docs;
    const inv = await seedInvoice(o.rid, { status: "approved" });

    expect((await get("/bank/statements", readerToken, o.rid)).status).toBe(200);
    expect((await get("/bank/accounts", readerToken, o.rid)).status).toBe(200);
    expect((await get("/bank/reconciliation", readerToken, o.rid)).status).toBe(200);
    expect((await get(`/bank/statements/${created.body.id}`, readerToken, o.rid)).status).toBe(200);
    const file = buildN43(n43For(monthBefore()));
    const [s] = parseN43(file);
    expect((await post("/bank/statements", readerToken, body(s, file), o.rid)).status).toBe(403);
    expect((await del(`/bank/statements/${created.body.id}`, readerToken, o.rid)).status).toBe(403);
    expect((await put(`/bank/accounts/${created.body.accountId}`, readerToken, { label: "x" }, o.rid)).status).toBe(403);
    expect((await put("/me/notices/bank-statement", readerToken, { period: lastMonth(), action: "dismiss" }, o.rid)).status).toBe(403);
    expect((await post("/bank/mappings", readerToken, { format: "csv", rows: [["a"], ["b"]] }, o.rid)).status).toBe(403);
    expect((await post(`/bank/transactions/${tx.id}/resolve`, readerToken, { action: "dismiss", reason: "personal" }, o.rid)).status).toBe(403);
    expect((await put(`/invoices/${inv.id}/payment`, readerToken, { method: "cash" }, o.rid)).status).toBe(403);

    expect((await get("/bank/statements", strangerToken, o.rid)).status).toBe(403);
    expect((await get("/bank/accounts", strangerToken, o.rid)).status).toBe(403);
    expect((await get("/bank/reconciliation", strangerToken, o.rid)).status).toBe(403);
    // finance: read never sees the banner either.
    expect((await get("/me", readerToken, o.rid)).body.bankStatementDue).toBeNull();
  });

  it("another location cannot reach a statement, a movement or an invoice by id", async () => {
    const a = await newOwner();
    const b = await newOwner();
    const created = await uploadN43(a, n43For(lastMonth()));
    const [tx] = (await db().collection(`restaurants/${a.rid}/bankTransactions`).limit(1).get()).docs;
    const inv = await seedInvoice(a.rid, { status: "approved" });
    expect((await get(`/bank/statements/${created.body.id}`, b.token, b.rid)).status).toBe(404);
    expect((await del(`/bank/statements/${created.body.id}`, b.token, b.rid)).status).toBe(404);
    expect((await post(`/bank/transactions/${tx.id}/resolve`, b.token, { action: "dismiss", reason: "other" }, b.rid)).status).toBe(404);
    expect((await put(`/invoices/${inv.id}/payment`, b.token, { method: "cash" }, b.rid)).status).toBe(404);
    // Naming the other rid in the header doesn't help: membership is checked.
    expect((await get(`/bank/statements/${created.body.id}`, b.token, a.rid)).status).not.toBe(200);
    // (an rid the caller is not a member of falls back to their own location: never a's data)
    const theirs = await get("/bank/reconciliation", b.token, a.rid);
    expect(theirs.status === 200 ? theirs.body : null).toBeNull();
  });
});

describe("structured statements", () => {
  it("writes a Norma 43's rows as transactions on a new account named from the bank code", async () => {
    const o = await newOwner();
    const res = await uploadN43(o, n43For(lastMonth()));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ format: "n43", status: "confirmed", integrity: "reconciled", counts: { rows: 4, added: 4, merged: 0, inflows: 1, outflows: 3 } });
    expect(res.body.fileHash).toBeUndefined();
    const accounts = await get("/bank/accounts", o.token, o.rid);
    expect(accounts.body).toHaveLength(1);
    expect(accounts.body[0]).toMatchObject({ label: `CaixaBank ••${account.slice(-4)}`, last4: account.slice(-4), currency: "EUR", coveredThrough: lastDayOf(lastMonth()) });
    expect(accounts.body[0].fingerprint).toBeUndefined();
    expect(await txCount(o.rid)).toBe(4);
    const tx = await db().collection(`restaurants/${o.rid}/bankTransactions`).where("creditorId", "==", "ES12000A81948077").get();
    expect(tx.docs[0].data()).toMatchObject({ amountMinor: -12_345, scheme: "direct_debit", resolution: { status: "unmatched" }, descriptionFrom: "n43" });
    expect(tx.docs[0].get("expireAt")).toBeTruthy();
    // A Norma 43 costs no AI.
    expect(await aiCount(o.rid)).toBe(0);
  });

  it("recomputes the balance check from the rows, whatever the client claims", async () => {
    const o = await newOwner();
    const file = buildN43(n43For(lastMonth()));
    const [s] = parseN43(file);
    const res = await post("/bank/statements", o.token, { ...body(s, file), closingMinor: (s.closingMinor ?? 0) + 100 }, o.rid);
    expect(res.status).toBe(201);
    expect(res.body.integrity).toBe("mismatch");
    expect(res.body.warnings).toContainEqual({ code: "footer_mismatch", gapMinor: 100 });
    // The claim field of the old shape is refused outright (strict).
    expect((await post("/bank/statements", o.token, { ...body(s, buildN43(n43For(monthBefore()))), integrity: "reconciled" }, o.rid)).status).toBe(400);
  });

  it("never stores the account number, and masks card numbers in descriptions", async () => {
    const o = await newOwner();
    await uploadN43(o, n43For(lastMonth()));
    const docs = [
      ...(await db().collection(`restaurants/${o.rid}/bankTransactions`).get()).docs,
      ...(await db().collection(`restaurants/${o.rid}/bankStatements`).get()).docs,
      ...(await db().collection(`restaurants/${o.rid}/bankAccounts`).get()).docs,
      ...(await db().collection("bankAccountClaims").where("rid", "==", o.rid).get()).docs,
    ];
    expect(docs.length).toBeGreaterThan(5);
    const dump = JSON.stringify(docs.map((d) => ({ id: d.id, ...d.data() })));
    expect(dump).not.toContain(account);
    expect(dump).not.toContain(normalizeAccountNumber(`21000418${cccControlDigits("2100", "0418", account)}${account}`));
    expect(dump).not.toContain("4111 1111");
    expect(dump).toContain("•••• 1234");
  });

  it("an overlapping re-upload adds only the new days; the shared rows record both statements", async () => {
    const o = await newOwner();
    const first = await uploadN43(o, n43For(lastMonth()));
    // The second file restates the 5th and the 20th and adds a new movement.
    const overlap = n43For(lastMonth(), {
      from: day(lastMonth(), 5),
      openingMinor: 500_000 - 12_345,
      movements: [
        { date: day(lastMonth(), 5), amountMinor: -350, concept: "12", texts: ["COMPRA TARJETA PANADERIA SOL", "MAS DETALLE"] },
        { date: day(lastMonth(), 5), amountMinor: -350, concept: "12" },
        { date: day(lastMonth(), 5), amountMinor: -350, concept: "12" },
        { date: day(lastMonth(), 20), amountMinor: 250_000, concept: "04" },
        { date: day(lastMonth(), 25), amountMinor: -9_999, concept: "03", texts: ["MAKRO"] },
      ],
    });
    const second = await uploadN43(o, overlap, { id: first.body.accountId });
    expect(second.status).toBe(201);
    expect(second.body.counts).toMatchObject({ rows: 5, added: 2, merged: 3 });
    expect(await txCount(o.rid)).toBe(6);
    const shared = await db().collection(`restaurants/${o.rid}/bankTransactions`).where("statementIds", "array-contains", second.body.id).get();
    expect(shared.docs.filter((d) => (d.get("statementIds") as string[]).length === 2)).toHaveLength(3);
  });

  it("the fingerprint finds the account by itself next month", async () => {
    const o = await newOwner();
    const first = await uploadN43(o, n43For(monthBefore()));
    const second = await uploadN43(o, n43For(lastMonth()));
    expect(second.body.accountId).toBe(first.body.accountId);
    expect((await get("/bank/accounts", o.token, o.rid)).body).toHaveLength(1);
  });

  it("after a key change, clearing the fingerprints (scripts/bank-rekey.ts) lets each account relearn its own", async () => {
    const o = await newOwner();
    const first = await uploadN43(o, n43For(monthBefore()));
    const accountId = first.body.accountId as string;
    const ref = db().doc(`restaurants/${o.rid}/bankAccounts/${accountId}`);
    const oldFingerprint = (await ref.get()).get("fingerprint") as string;
    // A lost or replaced key: the stored fingerprint no longer matches what
    // the server computes, so picking the account is refused.
    await ref.update({ fingerprint: "under-the-old-key" });
    await db().doc(`bankAccountClaims/${oldFingerprint}`).delete();
    await db().doc("bankAccountClaims/under-the-old-key").set({ rid: o.rid, createdAt: Date.now() });
    const refused = await uploadN43(o, n43For(lastMonth()), { id: accountId });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("account_mismatch");

    // What the recovery script does: forget fingerprints and claims.
    const { FieldValue } = await import("firebase-admin/firestore");
    await ref.update({ fingerprint: FieldValue.delete() });
    await db().doc("bankAccountClaims/under-the-old-key").delete();

    // One pick relearns it, the claim comes back, and next time it finds itself.
    const picked = await uploadN43(o, n43For(lastMonth()), { id: accountId });
    expect(picked.status).toBe(201);
    expect(picked.body.accountId).toBe(accountId);
    const relearnt = (await ref.get()).get("fingerprint") as string;
    expect(relearnt).toBe(oldFingerprint); // the suite runs on one fixed dev key
    expect((await db().doc(`bankAccountClaims/${relearnt}`).get()).get("rid")).toBe(o.rid);
    const nextMonth = n43For(lastMonth(), { from: day(lastMonth(), 1), movements: [{ date: day(lastMonth(), 28), amountMinor: -999, concept: "12", texts: ["COMPRA"] }] });
    const auto = await uploadN43(o, nextMonth);
    expect(auto.body.accountId).toBe(accountId);
    expect((await get("/bank/accounts", o.token, o.rid)).body).toHaveLength(1);
  });

  it("refuses the identical file with the existing statement's id", async () => {
    const o = await newOwner();
    const first = await uploadN43(o, n43For(lastMonth()));
    const again = await uploadN43(o, n43For(lastMonth()));
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "duplicate_statement", id: first.body.id });
  });

  it("one account belongs to one location", async () => {
    const a = await newOwner();
    const b = await newOwner();
    expect((await uploadN43(a, n43For(lastMonth()))).status).toBe(201);
    const claimed = await uploadN43(b, n43For(lastMonth(), { holder: "OTRO LOCAL SL" }));
    expect(claimed.status).toBe(409);
    expect(claimed.body.error).toBe("account_claimed");
    expect(await txCount(b.rid)).toBe(0);
  });

  it("Free holds one account; a second is a paywall, Pro takes it", async () => {
    const o = await newOwner();
    await uploadN43(o, n43For(lastMonth()));
    const other = n43For(lastMonth(), { account: randomAccount() });
    const refused = await uploadN43(o, other);
    expect(refused.status).toBe(402);
    expect(refused.body).toMatchObject({ error: "bank_account_limit", plan: "free", upgradeTo: "pro" });
    await setPlan(o.rid, "pro");
    expect((await uploadN43(o, other)).status).toBe(201);
  });

  it("rejects malformed rows and a currency that is not the account's", async () => {
    const o = await newOwner();
    const file = buildN43(n43For(lastMonth()));
    const [s] = parseN43(file);
    expect((await post("/bank/statements", o.token, { ...body(s, file), rows: [{ bookedOn: "2026-13-01", amountMinor: 1, description: "" }] }, o.rid)).status).toBe(400);
    expect((await post("/bank/statements", o.token, { ...body(s, file), rows: [{ ...s.rows[0], amountMinor: 1.5 }] }, o.rid)).status).toBe(400);
    const created = await post("/bank/statements", o.token, body(s, file), o.rid);
    const usd = buildN43(n43For(monthBefore()));
    const [s2] = parseN43(usd);
    const res = await post("/bank/statements", o.token, { ...body(s2, usd, { id: created.body.accountId }), currency: "USD" }, o.rid);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("currency_mismatch");
  });

  it("deleting a statement removes only the rows it alone contributed, and its coverage", async () => {
    const o = await newOwner();
    const older = await uploadN43(o, n43For(monthBefore()));
    const newer = await uploadN43(o, n43For(lastMonth()));
    expect(await txCount(o.rid)).toBe(8);
    const res = await del(`/bank/statements/${newer.body.id}`, o.token, o.rid);
    expect(res.status).toBe(200);
    expect(res.body.removed).toBe(4);
    expect(await txCount(o.rid)).toBe(4);
    const [account] = (await get("/bank/accounts", o.token, o.rid)).body;
    expect(account.coveredThrough).toBe(lastDayOf(monthBefore()));
    expect((await get("/bank/statements", o.token, o.rid)).body.map((s: { id: string }) => s.id)).toEqual([older.body.id]);
  });

  it("renames and archives an account", async () => {
    const o = await newOwner();
    const created = await uploadN43(o, n43For(lastMonth()));
    const res = await put(`/bank/accounts/${created.body.accountId}`, o.token, { label: "Cuenta principal", status: "archived" }, o.rid);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ label: "Cuenta principal", status: "archived" });
    expect((await put("/bank/accounts/nope", o.token, { label: "x" }, o.rid)).status).toBe(404);
  });
});

describe("CSV / Excel: the column mapping, inferred once per layout", () => {
  const ym = () => lastMonth();
  const csvFor = (header: string[]) =>
    buildCsv(header, [
      [`02/${ym().slice(5)}/${ym().slice(0, 4)}`, "COMISION MANTENIMIENTO", "12,00", "", "988,00"],
      [`28/${ym().slice(5)}/${ym().slice(0, 4)}`, "INGRESO", "", "500,00", "1.488,00"],
    ], ";", ["Cuenta;ES91 2100 0418 4502 0005 1332", `Periodo;${ym()}`]);

  it("infers the mapping (offline heuristic), the app reads every row with it, and the account saves it", async () => {
    const o = await newOwner();
    const csv = csvFor(["Fecha", "Detalle", "Cargos", "Abonos", "Saldo"]);
    const table = readCsv(csv);
    const inferred = await post("/bank/mappings", o.token, { format: "csv", rows: mappingSample(table) }, o.rid);
    expect(inferred.status).toBe(200);
    expect(inferred.body).toMatchObject({ headerRow: 2, mapping: { date: 0, description: [1], debit: 2, credit: 3, balance: 4 } });
    // A model call (here its stand-in) spends one statement of the AI allowance.
    expect(await aiCount(o.rid)).toBe(1);

    const mapping = inferred.body.mapping as ColumnMapping;
    const signature = signatureAt(table, inferred.body.headerRow);
    const s = readStatementTable(table, { headerRow: inferred.body.headerRow, signature }, mapping, "csv", { dateOrder: "DMY", decimal: "," });
    expect(s.rows.map((r) => r.amountMinor)).toEqual([-1_200, 50_000]);
    const res = await post(
      "/bank/statements",
      o.token,
      { ...body(s, csv, { new: { label: "Cuenta del local", last4: "9876" } }), fileName: "movimientos.csv", format: "csv", mapping: { signature, columns: mapping } },
      o.rid,
    );
    expect(res.status).toBe(201);
    expect(res.body.integrity).toBe("reconciled");
    const [acc] = (await get("/bank/accounts", o.token, o.rid)).body;
    expect(acc).toMatchObject({ label: "Cuenta del local", last4: "9876" });
    expect(acc.mappings[signature]).toEqual(mapping);
    // Next month the saved mapping reads the same layout: no call, no allowance.
    expect(findSavedMapping(readCsv(csvFor(["Fecha", "Detalle", "Cargos", "Abonos", "Saldo"]).replace("Periodo", "Periodo nuevo")), acc.mappings)).toMatchObject({
      headerRow: 2,
      mapping,
    });
  });

  it("never sends more than the sample, and a table it cannot map gives the allowance back", async () => {
    const o = await newOwner();
    const tooMany = Array.from({ length: 30 }, () => ["a", "b"]);
    expect((await post("/bank/mappings", o.token, { format: "csv", rows: tooMany }, o.rid)).status).toBe(400);
    const res = await post("/bank/mappings", o.token, { format: "csv", rows: [["hola", "mundo"], ["sin", "fechas"]] }, o.rid);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("mapping_failed");
    expect(await aiCount(o.rid)).toBe(0);
  });

  it("shares the AI allowance with PDFs: Free reads one statement a month", async () => {
    const o = await newOwner();
    const rows = mappingSample(readCsv(csvFor(["Fecha", "Detalle", "Cargos", "Abonos", "Saldo"])));
    expect((await post("/bank/mappings", o.token, { format: "csv", rows }, o.rid)).status).toBe(200);
    const second = await post("/bank/mappings", o.token, { format: "csv", rows }, o.rid);
    expect(second.status).toBe(402);
    expect(second.body).toMatchObject({ error: "bank_ai_limit", upgradeTo: "pro" });
  });
});

/** Poll a queued statement until its background read (onBankStatementQueued) is done. */
async function untilRead(o: Owner, id: string) {
  const res = await pollUntil(
    () => get(`/bank/statements/${id}`, o.token, o.rid),
    ({ status, body }) => status !== 200 || body.status !== "reading",
    { timeoutMs: 30_000 },
  );
  return res;
}

describe("PDF statements (read in the background)", () => {
  const statementPdf = (period: string, closing: string, ingreso = "500,00") =>
    FAKE_PDFS.rows([
      ["EXTRACTO DE MOVIMIENTOS DE LA CUENTA CORRIENTE"],
      ["Banco de Pruebas S.A. - Oficina 0418 - Madrid"],
      ["Cuenta", "", "", "ES91 **** 1332"],
      ["Saldo anterior", "", "", "1.000,00"],
      [`02/${period.slice(5)}/${period.slice(0, 4)}`, "RECIBO", "-123,45", "876,55"],
      [`10/${period.slice(5)}/${period.slice(0, 4)}`, "INGRESO", ingreso, "1.376,55"],
      [`20/${period.slice(5)}/${period.slice(0, 4)}`, "COMISION", "-6,00", "1.370,55"],
      ["Saldo final", "", "", closing],
    ]);
  // A raw PDF body (helpers.upload always sends image/jpeg).
  const uploadPdf = async (o: Owner, pdf: Buffer) => {
    const res = await fetch(`${FUNCTIONS_BASE}/api/bank/statements/pdf`, {
      method: "POST",
      headers: { Authorization: `Bearer ${o.token}`, "X-Restaurant-Id": o.rid, "Content-Type": "application/pdf", "X-File-Name": "extracto.pdf" },
      body: new Uint8Array(pdf),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  /** Upload, then wait for the background read. */
  const readPdf = async (o: Owner, pdf: Buffer) => {
    const queued = await uploadPdf(o, pdf);
    expect(queued.status).toBe(202);
    expect(queued.body.status).toBe("reading");
    return untilRead(o, queued.body.id);
  };

  it("queues the read (202, reading), reads it into preview, confirms it into an account, deletes its files", async () => {
    const o = await newOwner();
    const res = await readPdf(o, statementPdf(lastMonth(), "1.370,55"));
    expect(res.body).toMatchObject({ format: "pdf", status: "preview", integrity: "reconciled", pendingRows: 3, accountId: null });
    expect(res.body.pending.rows.map((r: { amountMinor: number }) => r.amountMinor)).toEqual([-12_345, 50_000, -600]);
    expect(res.body.pending.last4).toBe("1332");
    expect(await txCount(o.rid)).toBe(0);
    // The rows wait in Storage, never on the statement doc (Firestore's 1 MiB).
    expect((await db().doc(`restaurants/${o.rid}/bankStatements/${res.body.id}`).get()).get("pending")).toEqual({ last4: "1332", bankName: null });
    const [files] = await getStorage().bucket().getFiles({ prefix: `bankStatements/${o.rid}/` });
    expect(files.map((f) => f.name.split(".").slice(1).join(".")).sort()).toEqual(["pdf", "rows.json"]);
    expect(await aiCount(o.rid)).toBe(1);

    const confirmed = await post(`/bank/statements/${res.body.id}/confirm`, o.token, { account: { new: {} } }, o.rid);
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toMatchObject({ status: "confirmed", counts: { rows: 3, added: 3 } });
    expect(await txCount(o.rid)).toBe(3);
    const [after] = await getStorage().bucket().getFiles({ prefix: `bankStatements/${o.rid}/` });
    expect(after).toHaveLength(0);
    const [account] = (await get("/bank/accounts", o.token, o.rid)).body;
    expect(account.last4).toBe("1332");
    // Confirming twice is refused.
    expect((await post(`/bank/statements/${res.body.id}/confirm`, o.token, { account: { id: account.id } }, o.rid)).status).toBe(409);
  });

  it("a gap the balances can't explain goes to review, flagged, never corrected", async () => {
    const o = await newOwner();
    const res = await readPdf(o, statementPdf(lastMonth(), "1.380,55"));
    expect(res.body).toMatchObject({ status: "review", integrity: "mismatch" });
    expect(res.body.warnings).toContainEqual({ code: "footer_mismatch", gapMinor: 1_000 });
    expect(res.body.pending.rows.map((r: { amountMinor: number }) => r.amountMinor)).toEqual([-12_345, 50_000, -600]);
    // A statement in review can still be saved by the owner, knowingly.
    expect((await post(`/bank/statements/${res.body.id}/confirm`, o.token, { account: { new: {} } }, o.rid)).status).toBe(200);
  });

  it("a credit read as a debit is corrected when the printed balances prove it, and says so", async () => {
    const o = await newOwner();
    const res = await readPdf(o, statementPdf(lastMonth(), "1.370,55", "-500,00"));
    expect(res.body).toMatchObject({ status: "preview", integrity: "reconciled" });
    expect(res.body.pending.rows[1].amountMinor).toBe(50_000);
    expect(res.body.warnings).toContainEqual({ code: "sign_flipped", row: 2 });
  });

  it("a running balance that breaks flags its row", async () => {
    const o = await newOwner();
    const res = await readPdf(o, statementPdf(lastMonth(), "1.370,55", "400,00"));
    expect(res.body).toMatchObject({ status: "review", integrity: "mismatch" });
    expect(res.body.warnings).toContainEqual({ code: "balance_break", row: 2 });
  });

  it("spends the AI allowance (Free: one a month); a file that can't be opened is refused before any charge", async () => {
    const o = await newOwner();
    const locked = await uploadPdf(o, FAKE_PDFS.protected());
    expect(locked.status).toBe(422);
    expect(locked.body.error).toBe("pdf_unreadable");
    expect(await aiCount(o.rid)).toBe(0);
    expect((await readPdf(o, statementPdf(lastMonth(), "1.370,55"))).body.status).toBe("preview");
    const second = await uploadPdf(o, statementPdf(monthBefore(), "1.370,55"));
    expect(second.status).toBe(402);
    expect(second.body.error).toBe("bank_ai_limit");
    // The scan meter is untouched.
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(0);
  });

  it("a PDF with no movements fails its read: allowance back, file gone, the reason shown", async () => {
    const o = await newOwner();
    const empty = FAKE_PDFS.rows([["EXTRACTO DE MOVIMIENTOS"], ["Saldo anterior", "", "", "1.000,00"], ["Saldo final", "", "", "1.000,00"], ["Sin movimientos en este periodo".padEnd(200, ".")]]);
    const res = await readPdf(o, empty);
    expect(res.body).toMatchObject({ status: "failed", error: "statement_unreadable" });
    expect(await aiCount(o.rid)).toBe(0);
    const [files] = await getStorage().bucket().getFiles({ prefix: `bankStatements/${o.rid}/` });
    expect(files).toHaveLength(0);
  });

  it("the sweep fails a read stuck in `reading` (allowance back) and deletes one never confirmed after 7 days", async () => {
    const o = await newOwner();
    const res = await readPdf(o, statementPdf(lastMonth(), "1.370,55"));
    const ref = db().doc(`restaurants/${o.rid}/bankStatements/${res.body.id}`);
    expect(await sweepStatements(Date.now())).toBe(0);
    expect(await sweepStatements(Date.now() + 8 * 86_400_000)).toBeGreaterThanOrEqual(1);
    expect((await ref.get()).exists).toBe(false);
    const [files] = await getStorage().bucket().getFiles({ prefix: `bankStatements/${o.rid}/` });
    expect(files).toHaveLength(0);

    // A read whose trigger died: still `reading` past its deadline.
    await setPlan(o.rid, "pro");
    const stuck = db().collection(`restaurants/${o.rid}/bankStatements`).doc();
    await db().doc(`restaurants/${o.rid}`).set({ bankAiPeriod: today().slice(0, 7), bankAiCount: 2 }, { merge: true });
    await stuck.set({ status: "reading", format: "pdf", fileName: "x.pdf", fileHash: sha(uniqueId()), uploadedBy: "u", chargedPeriod: today().slice(0, 7), readBy: Date.now() - 1, deleteAfter: Date.now() + 86_400_000, source: { pdf: "nope" }, pending: null, invoiceId: null, createdAt: Date.now() });
    expect(await sweepStatements(Date.now())).toBeGreaterThanOrEqual(1);
    expect((await stuck.get()).data()).toMatchObject({ status: "failed", error: "statement_read_timeout" });
    expect(await aiCount(o.rid)).toBe(1);
  });

  it("refuses a body that is not a PDF", async () => {
    const o = await newOwner();
    expect((await api("/bank/statements/pdf", { token: o.token, rid: o.rid, method: "POST", body: { x: 1 } })).status).toBe(415);
  });
});

describe("a statement photographed in the scanner (the classifier routes it)", () => {
  /** A page the offline classifier reads as a bank statement: a cyan corner tab (ocr.ts pageMark). */
  async function statementPhoto(): Promise<Buffer> {
    const { createCanvas } = await import("@napi-rs/canvas");
    const canvas = createCanvas(600, 800);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 600, 800);
    ctx.fillStyle = "#00ffff";
    ctx.fillRect(0, 0, 60, 60);
    ctx.fillStyle = "#000000";
    ctx.fillText(`EXTRACTO ${uniqueId()}`, 100, 200);
    return canvas.encode("jpeg", 90);
  }
  /** Scan a statement photo; wait for its Triage pointer and its background read. */
  async function routed(o: Owner) {
    const created = await upload<{ id: string }>("/invoices", o.token, await statementPhoto(), o.rid);
    expect(created.status).toBe(201);
    const doc = await waitForStatus(o.token, created.body.id, "failed");
    expect(doc.error).toBe("bank_statement");
    const statementId = (doc as { bankStatementId?: string }).bankStatementId!;
    const statement = await untilRead(o, statementId);
    return { invoiceId: created.body.id, statementId, statement };
  }
  const pagesOf = async (o: Owner, invoiceId: string) => (await getStorage().bucket().getFiles({ prefix: `receipts/${o.rid}/${invoiceId}` }))[0];
  const invoiceOf = async (o: Owner, id: string) => (await db().doc(`restaurants/${o.rid}/invoices/${id}`).get()).data();

  it("gives the scan back, reads it as a statement in preview, and leaves a pointer in Triage", async () => {
    const o = await newOwner();
    const { invoiceId, statementId, statement } = await routed(o);
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(0);
    expect(await aiCount(o.rid)).toBe(1);
    expect(statement.body).toMatchObject({ format: "scan", status: "preview", integrity: "reconciled", invoiceId });
    expect(statement.body.pending.rows.length).toBeGreaterThan(0);

    // Retry on the pointer: classified again, the same statement, nothing refunded or charged twice.
    expect((await post(`/invoices/${invoiceId}/reprocess`, o.token, undefined, o.rid)).status).toBe(200);
    const again = await waitForStatus(o.token, invoiceId, "failed");
    expect(again).toMatchObject({ error: "bank_statement", bankStatementId: statementId });
    expect(await aiCount(o.rid)).toBe(1);
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(0);

    // Confirmed: the rows land, and only now the document it came in as goes with its pages.
    expect(await pagesOf(o, invoiceId)).not.toHaveLength(0);
    const confirmed = await post(`/bank/statements/${statementId}/confirm`, o.token, { account: { new: { label: "Cuenta" } } }, o.rid);
    expect(confirmed.status).toBe(200);
    expect(await invoiceOf(o, invoiceId)).toBeUndefined();
    expect(await pagesOf(o, invoiceId)).toHaveLength(0);
  });

  it("deleted or expired unsaved: the document comes back to Triage, re-readable, its pages kept", async () => {
    const o = await newOwner();
    await setPlan(o.rid, "pro");
    const first = await routed(o);
    expect((await del(`/bank/statements/${first.statementId}`, o.token, o.rid)).status).toBe(200);
    expect(await invoiceOf(o, first.invoiceId)).toMatchObject({ status: "failed", error: "bank_statement_expired" });
    expect((await invoiceOf(o, first.invoiceId))?.bankStatementId).toBeUndefined();
    expect(await pagesOf(o, first.invoiceId)).not.toHaveLength(0);

    const second = await routed(o);
    expect(await sweepStatements(Date.now() + 8 * 86_400_000)).toBeGreaterThanOrEqual(1);
    expect(await invoiceOf(o, second.invoiceId)).toMatchObject({ status: "failed", error: "bank_statement_expired" });
    expect(await pagesOf(o, second.invoiceId)).not.toHaveLength(0);
  });

  it("not a statement: read as an invoice — the statement goes (read refunded), the scan is spent, never routed again", async () => {
    const o = await newOwner();
    const { invoiceId, statementId } = await routed(o);
    const res = await post(`/invoices/${invoiceId}/reprocess`, o.token, { asInvoice: true }, o.rid);
    expect(res.status).toBe(200);
    const doc = await waitForStatus(o.token, invoiceId, "needs_review");
    expect(doc).toMatchObject({ notBankStatement: true });
    expect((doc as { bankStatementId?: string }).bankStatementId).toBeUndefined();
    expect((await get(`/bank/statements/${statementId}`, o.token, o.rid)).status).toBe(404);
    expect(await aiCount(o.rid)).toBe(0);
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(1);
    // Only a routed document can be read "as an invoice".
    expect((await post(`/invoices/${invoiceId}/reprocess`, o.token, { asInvoice: true }, o.rid)).status).toBe(409);
  });

  it("with the allowance spent: still no scan, and the pointer says why", async () => {
    const o = await newOwner();
    await db().doc(`restaurants/${o.rid}`).set({ bankAiPeriod: today().slice(0, 7), bankAiCount: 1 }, { merge: true });
    const created = await upload<{ id: string }>("/invoices", o.token, await statementPhoto(), o.rid);
    const doc = await waitForStatus(o.token, created.body.id, "failed");
    expect(doc.error).toBe("bank_statement_limit");
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(0);
  });

  it("an emailed statement (its stored text) is routed too; discarding and restoring it never charges a scan", async () => {
    const o = await newOwner();
    const textPath = `emailText/${o.rid}/${uniqueId()}.txt`;
    const text = ["EXTRACTO DE MOVIMIENTOS DE LA CUENTA", "Saldo anterior\t1.000,00", "02/10/2026\tRECIBO LUZ\t-123,45\t876,55", "Saldo final\t876,55"].join("\n");
    await getStorage().bucket().file(textPath).save(text, { contentType: "text/plain" });
    const inv = await seedInvoice(o.rid, {
      status: "processing",
      source: "email",
      extraction: "text_layer",
      scanPeriod: today().slice(0, 7),
      email: { messageId: "m1", rfc822MessageId: null, from: "banco@example.com", subject: "Extracto", receivedAt: Date.now(), connectionId: "c1", textPath },
    });
    // The meter shows the scan the email import spent.
    await db().doc(`restaurants/${o.rid}`).set({ scanPeriod: today().slice(0, 7), scanCount: 1 }, { merge: true });
    await processInvoiceText(o.rid, inv.id, textPath);
    const doc = (await db().doc(`restaurants/${o.rid}/invoices/${inv.id}`).get()).data()!;
    expect(doc).toMatchObject({ status: "failed", error: "bank_statement", scanRefunded: true });
    expect((await untilRead(o, doc.bankStatementId)).body).toMatchObject({ format: "pdf", status: "preview" });
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(0);
    expect((await put(`/invoices/${inv.id}/discard`, o.token, { discarded: true }, o.rid)).status).toBe(200);
    expect((await put(`/invoices/${inv.id}/discard`, o.token, { discarded: false }, o.rid)).status).toBe(200);
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(0);
  });
});

describe("reconciliation: the two-pass matcher and the three lists", () => {
  const newOwner = euroOwner;
  const m = () => lastMonth();
  /** Last month's statement: an Endesa debit, a Makro debit, a 350 card charge, a transfer in. */
  const statement = (over: Partial<N43Options> = {}) =>
    n43For(m(), {
      movements: [
        { date: day(m(), 4), amountMinor: -12_345, concept: "03", texts: ["RECIBO ENDESA ENERGIA"] },
        { date: day(m(), 9), amountMinor: -9_990, concept: "04", texts: ["TRANSFERENCIA 0042"] },
        { date: day(m(), 12), amountMinor: -350, concept: "12", texts: ["COMPRA TARJETA BAR PEPE"] },
        { date: day(m(), 20), amountMinor: 250_000, concept: "04", texts: ["TRANSFERENCIA CLIENTE"] },
      ],
      ...over,
    });
  const recon = (o: Owner, month = m()) => get(`/bank/reconciliation?month=${month}`, o.token, o.rid);
  const keyOf = (r: { body: any }, description: string) =>
    [...r.body.paidNoReceipt, ...r.body.matched].find((t: { description: string }) => t.description.includes(description))!.key as string;

  it("is null before any account exists", async () => {
    const o = await newOwner();
    const res = await recon(o);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("on confirm: a named unique pair matches, an unnamed one is suggested, the rest is paid with no receipt", async () => {
    const o = await newOwner();
    await seedInvoice(o.rid, { status: "approved", vendorName: "Endesa Energía SAU", invoiceDate: day(m(), 1), total: 123.45 });
    await seedInvoice(o.rid, { status: "approved", vendorName: "Makro", invoiceDate: day(m(), 3), total: 99.9 });
    await uploadN43(o, statement());
    const res = await recon(o);
    expect(res.status).toBe(200);
    expect(res.body.month).toBe(m());
    expect(res.body.counts).toMatchObject({ outflows: 3, matched: 1, suggested: 1, paidNoReceipt: 1, paidNoReceiptMinor: 350 });
    expect(res.body.matched.map((t: any) => [t.status, t.links[0].vendorName])).toEqual([
      ["suggested", "Makro"],
      ["matched", "Endesa Energía SAU"],
    ]);
    expect(res.body.paidNoReceipt[0]).toMatchObject({ amountMinor: -350, description: expect.stringContaining("BAR PEPE") });
  });

  it("an invoice approved later clears its row: approval marks the restaurant dirty, the next view runs the matcher", async () => {
    const o = await newOwner();
    await uploadN43(o, statement());
    expect((await recon(o)).body.counts.paidNoReceipt).toBe(3);
    const inv = await seedInvoice(o.rid, {
      status: "needs_review",
      vendorName: "Endesa",
      invoiceDate: day(m(), 1),
      total: 123.45,
      lineItems: [{ name: "Luz", qty: 1, unit: "each", unitPrice: 123.45, total: 123.45, category: "other", subcategory: null }],
    });
    const approved = await put(`/invoices/${inv.id}/approve`, o.token, { vendorName: "Endesa", invoiceDate: day(m(), 1), lineItems: inv.lineItems }, o.rid);
    expect(approved.status).toBe(200);
    const restaurant = db().doc(`restaurants/${o.rid}`);
    expect((await restaurant.get()).get("bankDirty")).toBe(true);
    const tx = () => db().collection(`restaurants/${o.rid}/bankTransactions`).where("amountMinor", "==", -12_345).get();
    // Nothing ran on the approval itself...
    expect((await tx()).docs[0].get("resolution")).toMatchObject({ status: "unmatched" });
    // ...the next view does, and persists it.
    expect((await recon(o)).body.counts.paidNoReceipt).toBe(2);
    expect((await tx()).docs[0].get("resolution")).toMatchObject({ status: "matched", by: "auto", links: [{ kind: "invoice", id: inv.id }] });
    expect((await restaurant.get()).get("bankDirty")).toBe(false);
    // A document dated far from every statement's coverage marks nothing.
    const old = await seedExpense(o.rid, { date: "2020-01-15", amount: 9, tag: "Varios" });
    expect((await del(`/expenses/${old.id}`, o.token, o.rid)).status).toBe(200);
    expect((await restaurant.get()).get("bankDirty")).toBe(false);
  });

  it("two views at once both answer, and the matcher's writes stay consistent", async () => {
    const o = await newOwner();
    await seedInvoice(o.rid, { status: "approved", vendorName: "Endesa", invoiceDate: day(m(), 1), total: 123.45 });
    await uploadN43(o, statement());
    await db().doc(`restaurants/${o.rid}`).set({ bankDirty: true }, { merge: true });
    // Make both runs have something to write.
    const snap = await db().collection(`restaurants/${o.rid}/bankTransactions`).where("amountMinor", "==", -12_345).get();
    await snap.docs[0].ref.update({ resolution: { status: "unmatched" } });
    const [a, b] = await Promise.all([recon(o), recon(o)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.body.counts.matched).toBe(1);
    expect(b.body.counts.matched).toBe(1);
    expect((await snap.docs[0].ref.get()).get("resolution")).toMatchObject({ status: "matched", by: "auto" });
  });

  it("refuses a malformed month, a foreign-currency quick expense, and another location's movement", async () => {
    const o = await newOwner();
    await uploadN43(o, statement());
    const key = keyOf(await recon(o), "BAR PEPE");
    expect((await post(`/bank/transactions/${key}/resolve?month=2026-13`, o.token, { action: "unlink" }, o.rid)).status).toBe(400);
    // A USD restaurant's EUR account: an expense needs a rate first.
    await db().doc(`restaurants/${o.rid}`).set({ currency: "USD" }, { merge: true });
    expect((await post("/expenses", o.token, { date: day(m(), 12), amount: 3.5, tag: "Café", bankTxKey: key }, o.rid)).body.error).toBe("currency_mismatch");
    const other = await euroOwner();
    expect((await post("/expenses", other.token, { date: day(m(), 12), amount: 3.5, tag: "Café", bankTxKey: key }, other.rid)).status).toBe(404);
  });

  it("confirm a suggestion, unlink a match, dismiss with a reason, reopen — a person's decision is kept", async () => {
    const o = await newOwner();
    await seedInvoice(o.rid, { status: "approved", vendorName: "Endesa", invoiceDate: day(m(), 1), total: 123.45 });
    await seedInvoice(o.rid, { status: "approved", vendorName: "Makro", invoiceDate: day(m(), 3), total: 99.9 });
    await uploadN43(o, statement());
    let res = await recon(o);
    const makro = keyOf(res, "0042");
    const endesa = keyOf(res, "ENDESA");
    const bar = keyOf(res, "BAR PEPE");

    res = await post(`/bank/transactions/${makro}/resolve?month=${m()}`, o.token, { action: "confirm" }, o.rid);
    expect(res.status).toBe(200);
    expect(res.body.matched.find((t: any) => t.key === makro)).toMatchObject({ status: "matched", by: "manual" });
    // Nothing left to confirm.
    expect((await post(`/bank/transactions/${makro}/resolve`, o.token, { action: "confirm" }, o.rid)).status).toBe(409);

    res = await post(`/bank/transactions/${endesa}/resolve?month=${m()}`, o.token, { action: "unlink" }, o.rid);
    expect(res.body.paidNoReceipt.find((t: any) => t.key === endesa)).toMatchObject({ status: "unmatched", by: "manual" });
    // A re-run (any approval, the page opening) never re-links what a person unlinked.
    expect((await recon(o)).body.paidNoReceipt.map((t: any) => t.key)).toContain(endesa);

    res = await post(`/bank/transactions/${bar}/resolve?month=${m()}`, o.token, { action: "dismiss", reason: "personal" }, o.rid);
    expect(res.body.dismissed).toEqual([expect.objectContaining({ key: bar, dismissReason: "personal" })]);
    expect(res.body.counts.paidNoReceipt).toBe(1);

    res = await post(`/bank/transactions/${endesa}/resolve?month=${m()}`, o.token, { action: "reopen" }, o.rid);
    // Back to the matcher, which matches it again.
    expect(res.body.matched.find((t: any) => t.key === endesa)).toMatchObject({ status: "matched", by: "auto" });

    expect((await post(`/bank/transactions/${bar}/resolve`, o.token, { action: "dismiss", reason: "nope" }, o.rid)).status).toBe(400);
    expect((await post(`/bank/transactions/${"0".repeat(64)}/resolve`, o.token, { action: "unlink" }, o.rid)).status).toBe(404);
  });

  it("links a row by hand to an expense, and a quick expense files and links in one go", async () => {
    const o = await newOwner();
    await setPlan(o.rid, "pro");
    const expense = await seedExpense(o.rid, { date: day(m(), 1), amount: 50, tag: "Varios", vendorName: "Otro" });
    await uploadN43(o, statement());
    let res = await recon(o);
    const bar = keyOf(res, "BAR PEPE");
    const makro = keyOf(res, "0042");
    expect(res.body.linkable.map((d: any) => d.id)).toContain(expense.id);
    res = await post(`/bank/transactions/${makro}/resolve?month=${m()}`, o.token, { action: "link", kind: "expense", id: expense.id }, o.rid);
    expect(res.status).toBe(200);
    expect(res.body.matched.find((t: any) => t.key === makro)).toMatchObject({ status: "matched", by: "manual", links: [expect.objectContaining({ id: expense.id })] });
    expect((await post(`/bank/transactions/${bar}/resolve`, o.token, { action: "link", kind: "invoice", id: "missing" }, o.rid)).status).toBe(404);

    const quick = await post("/expenses", o.token, { date: day(m(), 12), amount: 3.5, tag: "Café", vendorName: "Bar Pepe", bankTxKey: bar }, o.rid);
    expect(quick.status).toBe(201);
    res = await recon(o);
    expect(res.body.matched.find((t: any) => t.key === bar)).toMatchObject({ status: "matched", by: "manual", links: [expect.objectContaining({ id: quick.body.id, kind: "expense" })] });
    // An inflow is never filed as an expense, and an unknown movement is a 404 before anything is written.
    const inflow = (await db().collection(`restaurants/${o.rid}/bankTransactions`).where("amountMinor", ">", 0).get()).docs[0].id;
    expect((await post("/expenses", o.token, { date: day(m(), 20), amount: 2500, tag: "Café", bankTxKey: inflow }, o.rid)).status).toBe(409);
    expect((await post("/expenses", o.token, { date: day(m(), 20), amount: 1, tag: "Café", bankTxKey: "f".repeat(64) }, o.rid)).status).toBe(404);
  });

  it("receipt, not paid: past 35 days with no outflow while the statements cover it; paid another way takes it out", async () => {
    const o = await newOwner();
    // Two months of statements cover the month before last entirely.
    await uploadN43(o, n43For(monthBefore(), { movements: [{ date: day(monthBefore(), 3), amountMinor: -100, concept: "17", texts: ["COMISION"] }] }));
    await uploadN43(o, n43For(m(), { openingMinor: 499_900, movements: [{ date: day(m(), 3), amountMinor: -100, concept: "17", texts: ["COMISION"] }] }));
    // Its payment window opens inside the coverage (5 days before its date)
    // and it was due 35 days later, still covered and before today.
    const unpaid = await seedInvoice(o.rid, { status: "approved", vendorName: "Pescados Ruiz", invoiceDate: `${monthBefore()}-06`, total: 432.1 });
    expect(addDays(`${monthBefore()}-06`, 35) <= lastDayOf(m())).toBe(true);
    const invMonth = monthBefore();
    let res = await recon(o, invMonth);
    expect(res.body.receiptNotPaid.map((d: any) => d.id)).toEqual([unpaid.id]);
    expect(res.body.counts).toMatchObject({ receiptNotPaid: 1, receiptNotPaidMinor: 43_210 });
    expect((await put(`/invoices/${unpaid.id}/payment`, o.token, { method: "cash" }, o.rid)).status).toBe(200);
    res = await recon(o, invMonth);
    expect(res.body.receiptNotPaid).toEqual([]);
    expect((await put(`/invoices/${unpaid.id}/payment`, o.token, { method: "barter" }, o.rid)).status).toBe(400);
    // Undone: it is due again.
    await put(`/invoices/${unpaid.id}/payment`, o.token, { method: null }, o.rid);
    expect((await recon(o, invMonth)).body.receiptNotPaid).toHaveLength(1);
  });
});

describe("the monthly reminder (GET /me bankStatementDue)", () => {
  const uidOf = async (o: Owner) => (await db().collection(`restaurants/${o.rid}/members`).get()).docs[0].id;
  const due = async (o: Owner) => (await get("/me", o.token, o.rid)).body.bankStatementDue;

  it("asks a location with no account yet once last month had an expense (the discovery prompt)", async () => {
    const o = await newOwner();
    expect(await due(o)).toBeNull();
    await seedExpense(o.rid, { date: day(lastMonth(), 12) });
    expect(await due(o)).toEqual({ period: lastMonth(), kind: "first", accounts: [] });
  });

  it("asks it after an approved document dated last month, not a pending one", async () => {
    const o = await newOwner();
    await seedInvoice(o.rid, { status: "needs_review", invoiceDate: day(lastMonth(), 3) });
    expect(await due(o)).toBeNull();
    await seedInvoice(o.rid, { status: "approved", invoiceDate: day(lastMonth(), 3) });
    expect(await due(o)).toEqual({ period: lastMonth(), kind: "first", accounts: [] });
  });

  it("never asks with no activity last month (this month's or older activity doesn't count)", async () => {
    const o = await newOwner();
    await seedExpense(o.rid, { date: today() });
    await seedInvoice(o.rid, { status: "approved", invoiceDate: day(monthBefore(), 28) });
    await seedExpense(o.rid, { date: lastDayOf(monthBefore()) });
    expect(await due(o)).toBeNull();
  });

  it("finance read never sees the discovery prompt", async () => {
    const o = await newOwner();
    await seedExpense(o.rid, { date: day(lastMonth(), 12) });
    const reader = `reader-${uniqueId()}`;
    await seedMember(o.rid, reader, { ...NO_PERMS, finance: "read" });
    const readerToken = await makeUserToken({ uid: reader, email: `${reader}@test.local` });
    expect((await get("/me", readerToken, o.rid)).body.bankStatementDue).toBeNull();
    expect((await put("/me/notices/bank-statement", readerToken, { period: lastMonth(), action: "dismiss" }, o.rid)).status).toBe(403);
  });

  it("the discovery prompt snoozes and dismisses per person, and leaves once last month is uploaded", async () => {
    const o = await newOwner();
    await seedExpense(o.rid, { date: day(lastMonth(), 12) });
    const snoozed = await put("/me/notices/bank-statement", o.token, { period: lastMonth(), action: "snooze" }, o.rid);
    expect(snoozed.status).toBe(200);
    expect(snoozed.body.bankStatementDue).toBeNull();
    expect(await due(o)).toBeNull();
    // A snooze that ran out shows it again.
    await db().doc(`restaurants/${o.rid}/memberNotices/${await uidOf(o)}`).set({ bankStatement: { period: lastMonth(), snoozedUntil: today() } });
    expect(await due(o)).toMatchObject({ kind: "first" });
    // "Este mes no": gone for the month, for this person only.
    expect((await put("/me/notices/bank-statement", o.token, { period: lastMonth(), action: "dismiss" }, o.rid)).body.bankStatementDue).toBeNull();
    expect(await due(o)).toBeNull();
    const partner = `partner-${uniqueId()}`;
    await seedMember(o.rid, partner, { ...NO_PERMS, finance: "edit" });
    const partnerToken = await makeUserToken({ uid: partner, email: `${partner}@test.local` });
    expect((await get("/me", partnerToken, o.rid)).body.bankStatementDue).toMatchObject({ kind: "first" });
    // Uploading last month: the account it creates covers it, nobody is asked.
    expect((await uploadN43(o, n43For(lastMonth()))).status).toBe(201);
    expect((await get("/me", partnerToken, o.rid)).body.bankStatementDue).toBeNull();
  });

  it("asks for last month until it is uploaded; snooze and dismiss hide it for that person", async () => {
    const o = await newOwner();
    const older = await uploadN43(o, n43For(monthBefore()));
    expect(await due(o)).toEqual({ period: lastMonth(), kind: "missing", accounts: [{ id: older.body.accountId, label: expect.any(String) }] });

    const snoozed = await put("/me/notices/bank-statement", o.token, { period: lastMonth(), action: "snooze" }, o.rid);
    expect(snoozed.status).toBe(200);
    expect(snoozed.body.bankStatementDue).toBeNull();
    expect(await due(o)).toBeNull();
    // A snooze that ran out shows it again.
    await db().doc(`restaurants/${o.rid}/memberNotices/${await uidOf(o)}`).set({ bankStatement: { period: lastMonth(), snoozedUntil: today() } });
    expect(await due(o)).not.toBeNull();
    // Last month's dismissal is forgotten when a new month is asked for.
    await db().doc(`restaurants/${o.rid}/memberNotices/${await uidOf(o)}`).set({ bankStatement: { period: monthBefore(), dismissed: true } });
    expect(await due(o)).not.toBeNull();

    expect((await put("/me/notices/bank-statement", o.token, { period: lastMonth(), action: "dismiss" }, o.rid)).body.bankStatementDue).toBeNull();
    expect((await put("/me/notices/bank-statement", o.token, { period: "2026-13", action: "dismiss" }, o.rid)).status).toBe(400);
  });

  it("leaves once last month is uploaded", async () => {
    const o = await newOwner();
    await uploadN43(o, n43For(monthBefore()));
    expect(await due(o)).not.toBeNull();
    await uploadN43(o, n43For(lastMonth()));
    expect(await due(o)).toBeNull();
  });

  it("an account with a live feed (Phase 2 `connection`) never asks; a stopped feed asks again", async () => {
    const o = await newOwner();
    await seedExpense(o.rid, { date: day(lastMonth(), 12) });
    const linked = await uploadN43(o, n43For(monthBefore()));
    const ref = db().doc(`restaurants/${o.rid}/bankAccounts/${linked.body.accountId}`);
    await ref.update({ connection: { provider: "plaid", id: "item-1", status: "active" } });
    // Every account feed-linked: no reminder, and no discovery prompt either.
    expect(await due(o)).toBeNull();
    await ref.update({ "connection.status": "consent_expiring" });
    expect(await due(o)).toBeNull();
    // The feed stopped: last month comes back as missing for that account.
    await ref.update({ "connection.status": "needs_reauth" });
    expect(await due(o)).toMatchObject({ kind: "missing", accounts: [{ id: linked.body.accountId }] });

    // One linked and one not: only the unlinked one is listed.
    await ref.update({ "connection.status": "active" });
    const other = await db().collection(`restaurants/${o.rid}/bankAccounts`).add({
      label: "Caja ••0001", bankName: null, bankCode: null, last4: "0001", kind: "checking", currency: "EUR", country: "ES",
      fingerprint: null, mappings: {}, coveredFrom: null, coveredThrough: null, status: "active", createdAt: Date.now(), createdBy: "seed",
    });
    expect(await due(o)).toEqual({ period: lastMonth(), kind: "missing", accounts: [{ id: other.id, label: "Caja ••0001" }] });
    // An archived account never asks, and with every other one fed, nothing does.
    await other.update({ status: "archived" });
    expect(await due(o)).toBeNull();
  });

  it("turns on the restaurant's own 1st, not the server's (timezone month boundary)", async () => {
    const o = await newOwner();
    const uid = await uidOf(o);
    // 1 Dec 2026, 03:00 UTC: already December in UTC, still 30 Nov in New York.
    const at = Date.UTC(2026, 11, 1, 3, 0);
    await seedExpense(o.rid, { date: "2026-11-20" });
    expect(await statementDue(o.rid, uid, "UTC", at)).toEqual({ period: "2026-11", kind: "first", accounts: [] });
    // New York still asks for October, which had nothing.
    expect(await statementDue(o.rid, uid, "America/New_York", at)).toBeNull();
    await seedExpense(o.rid, { date: "2026-10-31" });
    expect(await statementDue(o.rid, uid, "America/New_York", at)).toEqual({ period: "2026-10", kind: "first", accounts: [] });
    // A dismissal belongs to its month: November's leaves New York's October.
    await db().doc(`restaurants/${o.rid}/memberNotices/${uid}`).set({ bankStatement: { period: "2026-11", dismissed: true } });
    expect(await statementDue(o.rid, uid, "UTC", at)).toBeNull();
    expect(await statementDue(o.rid, uid, "America/New_York", at)).toMatchObject({ period: "2026-10" });
  });
});
