import type { AssistantContext } from "@mtmcya/assistant";
import { addDays, isDish, marginPct, normalizeName, plateCost, todayIn, vendorKey } from "@teremu/shared";
import { serializeInvoice } from "../../invoiceView.js";
import type { InvoiceDoc } from "../../models.js";
import type { CostImpactRowT, SalesRowT, VendorPriceRowT } from "../tools.js";
import { costingSettings, historyDays, loadIngredients, loadMenuItems, num, round1, round2, tenantRef } from "./shared.js";

/**
 * Three answers a query row cannot give (each joins or aggregates):
 *
 * - `sales`: what sells — plates by dish, or sales by weekday / week —
 *   from the revenue days (`itemsSold`, `amount`), the same numbers Pulse
 *   charts.
 * - `vendorPrices`: what each vendor charged for one ingredient, from the
 *   approved invoices' lines linked to it (base currency), like the
 *   ingredient page's suppliers list.
 * - `costImpact`: which dishes an ingredient's price moves, and by how
 *   much: its last real change (prev → last price) or a what-if %, through
 *   the same `plateCost` the menu page runs. Arithmetic on the owner's own
 *   numbers; never a cooking suggestion.
 *
 * All scoped by `ctx.tenantId`; periods never reach past the plan's history.
 */

const DAY_MS = 86_400_000;
const MAX_DAYS = 366;
const MAX_REVENUE_DAYS = 400;
const MAX_INVOICES = 2000;

// ── sales ────────────────────────────────────────────────────────

export interface SalesInput {
  by: "dish" | "weekday" | "week";
  from?: string | undefined;
  to?: string | undefined;
  limit: number;
}

/** The period: `from`/`to`, else the last 28 days; at most 366 days and the plan's history. */
function period(input: { from?: string | undefined; to?: string | undefined }, ctx: AssistantContext) {
  const today = todayIn(ctx.timezone, ctx.now.getTime());
  const to = input.to && input.to < today ? input.to : today;
  let from = input.from ?? addDays(to, -27);
  const earliest = [addDays(to, -(MAX_DAYS - 1)), todayIn(ctx.timezone, ctx.now.getTime() - historyDays(ctx) * DAY_MS)].sort().pop()!;
  const cappedFrom = from < earliest ? earliest : null;
  if (cappedFrom) from = cappedFrom;
  return { from, to, cappedFrom };
}

