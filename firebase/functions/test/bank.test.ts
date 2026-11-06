import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import {
  detectLayout,
  cccControlDigits,
  lastDayOf,
  normalizeAccountNumber,
  parseN43,
  previousMonth,
  readCsv,
  readStatementTable,
  todayIn,
  type ParsedStatement,
} from "@teremu/shared";
import { FAKE_PDFS } from "../src/email/fake";
import { sweepUnconfirmedPdfs } from "../src/bank/statements";
import { buildCsv, buildN43, type N43Options } from "../../../shared/src/bank/fixtures/build";
import {
  api,
  clearStorage,
  del,
  FUNCTIONS_BASE,
  get,
  makeOwner,
  makeUserToken,
  post,
  put,
  seedMember,
  setPlan,
  uniqueId,
  type Owner,
} from "./helpers";
import { NO_PERMS } from "./pos-helpers";

// Bank statements, Phase 1a (docs/bank-feeds.md): rows parsed on the device
// → POST /bank/statements → transactions keyed by (account, day, amount, n);
// overlapping uploads merge; the same file twice is refused; one account
// belongs to one location; the account number is never stored; PDFs are
// read by the offline mock, wait in review, spend their own allowance; the
// monthly banner in GET /me with snooze and dismiss.

const db = () => getFirestore();
const newOwner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");

/** Days relative to the restaurant's today (UTC: no timezone set). */
const today = () => todayIn("UTC");
const lastMonth = () => previousMonth(today());
const monthBefore = () => previousMonth(`${lastMonth()}-01`);
const day = (period: string, d: number) => `${period}-${String(d).padStart(2, "0")}`;

/** What the app sends for a parsed statement (BankStatementSheet.vue). */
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
    integrity: s.integrity,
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
const pdfCount = async (rid: string) => ((await db().doc(`restaurants/${rid}`).get()).get("bankPdfCount") as number | undefined) ?? 0;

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

    expect((await get("/bank/statements", readerToken, o.rid)).status).toBe(200);
    expect((await get("/bank/accounts", readerToken, o.rid)).status).toBe(200);
    expect((await get(`/bank/statements/${created.body.id}`, readerToken, o.rid)).status).toBe(200);
    const file = buildN43(n43For(monthBefore()));
    const [s] = parseN43(file);
    expect((await post("/bank/statements", readerToken, body(s, file), o.rid)).status).toBe(403);
    expect((await del(`/bank/statements/${created.body.id}`, readerToken, o.rid)).status).toBe(403);
    expect((await put(`/bank/accounts/${created.body.accountId}`, readerToken, { label: "x" }, o.rid)).status).toBe(403);
    expect((await put("/me/notices/bank-statement", readerToken, { period: lastMonth(), action: "dismiss" }, o.rid)).status).toBe(403);

    expect((await get("/bank/statements", strangerToken, o.rid)).status).toBe(403);
    expect((await get("/bank/accounts", strangerToken, o.rid)).status).toBe(403);
    // finance: read never sees the banner either.
    expect((await get("/me", readerToken, o.rid)).body.bankStatementDue).toBeNull();
  });

  it("another location cannot reach a statement by id", async () => {
    const a = await newOwner();
    const b = await newOwner();
    const created = await uploadN43(a, n43For(lastMonth()));
    expect((await get(`/bank/statements/${created.body.id}`, b.token, b.rid)).status).toBe(404);
    expect((await del(`/bank/statements/${created.body.id}`, b.token, b.rid)).status).toBe(404);
    // Naming the other rid in the header doesn't help: membership is checked.
    expect((await get(`/bank/statements/${created.body.id}`, b.token, a.rid)).status).not.toBe(200);
  });
});

