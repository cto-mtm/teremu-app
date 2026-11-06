import { addDays } from "./range.js";
import { reconVendorKey } from "./reconcile.js";
import { foldName } from "./utils.js";
import type { BankDismissReason, BankLinkKind, BankTxResolution, Currency } from "./vocab.js";

/**
 * The bank reconciliation matcher (docs/bank-feeds.md §The matching
 * engine): two passes, pure and deterministic, run by the server
 * (firebase/functions/src/bank/reconcile.ts) and persisted.
 *
 * Pass 1 — every unresolved outflow looks for an approved document of the
 * same amount (within 1 cent) dated inside that document's window, and for
 * a name signal (the movement's text names the vendor). A pair that is
 * each other's only candidate is `matched` with a name signal and
 * `suggested` without one; anything ambiguous is never decided — its
 * candidates are listed for the owner.
 *
 * Pass 2 — approved documents that should have left the bank (invoices,
 * payslips; never a typed expense, never one "paid another way") still
 * unlinked RECEIPT_UNPAID_DAYS after their date, but only while the
 * statements cover that date: a missing statement is not a missing payment.
 *
 * A person's decision (a manual link, a confirmed suggestion, a dismissal)
 * is never overwritten, and the documents it links are never offered to
 * another movement. The output is the same for the same input, whatever
 * the order, so a re-run churns nothing.
 *
 * Later (not here): combos (one payment, several invoices), installments
 * and partial payments, near misses, counterparty rules and learned terms.
 */

/** A link from a movement to the document that explains it. */
export interface TxLink {
  /** The document's location (Phase 3 links across locations; today always the account's). */
  rid: string;
  kind: BankLinkKind;
  id: string;
  /** The document's amount the link accounts for, minor units in the movement's currency. */
  amountMinor: number;
}

export interface DocRef {
  rid: string;
  kind: BankLinkKind;
  id: string;
}

/** A transaction's reconciliation layer: derived, or a person's. */
export interface TxResolution {
  status: BankTxResolution;
  links?: TxLink[];
  /** Who decided: the matcher (`auto`, re-derived on every run) or a person (`manual`, kept). */
  by?: "auto" | "manual";
  /** Unmatched and ambiguous: the documents that fit, for the owner to pick. */
  candidates?: DocRef[];
  dismissReason?: BankDismissReason;
  resolvedAt?: number;
  resolvedBy?: string;
}

export interface MatchTx {
  key: string;
  bookedOn: string;
  /** Signed minor units in `currency`; only outflows (< 0) are matched. */
  amountMinor: number;
  currency: Currency;
  description: string;
  counterparty?: string;
  resolution: TxResolution;
}

/** Which window a document's payment may fall in. */
export type MatchWindow = "invoice" | "expense" | "payslip";

export interface MatchDoc extends DocRef {
  /** What should leave the bank: an invoice's printed total, an expense's
   * amount, a payslip's net paid — minor units in `currency`. */
  amountMinor: number;
  currency: Currency;
  /** The invoice or expense date; a payslip's period end. */
  date: string;
  window: MatchWindow;
  vendorName: string | null;
  /** Pass 2: an approved invoice or payslip not marked "paid another way". */
  expectsPayment: boolean;
}

/** An account's statement coverage (bankAccounts.coveredFrom / coveredThrough). */
export interface Coverage {
  from: string;
  through: string;
}

/** Days after its date an unlinked invoice counts as "receipt, not paid". */
export const RECEIPT_UNPAID_DAYS = 35;
/** Amount tolerance, minor units. */
export const MATCH_TOLERANCE_MINOR = 1;

/**
 * The days a document's payment may be booked on: invoices from 5 days
 * before (paid on delivery, debited before the scan) to 60 after (net 30 /
 * 60); expenses ±5; payslips from 5 days before the period's end to the
 * 10th of the next month.
 */
export function paymentWindow(doc: Pick<MatchDoc, "date" | "window">): { from: string; to: string } {
  if (doc.window === "expense") return { from: addDays(doc.date, -5), to: addDays(doc.date, 5) };
  if (doc.window === "payslip") {
    const [y, m] = doc.date.split("-").map(Number);
    return { from: addDays(doc.date, -5), to: new Date(Date.UTC(y, m, 10)).toISOString().slice(0, 10) };
  }
  return { from: addDays(doc.date, -5), to: addDays(doc.date, 60) };
}

// Words too common in supplier names to say which supplier it is.
const GENERIC = new Set([
  "distribuciones", "distribucion", "distrib", "comercial", "grupo", "hermanos", "restaurante", "alimentacion", "alimentos",
  "productos", "servicios", "foods", "food", "distribution", "distributors", "services", "company", "supply", "market", "the",
]);

/**
 * The movement names the vendor: a distinctive word of the vendor's key
 * (reconVendorKey: accents folded, legal form and founding year dropped)
 * appears among the words of the movement's counterparty or description.
 */
export function nameSignal(tx: Pick<MatchTx, "description" | "counterparty">, vendorName: string | null): boolean {
  if (!vendorName) return false;
  const words = reconVendorKey(vendorName)
    .split(" ")
    .filter((w) => w.length >= 4 && !GENERIC.has(w));
  if (words.length === 0) return false;
  const text = new Set(foldName(`${tx.counterparty ?? ""} ${tx.description}`).split(" "));
  return words.some((w) => text.has(w));
}

/** A person decided this one: never touched by the matcher. */
export const isHumanResolution = (r: TxResolution): boolean => r.by === "manual" || r.status === "dismissed";