/** ISO weekday of a YYYY-MM-DD day, 1 = Monday. */
const isoWeekday = (day: string): number => ((new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7) + 1;

export async function sales(input: SalesInput, ctx: AssistantContext): Promise<SalesRowT[]> {
  const { from, to, cappedFrom } = period(input, ctx);
  const snap = await tenantRef(ctx).collection("revenue").where("date", ">=", from).where("date", "<=", to).limit(MAX_REVENUE_DAYS).get();
  const days = snap.docs.map((d) => d.data());
  const groups = new Map<string, { label: string; plates: number; amount: number; days: number }>();
  const bump = (key: string, label: string, plates: number, amount: number) => {
    const g = groups.get(key) ?? { label, plates: 0, amount: 0, days: 0 };
    g.plates += plates;
    g.amount += amount;
    g.days += 1;
    groups.set(key, g);
  };

  if (input.by === "dish") {
    const menu = await loadMenuItems(ctx);
    for (const d of days) {
      for (const s of Array.isArray(d.itemsSold) ? (d.itemsSold as Array<{ menuItemId?: unknown; qty?: unknown }>) : []) {
        if (typeof s.menuItemId !== "string" || typeof s.qty !== "number") continue;
        const name = menu.get(s.menuItemId)?.name ?? "?";
        bump(s.menuItemId, name, s.qty, 0);
      }
    }
  } else {
    const weekdays = new Intl.DateTimeFormat(ctx.locale, { weekday: "long", timeZone: "UTC" });
    for (const d of days) {
      if (typeof d.date !== "string") continue;
      const amount = num(d.amount) ?? 0;
      if (input.by === "weekday") {
        const wd = isoWeekday(d.date);
        bump(String(wd), weekdays.format(new Date(`${d.date}T12:00:00Z`)), 0, amount);
      } else {
        const monday = addDays(d.date, -(isoWeekday(d.date) - 1));
        bump(monday, monday, 0, amount);
      }
    }
  }

  const rows = [...groups.entries()].map(([key, g]) => ({
    key,
    label: g.label,
    plates: input.by === "dish" ? g.plates : null,
    sales: input.by === "dish" ? null : round2(g.amount),
    // Weekday: the average day, so a month with five Fridays does not win by count.
    avgPerDay: input.by === "weekday" ? round2(g.amount / g.days) : null,
  }));
  if (input.by === "dish") rows.sort((a, b) => (b.plates ?? 0) - (a.plates ?? 0));
  else if (input.by === "weekday") rows.sort((a, b) => Number(a.key) - Number(b.key));
  else rows.sort((a, b) => a.key.localeCompare(b.key));
  const out: SalesRowT[] = rows.slice(0, input.limit);
  if (out[0]) out[0] = { ...out[0], from, to, cappedFrom, salesDays: days.length };
  else out.push({ key: "", label: "", plates: null, sales: null, avgPerDay: null, from, to, cappedFrom, salesDays: 0 });
  return out;
}

// ── vendor prices for one ingredient ─────────────────────────────

/** The ingredient a name points at: exact (folded) name first, else the first that starts with it. */
async function findIngredient(ctx: AssistantContext, name: string) {
  const ingredients = await loadIngredients(ctx);
  const key = normalizeName(name);
  const all = [...ingredients.values()];
  return { ingredients, ing: all.find((i) => i.nameKey === key) ?? all.find((i) => i.nameKey.startsWith(key)) ?? null };
}

export interface VendorPricesInput {
  ingredient: string;
}

export async function vendorPrices(input: VendorPricesInput, ctx: AssistantContext): Promise<VendorPriceRowT[]> {
  const { ing } = await findIngredient(ctx, input.ingredient);
  if (!ing) return [];
  const since = todayIn(ctx.timezone, ctx.now.getTime() - Math.min(historyDays(ctx), 365) * DAY_MS);
  // Index: invoices (status, invoiceDate) — firestore.indexes.json.
  const snap = await tenantRef(ctx)
    .collection("invoices")
    .where("status", "==", "approved")
    .where("invoiceDate", ">=", since)
    .limit(MAX_INVOICES)
    .get();
  const byVendor = new Map<string, { vendor: string; last: number; lastDate: string; min: number; times: number; unit: string }>();
  for (const d of snap.docs) {
    const raw = d.data() as InvoiceDoc;
    // Purchases only: a delivery note has estimated prices, a credit memo is a refund, a bill is an expense.
    if (raw.docType !== "invoice" || raw.expenseTag || !raw.vendorName || !raw.invoiceDate) continue;
    const v = serializeInvoice(d.id, raw); // base-currency unit prices
    for (const l of v.lineItems) {
      if (l.ingredientId !== ing.id || !(l.unitPrice > 0)) continue;
      const key = vendorKey(raw.vendorName);
      const g = byVendor.get(key);
      if (!g) byVendor.set(key, { vendor: raw.vendorName, last: l.unitPrice, lastDate: raw.invoiceDate, min: l.unitPrice, times: 1, unit: l.unit });
      else {
        g.times += 1;
        g.min = Math.min(g.min, l.unitPrice);
        if (raw.invoiceDate > g.lastDate) Object.assign(g, { last: l.unitPrice, lastDate: raw.invoiceDate, unit: l.unit });
      }
    }
  }
  const rows = [...byVendor.entries()]
    .map(([key, g]) => ({ key, vendor: g.vendor, ingredient: ing.name, lastPrice: round2(g.last), lastDate: g.lastDate, lowestPrice: round2(g.min), unit: g.unit, deliveries: g.times }))
    .sort((a, b) => a.lastPrice - b.lastPrice);
  return rows.slice(0, 10);
}

// ── cost impact of a price move ──────────────────────────────────

export interface CostImpactInput {
  ingredient: string;
  changePct?: number | undefined;
  limit: number;
}

export async function costImpact(input: CostImpactInput, ctx: AssistantContext): Promise<CostImpactRowT[]> {
  const [{ ingredients, ing }, menu, { laborRatePerHour, tax }] = await Promise.all([
    findIngredient(ctx, input.ingredient),
    loadMenuItems(ctx),
    costingSettings(ctx),
  ]);
  if (!ing || ing.lastUnitPrice == null) return [];
  // What-if: the given %. Otherwise its last real move (prev → last).
  const whatIf = input.changePct !== undefined;
  if (!whatIf && (ing.prevUnitPrice == null || ing.prevUnitPrice === ing.lastUnitPrice)) return [];
  const before = whatIf ? ing.lastUnitPrice : ing.prevUnitPrice!;
  const after = whatIf ? ing.lastUnitPrice * (1 + input.changePct! / 100) : ing.lastUnitPrice;
  const priced = (price: number) => new Map([...ingredients].map(([id, i]) => [id, id === ing.id ? { ...i, lastUnitPrice: price } : i]));
  const at = { before: priced(before), after: priced(after) };

  const rows: CostImpactRowT[] = [];
  for (const item of menu.values()) {
    if (!item.active || !isDish(item)) continue;
    const a = plateCost(item, at.before, menu, laborRatePerHour);
    const b = plateCost(item, at.after, menu, laborRatePerHour);
    const delta = b.cost - a.cost;
    if (Math.abs(delta) < 0.005) continue; // the dish does not use it (not even through a prep)
    rows.push({
      id: item.id,
      name: item.name,
      price: item.price,
      costBefore: round2(a.cost),
      costAfter: round2(b.cost),
      marginBefore: round1(marginPct(item.price, a.cost, tax)),
      marginAfter: round1(marginPct(item.price, b.cost, tax)),
    });
  }
  rows.sort((x, y) => Math.abs(y.costAfter - y.costBefore) - Math.abs(x.costAfter - x.costBefore));
  const out = rows.slice(0, input.limit);
  if (out[0]) out[0] = { ...out[0], ingredient: ing.name, priceBefore: round2(before), priceAfter: round2(after), whatIf, dishesAffected: rows.length };
  return out;
}
