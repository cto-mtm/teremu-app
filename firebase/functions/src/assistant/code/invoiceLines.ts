import type { AssistantContext } from "@mtmcya/assistant";
import { hasTaxBlock, netFactor } from "@teremu/shared";
import { invoiceDocSchema } from "../../models.js";
import type { InvoiceLineRowT } from "../tools.js";
import { round2, tenantRef } from "./shared.js";

/**
 * The line items of ONE approved invoice (from getRecentInvoices' id):
 * what was bought, quantity, and the base-currency unit price and line
 * total. Line items live in an array INSIDE the invoice document, so a
 * `query` row cannot project them into rows — hence `code`. Scoped by
 * `ctx.tenantId`: the doc is read under the tenant's own `invoices`
 * subcollection, so one restaurant can never read another's lines.
 *
 * Money: `lineItemSchema.unitPrice`/`total` are the PRINTED figures in the
 * document's currency; `baseUnitPrice` is the base-currency unit price,
 * written at approval only when the document currency differs from base
 * (docs/multi-currency.md). So the base unit price is `baseUnitPrice ??
 * unitPrice`, and the base line total derives from it when present, else
 * the printed total already is base.
 *
 * Net / tax (#7), only when the document printed a totals block. When
 * the per-line rate attribution is `confirmed` (taxes.ts
 * attributeTaxRates), each line's net is computed the way that
 * reconciliation did: the printed discount spread pro rata, and a
 * gross-printed line divided by (1 + its rate); its tax is net × rate.
 * Otherwise net is the line scaled by the document's `netFactor`
 * (@teremu/shared, the factor every Pulse spend figure applies) and tax
 * is null — never a rate the paper did not confirm. Without a block both
 * are null.
 */
export interface InvoiceLineInput {
  id: string;
}

export async function invoiceLines(input: InvoiceLineInput, ctx: AssistantContext): Promise<InvoiceLineRowT[]> {
  const snap = await tenantRef(ctx).collection("invoices").doc(input.id).get();
  const parsed = invoiceDocSchema.safeParse(snap.data());
  // Unknown id, another tenant's doc (unreachable — wrong subcollection),
  // or a not-yet-approved document: no lines rather than an error.
  if (!parsed.success || parsed.data.status !== "approved") return [];

  const doc = parsed.data;
  const block = hasTaxBlock(doc);
  const confirmed = doc.taxAttribution === "confirmed";
  // Both unitless, so the printed figures give the base-currency share too.
  const factor = netFactor(doc);
  const printedSum = doc.lineItems.reduce((s, l) => s + l.total, 0);
  const spread = doc.discount && doc.discount > 0 && printedSum > 0 ? (printedSum - doc.discount) / printedSum : 1;
  return doc.lineItems.map((l) => {
    const baseUnit = l.baseUnitPrice ?? l.unitPrice;
    const baseTotal = l.baseUnitPrice != null ? baseUnit * l.qty : l.total;
    const taxRate = confirmed ? (l.taxRate ?? null) : null;
    const net = !block
      ? null
      : taxRate != null
        ? (baseTotal * spread) / (doc.linePricesIncludeTax ? 1 + taxRate / 100 : 1)
        : baseTotal * factor;
    return {
      name: l.name,
      qty: l.qty,
      unit: l.unit,
      unitPrice: round2(baseUnit),
      total: round2(baseTotal),
      net: net == null ? null : round2(net),
      tax: net != null && taxRate != null ? round2((net * taxRate) / 100) : null,
    };
  });
}
