import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { addDays, todayIn } from "@teremu/shared";
import {
  clearFirestore,
  assistantTurn as turn,
  makeOwner,
  makeUserToken,
  post,
  seedIngredient,
  seedInvoice,
  seedMember,
  seedMenuItem,
  setPlan,
  uniqueId,
} from "./helpers";

beforeEach(async () => {
  await clearFirestore();
});

/**
 * The assistant's second batch of rows (docs/assistant-refinement-plan.md
 * §2) through the real emulated `api` and the scripted model
 * (src/assistant/script.ts; the prompts are its keys): what each returns
 * from seeded data, that another restaurant's data never shows, the
 * permission a row needs, and that a proposal is exactly what its existing
 * endpoint accepts. Fictional suppliers only.
 */

const owner = async () => {
  const o = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
  await setPlan(o.rid, "pro");
  return o;
};

const NONE = { scan: false, triage: "none", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none" } as const;
async function memberOf(rid: string, perms: Partial<Record<keyof typeof NONE, unknown>>) {
  const uid = `member-${uniqueId()}`;
  await seedMember(rid, uid, { ...NONE, ...perms } as never);
  return makeUserToken({ uid, email: `${uid}@example.com` });
}

const revenue = (rid: string, date: string, amount: number, itemsSold: Array<{ menuItemId: string; qty: number }> = []) =>
  getFirestore().collection(`restaurants/${rid}/revenue`).add({ date, amount, itemsSold, source: "manual", createdAt: Date.now() });

describe("getSales", () => {
  it("ranks dishes by plates and averages weekdays — this restaurant's sales only", async () => {
    const o = await owner();
    const today = todayIn(null);
    const a = await seedMenuItem(o.rid, { name: "Croquetas", price: 9, active: true });
    const b = await seedMenuItem(o.rid, { name: "Tortilla", price: 8, active: true });
    await revenue(o.rid, today, 300, [{ menuItemId: a.id, qty: 10 }, { menuItemId: b.id, qty: 4 }]);
    await revenue(o.rid, addDays(today, -1), 200, [{ menuItemId: b.id, qty: 3 }]);
    const other = await owner();
    await revenue(other.rid, today, 9999, [{ menuItemId: a.id, qty: 500 }]);

    const t = await turn(o.token, o.rid, "¿Que plato se vende mas?");
    expect(t.errors).toEqual([]);
    expect(t.toolCalls[0]?.toolName).toBe("getSales");
    const rows = t.toolOutputs[0] as Array<{ label: string; plates: number; salesDays?: number }>;
    expect(rows.map((r) => [r.label, r.plates])).toEqual([["Croquetas", 10], ["Tortilla", 7]]);
    expect(rows[0]?.salesDays).toBe(2);

    const w = await turn(o.token, o.rid, "¿Cual es mi mejor dia?");
    const days = w.toolOutputs[0] as Array<{ avgPerDay: number | null }>;
    expect(days).toHaveLength(2);
    expect(days.map((d) => d.avgPerDay).sort()).toEqual([200, 300]);
  });

  it("needs finance: a cook without it gets no sales", async () => {
    const o = await owner();
    await revenue(o.rid, todayIn(null), 300);
    const cook = await memberOf(o.rid, { menu: "edit", pantry: "edit" });
    const t = await turn(cook, o.rid, "¿Que plato se vende mas?");
    expect(t.toolOutputs).toEqual([]);
  });
});

describe("compareVendors and getCostImpact", () => {
  it("lists what each vendor charged for an ingredient, cheapest last price first", async () => {
    const o = await owner();
    const tomato = await seedIngredient(o.rid, { name: "Tomate", nameKey: "tomate", unit: "kg", lastUnitPrice: 3, prevUnitPrice: 2 });
    const line = (unitPrice: number) => [{ name: "Tomate pera", qty: 5, unit: "kg" as const, unitPrice, total: unitPrice * 5, ingredientId: tomato.id }];
    await seedInvoice(o.rid, { status: "approved", vendorName: "Huerta Ficticia", invoiceDate: "2026-10-01", lineItems: line(2.4) });
    await seedInvoice(o.rid, { status: "approved", vendorName: "Huerta Ficticia", invoiceDate: "2026-10-20", lineItems: line(2.8) });
    await seedInvoice(o.rid, { status: "approved", vendorName: "Mercado Inventado", invoiceDate: "2026-10-15", lineItems: line(2.5) });
    // Not a purchase price: a pending scan and a delivery note.
    await seedInvoice(o.rid, { status: "needs_review", vendorName: "Otro", invoiceDate: "2026-10-21", lineItems: line(1) });
    await seedInvoice(o.rid, { status: "approved", docType: "delivery_note", vendorName: "Otro", invoiceDate: "2026-10-21", lineItems: line(1) });

    const t = await turn(o.token, o.rid, "¿Quien me vende mas barato el tomate?");
    expect(t.toolCalls[0]?.toolName).toBe("compareVendors");
    const rows = t.toolOutputs[0] as Array<{ vendor: string; lastPrice: number; lowestPrice: number; deliveries: number }>;
    expect(rows).toEqual([
      expect.objectContaining({ vendor: "Mercado Inventado", lastPrice: 2.5, lowestPrice: 2.5, deliveries: 1 }),
      expect.objectContaining({ vendor: "Huerta Ficticia", lastPrice: 2.8, lowestPrice: 2.4, deliveries: 2 }),
    ]);
  });

  it("shows how a what-if price rise moves each dish's cost and margin", async () => {
    const o = await owner();
    const tomato = await seedIngredient(o.rid, { name: "Tomate", nameKey: "tomate", unit: "kg", lastUnitPrice: 3, prevUnitPrice: 2 });
    await seedMenuItem(o.rid, { name: "Salmorejo", price: 10, targetMarginPct: 70, active: true, recipe: [{ ingredientId: tomato.id, qty: 1, unit: "kg" }] });
    await seedMenuItem(o.rid, { name: "Pan", price: 2, active: true, recipe: [] });

    const t = await turn(o.token, o.rid, "¿Y si el tomate sube un 10 %?");
    expect(t.toolCalls[0]?.toolName).toBe("getCostImpact");
    const rows = t.toolOutputs[0] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1); // the dish without tomato is untouched
    expect(rows[0]).toMatchObject({ name: "Salmorejo", costBefore: 3, costAfter: 3.3, priceBefore: 3, priceAfter: 3.3, whatIf: true, dishesAffected: 1 });
    expect(rows[0]?.marginAfter as number).toBeLessThan(rows[0]?.marginBefore as number);
  });
});

