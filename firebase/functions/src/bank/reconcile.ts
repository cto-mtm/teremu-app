import { logger } from "firebase-functions/v2";
import { getFirestore, type DocumentSnapshot } from "firebase-admin/firestore";
import {
  addDays,
  currencySchema,
  DEFAULT_CURRENCY,
  lastDayOf,
  matchTransactions,
  periodEnd,
  previousMonth,
  todayIn,
  type Coverage,
  type Currency,
  type DocRef,
  type MatchDoc,
  type MatchTx,
  type TxResolution,
} from "@teremu/shared";
import type { BankAccountDoc, BankTransactionDoc, ExpenseDoc, InvoiceDoc, ResolveBankTx } from "../models.js";
import { RequestError } from "../pipeline.js";
import { toBaseTotal } from "../fx/convert.js";

/**
 * The reconciliation runner (docs/bank-feeds.md §The matching engine):
 * loads the open window — outflows of the last WINDOW_DAYS and the
 * approved documents that could explain them — runs the pure two-pass
 * matcher (@teremu/shared bankMatch.ts) and writes only the transactions
 * whose resolution changed. Runs on statement confirm, on invoice approval
 * (and approve-as-expense, re-rate), on expense create / edit / delete, after
 * a person resolves a row, and when /bank is opened. Never on a person's
 * decision: each write carries the read's update time as a precondition,
 * so a resolution a person saved meanwhile is never overwritten.
 */

/** Outflows older than this are settled history: the matcher leaves them be. */
const WINDOW_DAYS = 120;
/** Documents reach this much further back (an invoice is paid up to 60 days after its date). */
const DOC_REACH_DAYS = 60;

const db = () => getFirestore();
const col = (rid: string, name: string) => db().collection(`restaurants/${rid}/${name}`);
const minor = (amount: number): number => Math.round(amount * 100);

export interface DocInfo extends DocRef {
  date: string;
  vendorName: string | null;
  amountMinor: number;
  currency: Currency;
  /** "payslip" for a payslip in the invoices collection. */
  label: "invoice" | "payslip" | "expense";
}

export interface ReconContext {
  today: string;
  base: Currency;
  accounts: { id: string; doc: BankAccountDoc }[];
  txs: { snap: DocumentSnapshot; tx: MatchTx; doc: BankTransactionDoc }[];
  docs: MatchDoc[];
  info: Map<string, DocInfo>;
}

const refKey = (d: DocRef): string => `${d.rid}/${d.kind}/${d.id}`;

/**
 * An approved invoice-collection document as a match candidate: a factura
 * or a diverted bill by its printed gross total, a payslip by what was
 * paid out (`netPaid`, never the employer cost). Delivery notes and credit
 * memos are not candidates (Later). In base, unless an account in the
 * document's own currency exists — then its printed figure in that currency.
 */
function invoiceCandidate(rid: string, id: string, inv: InvoiceDoc, base: Currency, accountCurrencies: Set<Currency>): MatchDoc | null {
  if (inv.status !== "approved") return null;
  const docCurrency = inv.currency ?? base;
  const own = docCurrency !== base && accountCurrencies.has(docCurrency);
  if (inv.docType === "payslip") {
    const net = inv.payslip?.netPaid;
    if (!inv.payslip?.period || !net || net <= 0) return null;
    // A foreign payslip paid from a base account: the approval's rate.
    const amount = own || docCurrency === base ? net : inv.fx?.rate ? toBaseTotal(net, inv.fx.rate) : null;
    if (!amount) return null;
    return {
      rid, kind: "invoice", id, amountMinor: minor(amount), currency: own ? docCurrency : base,
      date: periodEnd(inv.payslip.period), window: "payslip", vendorName: null, expectsPayment: !inv.payment,
    };
  }
  if (inv.docType !== "invoice" || !inv.invoiceDate) return null;
  const amount = own ? inv.total : (inv.baseTotal ?? (docCurrency === base ? inv.total : null));
  if (!amount || amount <= 0) return null;
  return {
    rid, kind: "invoice", id, amountMinor: minor(amount), currency: own ? docCurrency : base,
    date: inv.invoiceDate, window: "invoice", vendorName: inv.vendorName, expectsPayment: !inv.payment,
  };
}

