import type { AssistantContext } from "@mtmcya/assistant";
import { PLAN_LIMITS, type Plan } from "../../plan.js";
import { reconciliationView } from "../../bank/reconcile.js";
import { listIntegrations } from "../../pos/connections.js";
import type { BankStatusRowT, PosStatusRowT } from "../tools.js";

/**
 * "Is my POS syncing?" and "how is the bank looking?": the same readers the
 * Settings POS card (GET /integrations, `listIntegrations`) and the /bank
 * page (GET /bank/reconciliation, `reconciliationView`) call, so the answer
 * is what those screens show. `code`: both are computed views, not a stored
 * document a query could read. Scoped by `ctx.tenantId`.
 */

const iso = (ms: number | null): string | null => (ms ? new Date(ms).toISOString() : null);

export async function posStatus(_input: Record<string, never>, ctx: AssistantContext): Promise<PosStatusRowT[]> {
  const limits = PLAN_LIMITS[ctx.plan as Plan] ?? PLAN_LIMITS.free;
  const views = await listIntegrations(ctx.tenantId, limits);
  return views
    .filter((v) => v.available || v.status !== "not_connected")
    .map((v) => ({
      provider: v.provider,
      status: v.status,
      location: v.locationName,
      lastSalesSync: iso(v.lastSyncAt),
      importing: v.backfilling,
      toConfirm: v.pendingLinks,
      salesSync: v.salesSync,
    }));
}

export interface BankStatusInput {
  month?: string | undefined;
}

/** One row: the month's counts, amounts in the base currency (the view keeps minor units). */
export async function bankStatus(input: BankStatusInput, ctx: AssistantContext): Promise<BankStatusRowT[]> {
  // The same call GET /bank/reconciliation makes: it re-runs the matcher
  // first when the restaurant changed since the last run, as the page does.
  const view = await reconciliationView(ctx.tenantId, input.month);
  if (!view) return [];
  const c = view.counts;
  const through = view.accounts
    .map((a) => a.coveredThrough)
    .filter((d): d is string => !!d)
    .sort()
    .pop();
  return [
    {
      month: view.month,
      payments: c.outflows,
      matched: c.matched,
      suggested: c.suggested,
      paidNoReceipt: c.paidNoReceipt,
      paidNoReceiptAmount: c.paidNoReceiptMinor / 100,
      receiptNotPaid: c.receiptNotPaid,
      receiptNotPaidAmount: c.receiptNotPaidMinor / 100,
      accounts: view.accounts.length,
      statementsThrough: through ?? null,
    },
  ];
}