describe("structured statements", () => {
  it("writes a Norma 43's rows as transactions on a new account named from the bank code", async () => {
    const o = await newOwner();
    const res = await uploadN43(o, n43For(lastMonth()));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ format: "n43", status: "confirmed", integrity: "balanced", counts: { rows: 4, added: 4, merged: 0, inflows: 1, outflows: 3 } });
    expect(res.body.fileHash).toBeUndefined();
    const accounts = await get("/bank/accounts", o.token, o.rid);
    expect(accounts.body).toHaveLength(1);
    expect(accounts.body[0]).toMatchObject({ label: `CaixaBank ••${account.slice(-4)}`, last4: account.slice(-4), currency: "EUR", coveredThrough: lastDayOf(lastMonth()) });
    expect(accounts.body[0].fingerprint).toBeUndefined();
    expect(await txCount(o.rid)).toBe(4);
    const tx = await db().collection(`restaurants/${o.rid}/bankTransactions`).where("creditorId", "==", "ES12000A81948077").get();
    expect(tx.docs[0].data()).toMatchObject({ amountMinor: -12_345, scheme: "direct_debit", resolution: { status: "unmatched" }, descriptionFrom: "n43" });
    expect(tx.docs[0].get("expireAt")).toBeTruthy();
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

  it("a CSV from an unknown bank: the confirmed mapping is saved on the account", async () => {
    const o = await newOwner();
    const csv = buildCsv(["Fecha", "Detalle", "Cargos", "Abonos", "Saldo"], [
      [`02/${lastMonth().slice(5)}/${lastMonth().slice(0, 4)}`, "COMISION MANTENIMIENTO", "12,00", "", "988,00"],
      [`28/${lastMonth().slice(5)}/${lastMonth().slice(0, 4)}`, "INGRESO", "", "500,00", "1.488,00"],
    ]);
    const table = readCsv(csv);
    const layout = detectLayout(table);
    expect(layout.mapping).toBeNull();
    const s = readStatementTable(table, layout, layout.guess!, "csv", { dateOrder: "DMY", decimal: "," });
    const res = await post(
      "/bank/statements",
      o.token,
      { ...body(s, csv, { new: { label: "Cuenta del local", last4: "9876" } }), fileName: "movimientos.csv", mapping: { signature: layout.signature, columns: layout.guess } },
      o.rid,
    );
    expect(res.status).toBe(201);
    expect(res.body.integrity).toBe("balanced");
    const [account] = (await get("/bank/accounts", o.token, o.rid)).body;
    expect(account).toMatchObject({ label: "Cuenta del local", last4: "9876" });
    expect(account.mappings[layout.signature]).toEqual(layout.guess);
    // Next month, the saved mapping reads the same layout without the mapper.
    expect(detectLayout(table, account.mappings).mapping).toEqual(layout.guess);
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

describe("PDF statements", () => {
  const statementPdf = (period: string, closing: string) =>
    FAKE_PDFS.rows([
      ["EXTRACTO DE MOVIMIENTOS DE LA CUENTA CORRIENTE"],
      ["Banco de Pruebas S.A. - Oficina 0418 - Madrid"],
      ["Cuenta", "", "", "ES91 **** 1332"],
      ["Saldo anterior", "", "", "1.000,00"],
      [`02/${period.slice(5)}/${period.slice(0, 4)}`, "RECIBO", "-123,45", "876,55"],
      [`10/${period.slice(5)}/${period.slice(0, 4)}`, "INGRESO", "500,00", "1.376,55"],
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

  it("reads a PDF into review, confirms it into an account, deletes the file", async () => {
    const o = await newOwner();
    const res = await uploadPdf(o, statementPdf(lastMonth(), "1.370,55"));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ format: "pdf", status: "review", integrity: "balanced", pendingRows: 3, accountId: null });
    expect(res.body.pending.rows.map((r: { amountMinor: number }) => r.amountMinor)).toEqual([-12_345, 50_000, -600]);
    expect(res.body.pending.last4).toBe("1332");
    expect(await txCount(o.rid)).toBe(0);
    const [files] = await getStorage().bucket().getFiles({ prefix: `bankStatements/${o.rid}/` });
    expect(files).toHaveLength(1);
    expect(await pdfCount(o.rid)).toBe(1);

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

  it("marks a PDF whose balances don't add up, with the gap", async () => {
    const o = await newOwner();
    const res = await uploadPdf(o, statementPdf(lastMonth(), "1.380,55"));
    expect(res.status).toBe(201);
    expect(res.body.integrity).toBe("mismatch");
    expect(res.body.warnings).toContainEqual({ code: "footer_mismatch", gapMinor: 1_000 });
  });

  it("spends its own allowance (Free: one a month), refunded when the file can't be read", async () => {
    const o = await newOwner();
    const locked = await uploadPdf(o, FAKE_PDFS.protected());
    expect(locked.status).toBe(422);
    expect(locked.body.error).toBe("pdf_unreadable");
    expect(await pdfCount(o.rid)).toBe(0);
    expect((await uploadPdf(o, statementPdf(lastMonth(), "1.370,55"))).status).toBe(201);
    const second = await uploadPdf(o, statementPdf(monthBefore(), "1.370,55"));
    expect(second.status).toBe(402);
    expect(second.body.error).toBe("bank_pdf_limit");
    // The scan meter is untouched.
    expect((await get("/me", o.token, o.rid)).body.usage.scans).toBe(0);
  });

  it("the daily sweep deletes a PDF never confirmed after 7 days", async () => {
    const o = await newOwner();
    const res = await uploadPdf(o, statementPdf(lastMonth(), "1.370,55"));
    const ref = db().doc(`restaurants/${o.rid}/bankStatements/${res.body.id}`);
    expect(await sweepUnconfirmedPdfs(Date.now())).toBe(0);
    expect(await sweepUnconfirmedPdfs(Date.now() + 8 * 86_400_000)).toBeGreaterThanOrEqual(1);
    expect((await ref.get()).exists).toBe(false);
    const [files] = await getStorage().bucket().getFiles({ prefix: `bankStatements/${o.rid}/` });
    expect(files).toHaveLength(0);
  });

  it("refuses a body that is not a PDF", async () => {
    const o = await newOwner();
    expect((await api("/bank/statements/pdf", { token: o.token, rid: o.rid, method: "POST", body: { x: 1 } })).status).toBe(415);
  });
});

describe("the monthly banner (GET /me bankStatementDue)", () => {
  it("is null before any account exists", async () => {
    const o = await newOwner();
    expect((await get("/me", o.token, o.rid)).body.bankStatementDue).toBeNull();
  });

  it("asks for last month until it is uploaded; snooze and dismiss hide it for that person", async () => {
    const o = await newOwner();
    const older = await uploadN43(o, n43For(monthBefore()));
    const due = (await get("/me", o.token, o.rid)).body.bankStatementDue;
    expect(due).toEqual({ period: lastMonth(), accounts: [{ id: older.body.accountId, label: expect.any(String) }] });

    const snoozed = await put("/me/notices/bank-statement", o.token, { period: lastMonth(), action: "snooze" }, o.rid);
    expect(snoozed.status).toBe(200);
    expect(snoozed.body.bankStatementDue).toBeNull();
    expect((await get("/me", o.token, o.rid)).body.bankStatementDue).toBeNull();
    // A snooze that ran out shows it again.
    const uid = (await db().collection(`restaurants/${o.rid}/members`).get()).docs[0].id;
    await db().doc(`restaurants/${o.rid}/memberNotices/${uid}`).set({ bankStatement: { period: lastMonth(), snoozedUntil: today() } });
    expect((await get("/me", o.token, o.rid)).body.bankStatementDue).not.toBeNull();

    expect((await put("/me/notices/bank-statement", o.token, { period: lastMonth(), action: "dismiss" }, o.rid)).body.bankStatementDue).toBeNull();
    expect((await put("/me/notices/bank-statement", o.token, { period: "2026-13", action: "dismiss" }, o.rid)).status).toBe(400);
  });

  it("leaves once last month is uploaded", async () => {
    const o = await newOwner();
    await uploadN43(o, n43For(monthBefore()));
    expect((await get("/me", o.token, o.rid)).body.bankStatementDue).not.toBeNull();
    await uploadN43(o, n43For(lastMonth()));
    expect((await get("/me", o.token, o.rid)).body.bankStatementDue).toBeNull();
  });
});
