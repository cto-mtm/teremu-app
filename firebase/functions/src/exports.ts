import { getFirestore } from "firebase-admin/firestore";
import { csvDialect, todayIn, toCsv, type CsvCell, type ExportDataset, type Locale } from "@teremu/shared";
import type { InvoiceDoc } from "./models.js";
import { serializeInvoice, taxesPaid } from "./invoiceView.js";

/**
 * Data exports (docs/assistant-refinement-plan.md §5): the books an owner
 * hands an accountant, as CSV in the dialect of the restaurant's money
 * (shared csvOut.ts). Amounts are the same BASE-currency figures the
 * screens show (serializeInvoice, taxesPaid), so a total here matches
 * Pulse; the document's own currency sits in its own column.
 *
 * Reads are bounded (EXPORT_LIMIT per query): a period that holds more
 * is cut and the response says so (`X-Export-Truncated`), never silently.
 */
export const EXPORT_LIMIT = 5000;

export interface ExportContext {
  rid: string;
  locale: Locale;
  /** The restaurant's base currency: sets the CSV dialect and fills "currency" when a document names none. */
  currency: string;
  timezone: string | null;
  historyDays: number;
}

export interface ExportFile {
  filename: string;
  csv: string;
  truncated: boolean;
}

// Column names per dataset, es authored and en typed against it (the
// same parity rule as the app's i18n and mail.ts).
const es = {
  invoices: ["fecha", "proveedor", "id_fiscal", "tipo", "moneda_documento", "total_documento", "total", "subtotal", "impuestos", "tipo_cambio", "archivo"],
  "invoice-lines": ["fecha", "proveedor", "tipo", "producto", "cantidad", "unidad", "precio_unitario", "total", "tipo_impuesto", "categoria"],
  expenses: ["fecha", "etiqueta", "proveedor", "importe", "nota"],
  revenue: ["fecha", "importe", "origen"],
  taxes: ["tipo_impuesto", "base", "impuesto"],
};
const en: typeof es = {
  invoices: ["date", "vendor", "tax_id", "type", "document_currency", "document_total", "total", "subtotal", "tax", "fx_rate", "file"],
  "invoice-lines": ["date", "vendor", "type", "item", "qty", "unit", "unit_price", "total", "tax_rate", "category"],
  expenses: ["date", "tag", "vendor", "amount", "note"],
  revenue: ["date", "amount", "source"],
  taxes: ["tax_rate", "base", "tax"],
};
const HEADERS: Record<Locale, typeof es> = { es, en };

const col = (rid: string, name: string) => getFirestore().collection("restaurants").doc(rid).collection(name);

/** Approved documents of [from, to]: by printed date, else the restaurant day they were created (as taxesPaid and the charts). */
async function approvedInvoices(ctx: ExportContext, from: string, to: string) {
  const approved = col(ctx.rid, "invoices").where("status", "==", "approved");
  // Index: invoices (status, invoiceDate) — firestore.indexes.json.
  const [dated, dateless] = await Promise.all([
    approved.where("invoiceDate", ">=", from).where("invoiceDate", "<=", to).limit(EXPORT_LIMIT).get(),
    approved.where("invoiceDate", "==", null).limit(EXPORT_LIMIT).get(),
  ]);
  const docs = [...dated.docs, ...dateless.docs]
    .map((d) => {
      const doc = d.data() as InvoiceDoc;
      return { day: doc.invoiceDate ?? todayIn(ctx.timezone, doc.createdAt), view: serializeInvoice(d.id, doc) };
    })
    .filter((x) => x.day >= from && x.day <= to)
    .sort((a, b) => a.day.localeCompare(b.day));
  return { docs, truncated: dated.size >= EXPORT_LIMIT || dateless.size >= EXPORT_LIMIT };
}

export async function buildExport(ctx: ExportContext, dataset: ExportDataset, from: string, to: string): Promise<ExportFile> {
  const header = HEADERS[ctx.locale][dataset];
  let rows: CsvCell[][] = [];
  let truncated = false;

  if (dataset === "invoices" || dataset === "invoice-lines") {
    const { docs, truncated: cut } = await approvedInvoices(ctx, from, to);
    truncated = cut;
    for (const { day, view } of docs) {
      if (dataset === "invoices") {
        const printed = "printed" in view ? view.printed : undefined;
        const taxSum = view.taxes?.length ? view.taxes.reduce((s, t) => s + (t.amount ?? 0), 0) : null;
        rows.push([
          day,
          view.vendorName,
          view.vendorTaxId,
          view.docType,
          view.currency ?? ctx.currency,
          printed?.total ?? view.total,
          view.total,
          view.subtotal,
          taxSum,
          view.fx?.rate,
          view.fileName ?? view.email?.subject,
        ]);
      } else {
        for (const l of view.lineItems) {
          rows.push([day, view.vendorName, view.docType, l.name, l.qty, l.unit, l.unitPrice, l.total, l.taxRate, l.category]);
        }
      }
    }
  } else if (dataset === "expenses") {
    const snap = await col(ctx.rid, "expenses").where("date", ">=", from).where("date", "<=", to).orderBy("date").limit(EXPORT_LIMIT).get();
    truncated = snap.size >= EXPORT_LIMIT;
    rows = snap.docs.map((d) => [d.get("date"), d.get("tag"), d.get("vendorName"), d.get("amount"), d.get("note")]);
  } else if (dataset === "revenue") {
    const snap = await col(ctx.rid, "revenue").where("date", ">=", from).where("date", "<=", to).orderBy("date").limit(EXPORT_LIMIT).get();
    truncated = snap.size >= EXPORT_LIMIT;
    rows = snap.docs.map((d) => [d.get("date"), d.get("amount"), d.get("source") ?? "manual"]);
  } else {
    const paid = await taxesPaid(ctx.rid, { from, to }, { timezone: ctx.timezone, historyDays: ctx.historyDays });
    rows = paid.byRate.map((r) => [r.rate, r.base, r.amount]);
  }

  return {
    filename: `teremu-${dataset}-${from}_${to}.csv`,
    csv: toCsv(header, rows, csvDialect(ctx.currency)),
    truncated,
  };
}