/** Load everything one run (or one /bank view) needs. Null when the restaurant has no bank account. */
async function loadContext(rid: string): Promise<ReconContext | null> {
  const accountsSnap = await col(rid, "bankAccounts").get();
  if (accountsSnap.empty) return null;
  const rest = await db().doc(`restaurants/${rid}`).get();
  const today = todayIn((rest.get("timezone") as string | undefined) ?? null);
  const base = currencySchema.catch(DEFAULT_CURRENCY).parse(rest.get("currency"));
  const accounts = accountsSnap.docs.map((d) => ({ id: d.id, doc: d.data() as BankAccountDoc }));
  const accountCurrencies = new Set(accounts.map((a) => a.doc.currency));
  const txFrom = addDays(today, -WINDOW_DAYS);
  const docFrom = addDays(txFrom, -DOC_REACH_DAYS);
  const [txSnap, invSnap, expSnap] = await Promise.all([
    col(rid, "bankTransactions").where("bookedOn", ">=", txFrom).get(),
    col(rid, "invoices").where("status", "==", "approved").where("invoiceDate", ">=", docFrom).get(),
    col(rid, "expenses").where("date", ">=", docFrom).get(),
  ]);
  const txs = txSnap.docs.map((snap) => {
    const doc = snap.data() as BankTransactionDoc;
    const tx: MatchTx = {
      key: snap.id,
      bookedOn: doc.bookedOn,
      amountMinor: doc.amountMinor,
      currency: doc.currency,
      description: doc.description,
      ...(doc.counterparty ? { counterparty: doc.counterparty } : {}),
      resolution: doc.resolution as TxResolution,
    };
    return { snap, tx, doc };
  });
  const docs: MatchDoc[] = [];
  const info = new Map<string, DocInfo>();
  for (const d of invSnap.docs) {
    const inv = d.data() as InvoiceDoc;
    const c = invoiceCandidate(rid, d.id, inv, base, accountCurrencies);
    if (!c) continue;
    docs.push(c);
    info.set(refKey(c), { ...c, label: inv.docType === "payslip" ? "payslip" : "invoice" });
  }
  for (const d of expSnap.docs) {
    const e = d.data() as ExpenseDoc;
    // A diverted bill or a payslip is matched through its invoice, never twice.
    if (e.invoiceId || !(e.amount > 0)) continue;
    const c: MatchDoc = {
      rid, kind: "expense", id: d.id, amountMinor: minor(e.amount), currency: base,
      date: e.date, window: "expense", vendorName: e.vendorName, expectsPayment: false,
    };
    docs.push(c);
    info.set(refKey(c), { ...c, label: "expense" });
  }
  return { today, base, accounts, txs, docs, info };
}

/** Each active account's statement coverage. */
const coverageOf = (ctx: ReconContext): Coverage[] =>
  ctx.accounts
    .filter((a) => a.doc.status === "active" && a.doc.coveredFrom && a.doc.coveredThrough)
    .map((a) => ({ from: a.doc.coveredFrom!, through: a.doc.coveredThrough! }));

/** Run the matcher over a loaded context and write what changed. Returns the unpaid documents. */
async function runMatcher(rid: string, ctx: ReconContext): Promise<DocRef[]> {
  const result = matchTransactions({ transactions: ctx.txs.map((t) => t.tx), documents: ctx.docs, coverage: coverageOf(ctx), today: ctx.today });
  if (result.changed.length) {
    const byKey = new Map(ctx.txs.map((t) => [t.tx.key, t]));
    for (let i = 0; i < result.changed.length; i += 400) {
      const batch = db().batch();
      for (const c of result.changed.slice(i, i + 400)) {
        const t = byKey.get(c.key)!;
        // A person's decision saved since the read wins: the batch fails, the next run redoes it.
        batch.update(t.snap.ref, { resolution: c.resolution }, { lastUpdateTime: t.snap.updateTime! });
        t.tx.resolution = c.resolution;
        t.doc.resolution = c.resolution;
      }
      await batch.commit();
    }
    logger.info("bank_reconciled", { rid, changed: result.changed.length });
  }
  return result.unpaid;
}

/** Re-run the matcher for a restaurant (a no-op without bank accounts). */
export async function reconcileRestaurant(rid: string): Promise<void> {
  const ctx = await loadContext(rid);
  if (ctx) await runMatcher(rid, ctx);
}

/**
 * The hook the document routes call after a change (approval, expense
 * create / edit / delete, a re-rate): the user's action never fails
 * because of the reconciliation; a failed run is redone by the next.
 */
