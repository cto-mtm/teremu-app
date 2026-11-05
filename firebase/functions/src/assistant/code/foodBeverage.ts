import type { AssistantContext } from "@mtmcya/assistant";
import {
  addDays,
  beverageCost,
  bucketIndex,
  categoryGroup,
  datesWindow,
  docDay,
  eachSpendLine,
  foodSpend,
  isFoodInvoice,
  rangeWindow,
  realtimeSpend,
  todayIn,
  type Category,
  type CategoryGroup,
  type Range,
  type ReconDoc,
  type SalesDay,
} from "@teremu/shared";
import { serializeInvoice } from "../../invoiceView.js";
import type { InvoiceDoc } from "../../models.js";
import type { FoodBeverageRowT } from "../tools.js";
import { costingSettings, historyDays, loadIngredients, loadMenuItems, num, round1, round2, tenantRef } from "./shared.js";

/**
 * "What's my beverage cost this month?" — food cost % and beverage cost %
 * over a period, computed EXACTLY as the Pulse cards do, by the same
 * @teremu/shared functions:
 *
 * - the documents go through `realtimeSpend` (shared/src/reconcile.ts):
 *   delivery notes are paired with the facturas that bill them, so spend
 *   is dated by DELIVERY — a monthly factura dated in November that bills
 *   October's albaranes counts in October — and approved albaranes no
 *   factura covers yet count too;
 * - food cost % = Σ `foodSpend` over `seriesDocs` ÷ revenue (definition
 *   unchanged — decision 5: it still includes drinks), as Pulse's
 *   bucketSeries / fcRange;
 * - beverage % = `beverageCost` over `breakdownDocs` (net drinks spend by
 *   `categoryGroup`, ÷ drinks sales when the POS tagged drink dishes, else
 *   ÷ all revenue), as Pulse's Beverage card; the food / supplies groups
 *   walk the same set (`eachSpendLine`), as the Categories tab.
 *
 * Net of tax and discount, base currency, credit memos negative, expense
 * bills and non-purchase types out — all inside those functions.
 *
 * Period: `from`/`to` (they win over `range`), else a Pulse range tab,
 * else this month so far. At most 366 days, and never past the plan's
 * history window; `cappedFrom` says where it was cut. Documents are read
 * like the app's invoice store reads them (every status — a pending
 * albarán can still claim a factura — created since the period start
 * minus reconciliation's 120-day reach), so pairing sees the same
 * neighbours; a read that hits its limit sets `truncated`.
 *
 * `code`: a cross-collection aggregate (invoices × ingredients × menu ×
 * revenue). Scoped by `ctx.tenantId`.
 */
export interface FoodBeverageInput {
  range?: Range | undefined;
  from?: string | undefined;
  to?: string | undefined;
}

const DAY_MS = 86_400_000;
/** Longest period answered (a leap year). */
const MAX_DAYS = 366;
/** How far before the period documents are read: reconciliation pairs a
 * factura with albaranes up to 120 days older (shared/src/reconcile.ts). */
const RECON_REACH_DAYS = 120;
/** Bounded reads. */
const MAX_INVOICES = 5000;
const MAX_REVENUE_DAYS = 400;

type Line = ReconDoc["lineItems"][number];

const toReconDoc = (id: string, raw: InvoiceDoc): ReconDoc => {
  const v = serializeInvoice(id, raw); // base-currency canonical slots
  const lines = Array.isArray(v.lineItems) ? v.lineItems : [];
  return {
    id,
    status: v.status,
    docType: v.docType,
    expenseTag: v.expenseTag ?? null,
    vendorName: v.vendorName ?? null,
    reconHandled: v.reconHandled,
    reconInvoiceId: v.reconInvoiceId ?? null,
    invoiceDate: v.invoiceDate ?? null,
    createdAt: v.createdAt,
    total: v.total ?? null,
    subtotal: v.subtotal ?? null,
    discount: v.discount ?? null,
    linePricesIncludeTax: v.linePricesIncludeTax,
    lineItems: lines.map(
      (l): Line => ({
        name: l.name,
        qty: l.qty,
        unit: l.unit,
        unitPrice: l.unitPrice,
        total: l.total,
        ingredientId: l.ingredientId ?? null,
        category: l.category ?? null,
      }),
    ),
  };
};

const toSalesDay = (d: FirebaseFirestore.DocumentData): (SalesDay & { amount: number }) | null => {
  if (typeof d.date !== "string") return null;
  const itemsSold = Array.isArray(d.itemsSold)
    ? (d.itemsSold as unknown[]).flatMap((s) => {
        const o = s as { menuItemId?: unknown; qty?: unknown };
        return typeof o.menuItemId === "string" && typeof o.qty === "number" ? [{ menuItemId: o.menuItemId, qty: o.qty }] : [];
      })
    : [];
  const itemsNet =
    d.itemsNet && typeof d.itemsNet === "object"
      ? Object.fromEntries(Object.entries(d.itemsNet as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === "number"))
      : undefined;
  return { date: d.date, amount: num(d.amount) ?? 0, itemsSold, ...(itemsNet ? { itemsNet } : {}) };
};

