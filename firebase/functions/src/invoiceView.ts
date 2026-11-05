import { getFirestore } from "firebase-admin/firestore";
import { sumTaxesPaid, todayIn, type TaxPaid } from "@teremu/shared";
import type { InvoiceDoc } from "./models.js";

/**
 * Reads of invoice documents that more than one surface needs exactly
 * alike: the wire shape (`serializeInvoice`, every /invoices response)
 * and the purchase tax of a period (`taxesPaid`, GET /taxes and the
 * assistant's getTaxSummary — the Pulse card's number, read ONE way).
 */

const DAY_MS = 86_400_000;

/**
 * The wire shape of an invoice: canonical money slots in BASE currency
 * whenever `fx` is present (docs/multi-currency.md), the printed figures
 * under `printed`. A base-currency document is returned as stored.
 */
export function serializeInvoice(id: string, doc: InvoiceDoc) {
  if (!doc.fx) return { id, ...doc };
  const { baseTotal, baseSubtotal, baseDiscount, lineItems, taxes, ...rest } = doc;
  return {
    id,
    ...rest,
    total: baseTotal ?? doc.total,
    // The printed totals block in base too (#7): canonical slots are base
    // whenever fx is present, the printed figures sit under `printed`.
    ...(doc.subtotal != null ? { subtotal: baseSubtotal ?? doc.subtotal } : {}),
    ...(doc.discount != null ? { discount: baseDiscount ?? doc.discount } : {}),
    ...(taxes
      ? {
          taxes: taxes.map(({ baseAmount, baseBase, ...t }) => ({
            ...t,
            amount: baseAmount ?? t.amount,
            base: baseBase ?? t.base,
          })),
        }
      : {}),
    lineItems: lineItems.map(({ baseUnitPrice, baseTotal: lineBase, ...l }) => ({
      ...l,
      unitPrice: baseUnitPrice ?? l.unitPrice,
      total: lineBase ?? l.total,
    })),
    printed: {
      total: doc.total,
      lineItems: lineItems.map((l) => ({ unitPrice: l.unitPrice, total: l.total })),
      ...(doc.subtotal != null ? { subtotal: doc.subtotal } : {}),
      ...(doc.discount != null ? { discount: doc.discount } : {}),
      ...(taxes ? { taxes: taxes.map(({ baseAmount: _a, baseBase: _b, ...t }) => t) } : {}),
    },
  };
}

export interface TaxesPaidResult extends TaxPaid {
  from: string;
  to: string;
  /** Where the plan's history window cut the period, else null. */
  cappedFrom: string | null;
}

/**
 * Purchase tax paid in [from, to] for one restaurant: approved documents
 * by invoiceDate, summed by @teremu/shared `sumTaxesPaid` (credit memos
 * subtract, delivery notes and every non-purchase type out, base-currency
 * amounts). The range is capped by the plan's history window
 * (`historyDays`); `cappedFrom` says where it was cut.
 */
export async function taxesPaid(
  rid: string,
  q: { from: string; to: string },
  opts: { timezone: string | null; historyDays: number; now?: number },
): Promise<TaxesPaidResult> {
  const earliest = todayIn(opts.timezone, (opts.now ?? Date.now()) - opts.historyDays * DAY_MS);
  const from = q.from < earliest ? earliest : q.from;
  const cappedFrom = from !== q.from ? from : null;
  if (from > q.to) return { from: q.from, to: q.to, cappedFrom, amount: 0, byRate: [], documents: 0 };
  // Index: invoices (status, invoiceDate) — firestore.indexes.json.
  const snap = await getFirestore()
    .collection("restaurants")
    .doc(rid)
    .collection("invoices")
    .where("status", "==", "approved")
    .where("invoiceDate", ">=", from)
    .where("invoiceDate", "<=", q.to)
    .limit(5000)
    .get();
  const docs = snap.docs.map((d) => {
    const v = serializeInvoice(d.id, d.data() as InvoiceDoc);
    return { status: v.status, docType: v.docType, invoiceDate: v.invoiceDate, createdAt: v.createdAt, taxes: v.taxes };
  });
  return { from: q.from, to: q.to, cappedFrom, ...sumTaxesPaid(docs, from, q.to, opts.timezone) };
}