export async function reconcileAfterChange(rid: string): Promise<void> {
  try {
    await reconcileRestaurant(rid);
  } catch (err) {
    logger.warn("bank_reconcile_failed", { rid, err: err instanceof Error ? err.message : String(err) });
  }
}

// ── The /bank view ────────────────────────────────────────────────────

/** The month /bank and the Pulse card show by default: the latest a statement covers. */
function defaultMonth(ctx: ReconContext): string {
  const through = ctx.accounts.map((a) => a.doc.coveredThrough).filter((d): d is string => !!d).sort().pop();
  return through ? through.slice(0, 7) : previousMonth(ctx.today);
}

const txView = (t: ReconContext["txs"][number], info: Map<string, DocInfo>) => {
  const r = t.doc.resolution as TxResolution;
  const docOf = (d: DocRef) => info.get(refKey(d)) ?? { ...d, date: null, vendorName: null, amountMinor: null, currency: null, label: d.kind };
  return {
    key: t.tx.key,
    accountId: t.doc.accountId,
    bookedOn: t.doc.bookedOn,
    amountMinor: t.doc.amountMinor,
    currency: t.doc.currency,
    description: t.doc.description,
    counterparty: t.doc.counterparty ?? null,
    status: r.status,
    by: r.by ?? null,
    dismissReason: r.dismissReason ?? null,
    links: (r.links ?? []).map(docOf),
    candidates: (r.candidates ?? []).map(docOf),
  };
};

/**
 * GET /bank/reconciliation?month=YYYY-MM — the three lists of one month:
 * paid with no receipt (unresolved outflows), receipt not paid (pass 2,
 * documents dated that month), matched and suggested; plus the documents
 * a row may be linked to by hand, and the counts the Pulse card shows.
 * Runs the matcher first, so the page is never staler than its data.
 */
export async function reconciliationView(rid: string, month?: string) {
  const ctx = await loadContext(rid);
  if (!ctx) return null;
  const unpaid = await runMatcher(rid, ctx);
  const m = month ?? defaultMonth(ctx);
  const from = `${m}-01`;
  const to = lastDayOf(m);
  const inMonth = ctx.txs.filter((t) => t.doc.bookedOn >= from && t.doc.bookedOn <= to && t.doc.amountMinor < 0 && !t.doc.personal);
  const status = (t: ReconContext["txs"][number]) => (t.doc.resolution as TxResolution).status;
  const paidNoReceipt = inMonth.filter((t) => status(t) === "unmatched");
  const matched = inMonth.filter((t) => status(t) === "matched" || status(t) === "suggested");
  const dismissed = inMonth.filter((t) => status(t) === "dismissed");
  const receiptNotPaid = unpaid.map((u) => ctx.info.get(refKey(u))!).filter((d) => d && d.date >= from && d.date <= to);
  // Documents a person may link a row to: unlinked, dated near the month.
  const linked = new Set(ctx.txs.flatMap((t) => ((t.doc.resolution as TxResolution).links ?? []).map(refKey)));
  const near = { from: addDays(from, -60), to: addDays(to, 5) };
  const linkable = [...ctx.info.values()].filter((d) => !linked.has(refKey(d)) && d.date >= near.from && d.date <= near.to);
  const sortTx = (a: ReconContext["txs"][number], b: ReconContext["txs"][number]) =>
    a.doc.bookedOn < b.doc.bookedOn ? -1 : a.doc.bookedOn > b.doc.bookedOn ? 1 : a.tx.key < b.tx.key ? -1 : 1;
  const sum = (rows: { amountMinor: number }[]) => rows.reduce((s, r) => s + Math.abs(r.amountMinor), 0);
  return {
    month: m,
    // The months a statement covers (the picker's choices), newest first.
    months: monthsCovered(ctx),
    accounts: ctx.accounts.map((a) => ({ id: a.id, label: a.doc.label, currency: a.doc.currency, coveredThrough: a.doc.coveredThrough })),
    counts: {
      outflows: inMonth.length,
      matched: matched.filter((t) => status(t) === "matched").length,
      suggested: matched.filter((t) => status(t) === "suggested").length,
      paidNoReceipt: paidNoReceipt.length,
      paidNoReceiptMinor: sum(paidNoReceipt.map((t) => t.doc)),
      receiptNotPaid: receiptNotPaid.length,
      receiptNotPaidMinor: sum(receiptNotPaid),
      dismissed: dismissed.length,
    },
    paidNoReceipt: paidNoReceipt.sort(sortTx).map((t) => txView(t, ctx.info)),
    receiptNotPaid: receiptNotPaid.sort((a, b) => (a.date < b.date ? -1 : 1)),
    matched: matched.sort((a, b) => (status(a) === status(b) ? sortTx(a, b) : status(a) === "suggested" ? -1 : 1)).map((t) => txView(t, ctx.info)),
    dismissed: dismissed.sort(sortTx).map((t) => txView(t, ctx.info)),
    linkable: linkable.sort((a, b) => (a.date < b.date ? 1 : -1)),
  };
}