export async function foodBeverageCost(input: FoodBeverageInput, ctx: AssistantContext): Promise<FoodBeverageRowT[]> {
  const today = todayIn(ctx.timezone, ctx.now);
  const settings = await costingSettings(ctx);
  const dates = input.from != null || input.to != null;
  const asked =
    !dates && input.range
      ? rangeWindow(input.range, today, settings.weekStartsOn, ctx.timezone)
      : datesWindow(input.from ?? `${today.slice(0, 7)}-01`, input.to ?? today, ctx.timezone, settings.weekStartsOn);
  // The later of: the plan's history window, the 366-day maximum.
  const earliest = todayIn(ctx.timezone, ctx.now.getTime() - historyDays(ctx) * DAY_MS);
  const longest = addDays(asked.to, -(MAX_DAYS - 1));
  const floor = earliest > longest ? earliest : longest;
  const cappedFrom = asked.from < floor ? floor : null;
  const win = cappedFrom ? datesWindow(cappedFrom, asked.to, ctx.timezone, settings.weekStartsOn) : asked;
  const zero: FoodBeverageRowT = {
    from: win.from,
    to: win.to,
    revenue: 0,
    purchases: 0,
    foodCostPct: null,
    foodSpend: 0,
    beverageSpend: 0,
    beveragePct: null,
    beverageBasis: "total",
    beverageRevenue: 0,
    suppliesSpend: 0,
    cappedFrom,
    truncated: false,
  };
  if (win.from > win.to) return [zero];

  const rest = tenantRef(ctx);
  // createdAt is ms; a document is never created before its period day
  // minus the reconciliation reach (a day of slack for time zones).
  const since = Date.parse(`${addDays(win.from, -(RECON_REACH_DAYS + 1))}T00:00:00Z`);
  const [invoiceSnap, revenueSnap, ingredients, menuItems] = await Promise.all([
    rest.collection("invoices").where("createdAt", ">=", since).orderBy("createdAt", "desc").limit(MAX_INVOICES).get(),
    rest.collection("revenue").where("date", ">=", win.from).where("date", "<=", win.to).limit(MAX_REVENUE_DAYS).get(),
    loadIngredients(ctx),
    loadMenuItems(ctx),
  ]);
  const truncated = invoiceSnap.size >= MAX_INVOICES || revenueSnap.size >= MAX_REVENUE_DAYS;
  const docs = invoiceSnap.docs.map((d) => toReconDoc(d.id, d.data() as InvoiceDoc));
  const revenue = revenueSnap.docs.flatMap((d) => toSalesDay(d.data()) ?? []);
  const totalRevenue = revenue.reduce((s, r) => s + r.amount, 0);
  const { seriesDocs, breakdownDocs } = realtimeSpend(docs, ingredients);

  // Food cost % numerator: Pulse's bucketSeries over seriesDocs.
  let purchases = 0;
  for (const inv of seriesDocs) {
    if (isFoodInvoice(inv) && bucketIndex(win, docDay(win, inv.invoiceDate, inv.createdAt)) >= 0) purchases += foodSpend(inv);
  }
  // Groups: the Categories tab's walk over breakdownDocs, each category
  // clamped at 0 as the drilldown does.
  const byCategory = new Map<Category, number>();
  eachSpendLine(win, breakdownDocs, ingredients, (_line, amount, category) =>
    byCategory.set(category, (byCategory.get(category) ?? 0) + amount),
  );
  const group = (g: CategoryGroup) => [...byCategory].reduce((s, [c, v]) => (categoryGroup(c) === g ? s + Math.max(0, v) : s), 0);

  const menu = [...menuItems.values()].map((m) => ({ id: m.id, price: m.price, beverage: m.beverage }));
  const bev = beverageCost(win, breakdownDocs, revenue, totalRevenue, ingredients, menu, settings.tax);
  return [
    {
      ...zero,
      revenue: round2(totalRevenue),
      purchases: round2(purchases),
      foodCostPct: totalRevenue > 0 ? round1((purchases / totalRevenue) * 100) : null,
      foodSpend: round2(group("food")),
      beverageSpend: round2(bev.spend),
      beveragePct: round1(bev.pct),
      beverageBasis: bev.basis,
      beverageRevenue: round2(bev.revenue),
      suppliesSpend: round2(group("supplies")),
      truncated,
    },
  ];
}
