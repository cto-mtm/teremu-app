import type { AssistantContext } from "@mtmcya/assistant";
import { taxPeriod, todayIn, type TaxRange } from "@teremu/shared";
import { taxesPaid } from "../../invoiceView.js";
import type { TaxSummaryRowT } from "../tools.js";
import { historyDays } from "./shared.js";

/**
 * "¿Cuánto IVA he pagado este trimestre?" — purchase tax (IVA soportado /
 * sales tax paid) for a calendar quarter or year, by rate: the Pulse
 * TaxPaidCard's number, because it IS that read — invoiceView.ts
 * `taxesPaid`, which GET /taxes calls too, summing with @teremu/shared
 * `sumTaxesPaid` (approved purchase documents only — invoices and expense
 * bills count, credit memos subtract, delivery notes and every
 * non-purchase type are out; base-currency amounts; the plan's history
 * window applies). `code`, not `query`: an aggregate over a period.
 * Scoped by `ctx.tenantId`.
 *
 * Without `day` the period is the CURRENT calendar quarter / year. The
 * Pulse card instead opens on the previous quarter during the first 20
 * days of a new one (modelo 303 filing, `defaultTaxQuarter`); for "what do
 * I file" the model passes a day in the previous quarter.
 *
 * One row per rate, highest first; the FIRST row carries the period
 * (shown, so the card never reads as a bare total) and the totals as
 * hidden fields (like listIngredientsByCategory). A period with no tax
 * still returns one zero row with those fields: "0 €" is an answer.
 * `missingDocuments` / `missingTotal`: approved purchase documents of the
 * period with no tax breakdown, NOT in the total — so the answer can say
 * the total is incomplete instead of presenting it as the whole quarter.
 */
export interface TaxSummaryInput {
  period?: TaxRange | undefined;
  day?: string | undefined;
}

export async function taxSummary(input: TaxSummaryInput, ctx: AssistantContext): Promise<TaxSummaryRowT[]> {
  const range = input.period ?? "quarter";
  const { from, to } = taxPeriod(input.day ?? todayIn(ctx.timezone, ctx.now), range);
  const paid = await taxesPaid(ctx.tenantId, { from, to }, { timezone: ctx.timezone, historyDays: historyDays(ctx), now: ctx.now.getTime() });
  const counted = paid.cappedFrom ?? from;
  const summary = {
    period: `${counted} – ${to}`,
    from,
    to,
    totalTax: paid.amount,
    documents: paid.documents,
    missingDocuments: paid.missing.documents,
    missingTotal: paid.missing.total,
    cappedFrom: paid.cappedFrom,
  };
  const rows: TaxSummaryRowT[] = paid.byRate.length
    ? paid.byRate.map((r) => ({ rate: r.rate, base: r.base, amount: r.amount }))
    : [{ rate: null, base: 0, amount: 0 }];
  rows[0] = { ...summary, ...rows[0]! };
  return rows;
}