const refKey = (d: DocRef): string => `${d.rid}/${d.kind}/${d.id}`;
const byRef = (a: DocRef, b: DocRef): number => (refKey(a) < refKey(b) ? -1 : refKey(a) > refKey(b) ? 1 : 0);
const toRef = (d: DocRef): DocRef => ({ rid: d.rid, kind: d.kind, id: d.id });
const link = (d: MatchDoc): TxLink => ({ ...toRef(d), amountMinor: d.amountMinor });

export interface MatchInput {
  transactions: MatchTx[];
  documents: MatchDoc[];
  coverage: Coverage[];
  /** The restaurant's today (YYYY-MM-DD). */
  today: string;
}

export interface MatchResult {
  /** Every movement whose resolution this run changes, with its new one. */
  changed: { key: string; resolution: TxResolution }[];
  /** Pass 2: approved documents with no outflow, while statements cover their date. */
  unpaid: DocRef[];
}

/** Stable comparison of two resolutions (field order and undefined ignored). */
export function sameResolution(a: TxResolution, b: TxResolution): boolean {
  const norm = (r: TxResolution) =>
    JSON.stringify({
      status: r.status,
      by: r.by ?? null,
      links: (r.links ?? []).map((l) => [l.rid, l.kind, l.id, l.amountMinor]),
      candidates: (r.candidates ?? []).map(refKey),
      dismissReason: r.dismissReason ?? null,
    });
  return norm(a) === norm(b);
}

export function matchTransactions({ transactions, documents, coverage, today }: MatchInput): MatchResult {
  // Documents a person already tied to a movement are out of play.
  const claimed = new Set<string>();
  for (const tx of transactions) {
    if (isHumanResolution(tx.resolution) && tx.resolution.status !== "dismissed") for (const l of tx.resolution.links ?? []) claimed.add(refKey(l));
  }
  const open = documents.filter((d) => !claimed.has(refKey(d)) && d.amountMinor > 0);
  const docs = new Map(open.map((d) => [refKey(d), d]));
  const windows = new Map(open.map((d) => [refKey(d), paymentWindow(d)]));

  // ── Pass 1: edges (same currency, amount within a cent, date in the window) ──
  const pending = transactions.filter((t) => t.amountMinor < 0 && !isHumanResolution(t.resolution));
  const edges = new Map<string, string[]>();
  const named = new Map<string, string[]>();
  const docEdges = new Map<string, string[]>();
  const docNamed = new Map<string, string[]>();
  const push = (m: Map<string, string[]>, k: string, v: string) => m.set(k, [...(m.get(k) ?? []), v]);
  for (const tx of pending) {
    for (const [ref, d] of docs) {
      if (d.currency !== tx.currency || Math.abs(-tx.amountMinor - d.amountMinor) > MATCH_TOLERANCE_MINOR) continue;
      const w = windows.get(ref)!;
      if (tx.bookedOn < w.from || tx.bookedOn > w.to) continue;
      push(edges, tx.key, ref);
      push(docEdges, ref, tx.key);
      if (nameSignal(tx, d.vendorName)) {
        push(named, tx.key, ref);
        push(docNamed, ref, tx.key);
      }
    }
  }

  const next = new Map<string, TxResolution>();
  const taken = new Set<string>();
  const decided = new Set<string>();
  // A named pair that is each other's only named candidate: matched.
  for (const tx of pending) {
    const mine = named.get(tx.key) ?? [];
    if (mine.length !== 1 || (docNamed.get(mine[0]) ?? []).length !== 1) continue;
    next.set(tx.key, { status: "matched", by: "auto", links: [link(docs.get(mine[0])!)] });
    taken.add(mine[0]);
    decided.add(tx.key);
  }
  // Among what is left: a pair that is each other's only candidate is
  // suggested (one tap); more than one candidate is listed, never chosen.
  for (const tx of pending) {
    if (decided.has(tx.key)) continue;
    const mine = (edges.get(tx.key) ?? []).filter((r) => !taken.has(r));
    const rivals = mine.length === 1 ? (docEdges.get(mine[0]) ?? []).filter((k) => !decided.has(k)) : [];
    if (mine.length === 1 && rivals.length === 1) {
      next.set(tx.key, { status: "suggested", by: "auto", links: [link(docs.get(mine[0])!)] });
    } else if (mine.length > 0) {
      next.set(tx.key, { status: "unmatched", candidates: mine.map((r) => toRef(docs.get(r)!)).sort(byRef) });
    } else {
      next.set(tx.key, { status: "unmatched" });
    }
  }

  const changed: MatchResult["changed"] = [];
  for (const tx of pending) {
    const r = next.get(tx.key)!;
    if (!sameResolution(tx.resolution, r)) changed.push({ key: tx.key, resolution: r });
  }
  changed.sort((a, b) => (a.key < b.key ? -1 : 1));

  // ── Pass 2: receipt, not paid ──
  const linked = new Set<string>();
  for (const tx of transactions) {
    const r = next.get(tx.key) ?? tx.resolution;
    if (r.status === "matched" || r.status === "suggested") for (const l of r.links ?? []) linked.add(refKey(l));
  }
  const unpaid = documents
    .filter((d) => d.expectsPayment && !linked.has(refKey(d)))
    .filter((d) => {
      const due = addDays(d.date, RECEIPT_UNPAID_DAYS);
      if (due >= today) return false;
      const from = paymentWindow(d).from;
      return coverage.some((c) => c.from <= from && c.through >= due);
    })
    .map(toRef)
    .sort(byRef);
  return { changed, unpaid };
}
