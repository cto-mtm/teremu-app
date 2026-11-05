/**
 * Windowed lists page with `?paged=1` → `{ items, nextAfter }` and
 * `?after=<order value>_<id>` (docs/client-feedback-2026-11-plan.md #9):
 * the chart range tabs' Year needs more than one 500-doc page for a busy
 * Pro, so the app follows the cursor (app/src/lib/windowFetch.ts). The
 * cursor must neither skip nor repeat a document — ties on the ordered
 * field included — must not depend on the cursor doc still existing, must
 * be rejected when malformed, and must never widen what the caller may
 * read: the same perms and the same plan history cap as the first page.
 */
import { describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { todayIn } from "@teremu/shared";
import { col, get, makeOwner, makeUserToken, seedExpense, seedInvoice, seedMember, setPlan, uniqueId } from "./helpers";

const DAY_MS = 86_400_000;
const owner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const ids = (body: { id: string }[]) => body.map((d) => d.id);
type Page = { items: { id: string; createdAt?: number; date?: string; vendorName?: string }[]; nextAfter: string | null };
const NO_LISTS = { scan: true, triage: "none", menu: "edit", pantry: "edit", finance: "none", vendors: "none", integrations: "none" } as const;

async function member(rid: string): Promise<string> {
  const uid = `member-${uniqueId()}`;
  await seedMember(rid, uid, NO_LISTS);
  return makeUserToken({ uid, email: `${uid}@example.com` });
}

const addRevenue = (rid: string, date: string, amount: number) =>
  col(rid, "revenue").add({ date, amount, itemsSold: [], createdAt: Date.now() });

describe("GET /invoices — list paging", () => {
  it("401 without a token; 403 for a member who may read no invoices, cursor or not", async () => {
    const o = await owner();
    const inv = await seedInvoice(o.rid);
    const after = `${inv.createdAt}_${inv.id}`;
    expect((await get(`/invoices?days=365&paged=1&after=${after}`)).status).toBe(401);
    const token = await member(o.rid);
    expect((await get(`/invoices?days=365&paged=1&after=${after}`, token, o.rid)).status).toBe(403);
  });

  it("keeps the bare array without ?paged=1, and answers { items, nextAfter: null } on a last page", async () => {
    const o = await owner();
    const a = await seedInvoice(o.rid);
    const bare = await get<{ id: string }[]>("/invoices?days=30", o.token);
    expect(ids(bare.body)).toEqual([a.id]);
    const paged = await get<Page>("/invoices?days=30&paged=1", o.token);
    expect(ids(paged.body.items)).toEqual([a.id]);
    expect(paged.body.nextAfter).toBeNull();
  });

  it("a full page hands out <createdAt>_<id> of its last doc, and following it ends the list with no skip or repeat", async () => {
    const o = await owner();
    await setPlan(o.rid, "pro");
    const now = Date.now();
    // 501 docs, written raw (the factory validates one at a time): two
    // share each createdAt, so the id breaks ties across the page edge.
    const db = getFirestore();
    for (let chunk = 0; chunk < 2; chunk++) {
      const batch = db.batch();
      for (let i = chunk * 260; i < Math.min(501, (chunk + 1) * 260); i++) {
        batch.set(col(o.rid, "invoices").doc(), {
          status: "approved", docType: "invoice", vendorName: `V${i}`, invoiceDate: null, imagePath: "x.jpg",
          lineItems: [], total: 1, warnings: [], expenseTag: null, error: null, approvedAt: null,
          createdAt: now - Math.floor(i / 2) * 60_000,
        });
      }
      await batch.commit();
    }
    const first = await get<Page>("/invoices?days=30&paged=1", o.token);
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(500);
    const last = first.body.items[499];
    expect(first.body.nextAfter).toBe(`${last.createdAt}_${last.id}`);
    const second = await get<Page>(`/invoices?days=30&paged=1&after=${encodeURIComponent(first.body.nextAfter!)}`, o.token);
    expect(second.status).toBe(200);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.nextAfter).toBeNull();
    const all = new Set([...ids(first.body.items), ...ids(second.body.items)]);
    expect(all.size).toBe(501);
  });

  it("continues after a cursor whose doc was deleted, from where it stood", async () => {
    const o = await owner();
    const now = Date.now();
    const a = await seedInvoice(o.rid, { vendorName: "A", createdAt: now - 1 * DAY_MS });
    const b = await seedInvoice(o.rid, { vendorName: "B", createdAt: now - 2 * DAY_MS });
    const c = await seedInvoice(o.rid, { vendorName: "C", createdAt: now - 3 * DAY_MS });
    await col(o.rid, "invoices").doc(a.id).delete();
    const rest = await get<Page>(`/invoices?days=30&paged=1&after=${a.createdAt}_${a.id}`, o.token);
    expect(ids(rest.body.items)).toEqual([b.id, c.id]);
  });

  it("a cursor older than the window returns nothing; the plan cap holds on later pages", async () => {
    const o = await owner(); // free: 90 days
    const now = Date.now();
    const recent = await seedInvoice(o.rid, { vendorName: "Recent", createdAt: now - 10 * DAY_MS });
    await seedInvoice(o.rid, { vendorName: "Ancient", createdAt: now - 200 * DAY_MS });
    const next = await get<Page>(`/invoices?days=3650&paged=1&after=${recent.createdAt}_${recent.id}`, o.token);
    expect(next.status).toBe(200);
    expect(next.body.items).toEqual([]);
    const old = await get<Page>(`/invoices?days=30&paged=1&after=${now - 100 * DAY_MS}_${recent.id}`, o.token);
    expect(old.body.items).toEqual([]);
  });

  it("400 on a malformed cursor", async () => {
    const o = await owner();
    const now = Date.now();
    for (const junk of [".", "..", "abc", "_x", `${now}_`, `${now}_..`, `${now}_a/b`, "2026-11-01_abc", `${now}x_abc`]) {
      const r = await get(`/invoices?days=30&paged=1&after=${encodeURIComponent(junk)}`, o.token);
      expect(r.status, junk).toBe(400);
    }
  });
});