describe("getTriageQueue, getPosStatus, getBankStatus", () => {
  it("lists only this restaurant's documents waiting for review", async () => {
    const o = await owner();
    await seedInvoice(o.rid, { status: "needs_review", vendorName: "Pendiente Uno" });
    await seedInvoice(o.rid, { status: "approved", vendorName: "Ya aprobada" });
    const other = await owner();
    await seedInvoice(other.rid, { status: "needs_review", vendorName: "De otro" });

    const t = await turn(o.token, o.rid, "¿Que tengo por revisar?");
    expect(t.toolCalls[0]?.toolName).toBe("getTriageQueue");
    expect((t.toolOutputs[0] as Array<{ vendorName: string }>).map((r) => r.vendorName)).toEqual(["Pendiente Uno"]);
  });

  it("says the POS is not connected yet, and needs integrations access", async () => {
    const o = await owner();
    const t = await turn(o.token, o.rid, "¿Como va el TPV?");
    expect(t.toolCalls[0]?.toolName).toBe("getPosStatus");
    const rows = t.toolOutputs[0] as Array<{ provider: string; status: string; toConfirm: number }>;
    expect(rows.find((r) => r.provider === "square")).toMatchObject({ status: "not_connected", toConfirm: 0 });

    const cook = await memberOf(o.rid, { menu: "edit" });
    expect((await turn(cook, o.rid, "¿Como va el TPV?")).toolOutputs).toEqual([]);
  });

  it("returns nothing for the bank until there is an account, and needs finance", async () => {
    const o = await owner();
    const t = await turn(o.token, o.rid, "¿Como va el banco?");
    expect(t.toolCalls[0]?.toolName).toBe("getBankStatus");
    expect(t.errors).toEqual([]);
    expect(t.toolOutputs[0]).toEqual([]);

    const cook = await memberOf(o.rid, { pantry: "edit" });
    expect((await turn(cook, o.rid, "¿Como va el banco?")).toolOutputs).toEqual([]);
  });
});

describe("proposeRevenue and proposeExpense", () => {
  it("draft without writing, and the draft is exactly what the existing endpoint accepts", async () => {
    const o = await owner();
    const sales = await turn(o.token, o.rid, "Apunta ventas de ayer");
    expect(sales.toolCalls).toEqual([{ toolName: "proposeRevenue", input: { date: "2026-11-01", amount: 850 } }]);
    expect((await getFirestore().collection(`restaurants/${o.rid}/revenue`).get()).empty).toBe(true);
    // The card's confirm: the input, verbatim, to POST /revenue (a day with no dishes).
    const saved = await post<{ id: string; itemsSold: unknown[] }>("/revenue", o.token, sales.toolCalls[0]!.input);
    expect(saved.status).toBe(201);
    expect(saved.body.itemsSold).toEqual([]);

    const expense = await turn(o.token, o.rid, "Apunta un gasto de luz");
    expect(expense.toolCalls[0]).toEqual({ toolName: "proposeExpense", input: { date: "2026-11-01", amount: 120, tag: "Luz" } });
    expect((await post("/expenses", o.token, expense.toolCalls[0]!.input)).status).toBe(201);
  });

  it("are not offered to a member who cannot log money", async () => {
    const o = await owner();
    const reader = await memberOf(o.rid, { finance: "read" });
    const t = await turn(reader, o.rid, "Apunta ventas de ayer");
    expect(t.toolCalls.map((c) => c.toolName)).not.toContain("proposeRevenue");
  });
});