/** Every month from the earliest coverage to the latest, newest first (at most 24). */
function monthsCovered(ctx: ReconContext): string[] {
  const from = ctx.accounts.map((a) => a.doc.coveredFrom).filter((d): d is string => !!d).sort()[0];
  const through = ctx.accounts.map((a) => a.doc.coveredThrough).filter((d): d is string => !!d).sort().pop();
  if (!from || !through) return [];
  const out: string[] = [];
  for (let m = through.slice(0, 7); m >= from.slice(0, 7) && out.length < 24; m = previousMonth(`${m}-01`)) out.push(m);
  return out;
}

/** A transaction's ref in its restaurant (404 when absent). */
export const txRef = (rid: string, key: string) => col(rid, "bankTransactions").doc(key);

/** A document a person links a movement to: approved, in this restaurant, as a match candidate. */
async function linkTarget(rid: string, kind: DocRef["kind"], id: string, txCurrency: Currency): Promise<DocInfo | null> {
  const snap = await col(rid, kind === "invoice" ? "invoices" : "expenses").doc(id).get();
  if (!snap.exists) return null;
  const rest = await db().doc(`restaurants/${rid}`).get();
  const base = currencySchema.catch(DEFAULT_CURRENCY).parse(rest.get("currency"));
  if (kind === "expense") {
    const e = snap.data() as ExpenseDoc;
    return { rid, kind, id, date: e.date, vendorName: e.vendorName, amountMinor: minor(e.amount), currency: base, label: "expense" };
  }
  const inv = snap.data() as InvoiceDoc;
  const c = invoiceCandidate(rid, id, inv, base, new Set([txCurrency]));
  return c ? { ...c, label: inv.docType === "payslip" ? "payslip" : "invoice" } : null;
}

/**
 * POST /bank/transactions/:key/resolve — a person's decision, kept for
 * good (`by: "manual"`): link to a document, confirm a suggestion, unlink
 * (no document explains it: the row stays on "paid, no receipt" and the
 * matcher leaves it alone), dismiss with a reason, or reopen (back to the
 * matcher). The caller re-runs the matcher afterwards.
 */
export async function resolveTransaction(rid: string, uid: string, key: string, body: ResolveBankTx): Promise<void> {
  const ref = txRef(rid, key);
  const snap = await ref.get();
  if (!snap.exists) throw new RequestError("transaction_not_found", 404);
  const tx = snap.data() as BankTransactionDoc;
  const current = tx.resolution as TxResolution;
  const stamp = { by: "manual" as const, resolvedAt: Date.now(), resolvedBy: uid };
  let resolution: TxResolution;
  switch (body.action) {
    case "link": {
      if (tx.amountMinor >= 0) throw new RequestError("not_an_outflow", 409);
      const target = await linkTarget(rid, body.kind, body.id, tx.currency);
      if (!target) throw new RequestError("document_not_found", 404);
      resolution = { status: "matched", links: [{ rid, kind: body.kind, id: body.id, amountMinor: target.amountMinor }], ...stamp };
      break;
    }
    case "confirm":
      if (current.status !== "suggested" || !current.links?.length) throw new RequestError("nothing_to_confirm", 409);
      resolution = { status: "matched", links: current.links, ...stamp };
      break;
    case "unlink":
      resolution = { status: "unmatched", ...stamp };
      break;
    case "dismiss":
      resolution = { status: "dismissed", dismissReason: body.reason, ...stamp };
      break;
    case "reopen":
      resolution = { status: "unmatched" };
      break;
  }
  await ref.update({ resolution });
  logger.info("bank_tx_resolved", { rid, action: body.action });
}