describe("GET /revenue — list paging", () => {
  it("401 without a token; 403 for a member without finance", async () => {
    const o = await owner();
    expect((await get("/revenue?days=30&paged=1&after=2026-11-01_abc")).status).toBe(401);
    const token = await member(o.rid);
    expect((await get("/revenue?days=30&paged=1&after=2026-11-01_abc", token, o.rid)).status).toBe(403);
  });

  it("pages through entries sharing one date without skipping any; a day cursor only", async () => {
    const o = await owner();
    const date = todayIn("UTC");
    for (let i = 0; i < 4; i++) await addRevenue(o.rid, date, 100 + i);
    const all = await get<Page>("/revenue?days=30&paged=1", o.token);
    expect(all.status).toBe(200);
    expect(all.body.items).toHaveLength(4);
    expect(all.body.nextAfter).toBeNull();
    const cursor = `${date}_${all.body.items[1].id}`;
    const after = await get<Page>(`/revenue?days=30&paged=1&after=${cursor}`, o.token);
    expect(ids(after.body.items)).toEqual(ids(all.body.items).slice(2));
    expect((await get(`/revenue?days=30&paged=1&after=${Date.now()}_${all.body.items[1].id}`, o.token)).status).toBe(400);
  });

  it("cuts the window on the restaurant's calendar day, not UTC's", async () => {
    const o = await owner();
    // UTC+14: from 10:00 UTC on, its date is a day ahead of UTC's.
    await getFirestore().collection("restaurants").doc(o.rid).set({ timezone: "Pacific/Kiritimati" }, { merge: true });
    const cutoff = todayIn("Pacific/Kiritimati", Date.now() - DAY_MS);
    const dayBefore = new Date(Date.parse(cutoff + "T00:00:00Z") - DAY_MS).toISOString().slice(0, 10);
    await addRevenue(o.rid, cutoff, 10);
    await addRevenue(o.rid, dayBefore, 20);
    const res = await get<Page>("/revenue?days=1&paged=1", o.token);
    expect(res.status).toBe(200);
    expect(res.body.items.map((r) => r.date)).toEqual([cutoff]);
  });
});

describe("GET /expenses — list paging", () => {
  it("401 without a token; 403 for a member without finance or vendors", async () => {
    const o = await owner();
    expect((await get("/expenses?days=30&paged=1")).status).toBe(401);
    const token = await member(o.rid);
    expect((await get("/expenses?days=30&paged=1&after=2026-11-01_x", token, o.rid)).status).toBe(403);
  });

  it("pages through bills sharing one date without skipping any", async () => {
    const o = await owner();
    await setPlan(o.rid, "pro");
    const date = new Date().toISOString().slice(0, 10);
    for (let i = 0; i < 4; i++) await seedExpense(o.rid, { date, tag: `T${i}`, amount: i + 1 });
    const all = await get<Page>("/expenses?days=30&paged=1", o.token);
    expect(all.body.items).toHaveLength(4);
    const after = await get<Page>(`/expenses?days=30&paged=1&after=${date}_${all.body.items[1].id}`, o.token);
    expect(ids(after.body.items)).toEqual(ids(all.body.items).slice(2));
  });
});
