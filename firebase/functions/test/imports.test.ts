import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { contentHash } from "../src/dedupe";
import { fakeMailAdapter } from "../src/email/fake";
import { releaseDeferred } from "../src/imports";
import { normalizeName } from "../src/models";
import type { MailAccess } from "../src/email/types";
import {
  api,
  clearFirestore,
  clearStorage,
  get,
  makeOwner,
  makeUserToken,
  pollUntil,
  post,
  put,
  seedIngredient,
  seedInvoice,
  seedMember,
  setPlan,
  uniqueId,
  uniqueJpeg,
  upload,
  waitForStatus,
  type Owner,
} from "./helpers";
import { NO_PERMS } from "./pos-helpers";

// Batch import — "Import your documents" (docs/client-feedback-2026-11-plan.md
// #14, decision 4): POST /imports is the up-front pre-check (fingerprints,
// then the month's meter), documents go up through POST /invoices with
// X-Import-Id, a batch the meter can't hold is stored as "deferred" and
// released by releaseDeferred (the hourly importRelease). Duplicates —
// one fingerprint shared with email ingestion (src/dedupe.ts) — never
// spend a scan or reach OCR.

const db = () => getFirestore();
const month = () => new Date().toISOString().slice(0, 7);
const newOwner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
const sha = (b: Buffer) => contentHash(b);

const scanCount = async (rid: string): Promise<number> =>
  ((await db().doc(`restaurants/${rid}`).get()).get("scanCount") as number | undefined) ?? 0;
const setUsage = (rid: string, n: number) => db().doc(`restaurants/${rid}`).set({ scanPeriod: month(), scanCount: n }, { merge: true });
const invoiceCount = async (rid: string): Promise<number> => (await db().collection(`restaurants/${rid}/invoices`).count().get()).data().count;
const deferredCount = async (rid: string): Promise<number> =>
  ((await db().doc(`restaurants/${rid}`).get()).get("importDeferredCount") as number | undefined) ?? 0;
const batchDoc = async (rid: string, id: string) => (await db().doc(`restaurants/${rid}/imports/${id}`).get()).data()!;

/** One batch upload, the way the import page sends it. */
const sendFile = (o: Owner, batch: string, name: string, bytes: Buffer, fileHash?: string, extra: Record<string, string> = {}) =>
  upload(`/invoices`, o.token, bytes, undefined, {
    "X-Import-Id": batch,
    "X-File-Name": encodeURIComponent(name),
    ...(fileHash ? { "X-File-Hash": fileHash } : {}),
    ...extra,
  });

async function precheck(o: Owner, files: { name: string; hash?: string }[]) {
  const res = await post("/imports", o.token, { files });
  expect(res.status).toBe(201);
  return res.body as {
    id: string;
    files: number;
    needed: number;
    remaining: number;
    limit: number;
    fits: number;
    later: number;
    plan: string;
    upgradeTo: string | null;
    duplicates: { index: number; name: string; invoiceId: string | null }[];
  };
}

/** A member of `o`'s restaurant with these perms. */
async function memberToken(o: Owner, perms: Partial<typeof NO_PERMS>): Promise<string> {
  const uid = `m-${uniqueId()}`;
  const email = `${uid}@test.local`;
  await seedMember(o.rid, uid, { ...NO_PERMS, ...perms }, "member", email);
  return makeUserToken({ uid, email });
}

vi.setConfig({ testTimeout: 60_000 });

beforeEach(async () => {
  await clearFirestore();
});

describe("import routes: auth, tenancy, permissions", () => {
  it("is 401 without a token on every route", async () => {
    const o = await newOwner();
    const { id } = await precheck(o, [{ name: "a.jpg" }]);
    expect((await api("/imports", { method: "POST", body: { files: [{ name: "a.jpg" }] }, rid: o.rid })).status).toBe(401);
    expect((await api("/imports", { rid: o.rid })).status).toBe(401);
    expect((await api(`/imports/${id}`, { rid: o.rid })).status).toBe(401);
    expect((await api(`/imports/${id}`, { method: "PUT", body: { finished: true }, rid: o.rid })).status).toBe(401);
  });

  it("is 403 for a member without scan (create, update) or without scan and triage (read)", async () => {
    const o = await newOwner();
    const { id } = await precheck(o, [{ name: "a.jpg" }]);
    const triageOnly = await memberToken(o, { triage: "read" });
    expect((await post("/imports", triageOnly, { files: [{ name: "a.jpg" }] }, o.rid)).status).toBe(403);
    expect((await put(`/imports/${id}`, triageOnly, { finished: true }, o.rid)).status).toBe(403);
    // Triage may follow a batch's progress (the summary links there).
    expect((await get(`/imports/${id}`, triageOnly, o.rid)).status).toBe(200);
    const nothing = await memberToken(o, {});
    expect((await get("/imports", nothing, o.rid)).status).toBe(403);
    expect((await get(`/imports/${id}`, nothing, o.rid)).status).toBe(403);
    // A scanner without Triage still runs an import end to end.
    const scanner = await memberToken(o, { scan: true });
    expect((await post("/imports", scanner, { files: [{ name: "b.jpg" }] }, o.rid)).status).toBe(201);
    expect((await get(`/imports/${id}`, scanner, o.rid)).status).toBe(200);
  });

  it("never reaches another restaurant's batch — not to read it, update it or upload into it", async () => {
    const a = await newOwner();
    const b = await newOwner();
    const { id } = await precheck(b, [{ name: "b.jpg" }]);
    // A's active restaurant scopes every lookup whatever header is sent.
    expect((await get(`/imports/${id}`, a.token, b.rid)).status).toBe(404);
    expect((await get(`/imports/${id}`, a.token)).status).toBe(404);
    expect((await put(`/imports/${id}`, a.token, { finished: true })).status).toBe(404);
    const res = await sendFile(a, id, "b.jpg", uniqueJpeg());
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("import_not_found");
    expect(await invoiceCount(a.rid)).toBe(0);
    expect(await scanCount(a.rid)).toBe(0);
  });

  it("validates the pre-check and refuses uploads into a finished batch", async () => {
    const o = await newOwner();
    expect((await post("/imports", o.token, { files: [] })).status).toBe(400);
    expect((await post("/imports", o.token, { files: [{ name: "a.jpg", hash: "not-a-hash" }] })).status).toBe(400);
    const { id } = await precheck(o, [{ name: "a.jpg" }]);
    expect((await put(`/imports/${id}`, o.token, { finished: true })).status).toBe(200);
    const res = await sendFile(o, id, "a.jpg", uniqueJpeg());
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("import_finished");
  });
});

describe("import: the happy path", () => {
  it("imports through the scanner's upload, tags each document, and the list survives a reload", async () => {
    const o = await newOwner();
    await setPlan(o.rid, "pro");
    const files = [0, 1, 2].map((i) => ({ name: `2025/marzo/factura-${i}.jpg`, bytes: uniqueJpeg() }));
    const pre = await precheck(o, files.map((f) => ({ name: f.name, hash: sha(f.bytes) })));
    expect(pre).toMatchObject({ files: 3, needed: 3, remaining: 500, limit: 500, fits: 3, later: 0, plan: "pro", upgradeTo: "max", duplicates: [] });

    const ids: string[] = [];
    for (const f of files) {
      const res = await sendFile(o, pre.id, f.name, f.bytes, sha(f.bytes));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: "processing", batchId: pre.id, fileName: f.name });
      ids.push(res.body.id);
    }
    // A failed file the client could not open is recorded for the list.
    expect((await put(`/imports/${pre.id}`, o.token, { failed: [{ name: "roto.pdf", reason: "unreadable" }] })).status).toBe(200);
    for (const id of ids) await waitForStatus(o.token, id);

    const view = await get(`/imports/${pre.id}`, o.token);
    expect(view.status).toBe(200);
    expect(view.body.rows.map((r: { name: string }) => r.name)).toEqual(files.map((f) => f.name));
    expect(view.body.failedFiles).toEqual([{ name: "roto.pdf", reason: "unreadable" }]);
    expect(view.body.summary.reading).toBe(0);
    expect(view.body.summary.files).toBe(3);
    expect(view.body.summary.failed).toBeGreaterThanOrEqual(1);
    expect(await scanCount(o.rid)).toBe(3);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ imported: 3, deferred: 0, duplicates: 0, failed: 1 });

    const list = await get("/imports", o.token);
    expect(list.body.map((b: { id: string }) => b.id)).toEqual([pre.id]);
  });

  it("a multi-page document (a PDF's pages) is one row with its page count", async () => {
    const o = await newOwner();
    const pdf = uniqueJpeg(); // stands in for the picked PDF's bytes
    const pre = await precheck(o, [{ name: "albaran.pdf", hash: sha(pdf) }]);
    const first = await sendFile(o, pre.id, "albaran.pdf", uniqueJpeg(), sha(pdf), { "X-More-Pages": "1" });
    expect(first.status).toBe(201);
    expect((await upload(`/invoices/${first.body.id}/pages`, o.token, uniqueJpeg())).status).toBe(201);
    expect((await put(`/invoices/${first.body.id}/complete`, o.token)).status).toBe(200);
    await waitForStatus(o.token, first.body.id);
    const view = await get(`/imports/${pre.id}`, o.token);
    expect(view.body.rows).toEqual([expect.objectContaining({ name: "albaran.pdf", pages: 2 })]);
    expect(await scanCount(o.rid)).toBe(1); // pages are quota-free
  });
});

describe("import: the quota pre-check on Free, and the partial import", () => {
  it("says up front what fits, stores the rest as deferred without reading it, and releases it after an upgrade", async () => {
    const o = await newOwner();
    await setUsage(o.rid, 20); // Free is 25: 5 left
    const files = Array.from({ length: 8 }, (_, i) => ({ name: `ticket-${i}.jpg`, bytes: uniqueJpeg() }));
    const pre = await precheck(o, files.map((f) => ({ name: f.name, hash: sha(f.bytes) })));
    expect(pre).toMatchObject({ files: 8, needed: 8, remaining: 5, limit: 25, fits: 5, later: 3, plan: "free", upgradeTo: "pro" });
    // The pre-check spends nothing.
    expect(await scanCount(o.rid)).toBe(20);

    const sent = [];
    for (const f of files) {
      const res = await sendFile(o, pre.id, f.name, f.bytes, sha(f.bytes));
      expect(res.status).toBe(201); // never a 402 mid-batch
      sent.push(res.body as { id: string; status: string });
    }
    expect(sent.map((s) => s.status)).toEqual([...Array(5).fill("processing"), ...Array(3).fill("deferred")]);
    expect(await scanCount(o.rid)).toBe(25);
    for (const s of sent.slice(0, 5)) await waitForStatus(o.token, s.id);
    // Deferred documents are not read: no OCR, no thumbnail, not in Triage.
    await new Promise((r) => setTimeout(r, 1500));
    for (const s of sent.slice(5)) {
      const doc = (await db().doc(`restaurants/${o.rid}/invoices/${s.id}`).get()).data()!;
      expect(doc).toMatchObject({ status: "deferred", lineItems: [], pagesPending: false });
      expect(doc.thumbReady).toBeUndefined();
    }
    // Reprocess never reads a deferred document (it only unsticks an abandoned capture).
    const rp = await api(`/invoices/${sent[5].id}/reprocess`, { token: o.token, method: "POST" });
    expect(rp.status).toBe(200);
    expect(rp.body.status).toBe("deferred");
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ imported: 5, deferred: 3 });
    expect(await deferredCount(o.rid)).toBe(3);
    // Outside a batch the meter still refuses with the paywall.
    expect((await upload("/invoices", o.token, uniqueJpeg())).status).toBe(402);

    // The hourly release: the meter is full, so they wait.
    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 0, waiting: 1 });
    expect((await get(`/imports/${pre.id}`, o.token)).body.summary.deferred).toBe(3);

    // The upgrade makes room: the next release reads them, one scan each.
    await setPlan(o.rid, "pro");
    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 3, waiting: 0 });
    for (const s of sent.slice(5)) {
      const doc = await waitForStatus(o.token, s.id);
      expect(["needs_review", "failed"]).toContain(doc.status);
    }
    expect(await scanCount(o.rid)).toBe(28);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ imported: 8, deferred: 0 });
    // Nothing left: the restaurant leaves the release's list.
    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 0, waiting: 0 });
    expect(await deferredCount(o.rid)).toBe(0);
  });

  it("a new month's meter releases what waited", async () => {
    const o = await newOwner();
    await setUsage(o.rid, 25);
    const bytes = uniqueJpeg();
    const pre = await precheck(o, [{ name: "a.jpg", hash: sha(bytes) }]);
    expect(pre).toMatchObject({ fits: 0, later: 1, remaining: 0, months: 1, over: 0 });
    const res = await sendFile(o, pre.id, "a.jpg", bytes, sha(bytes));
    expect(res.body.status).toBe("deferred");
    // The month turns over: the meter is a different period now.
    await db().doc(`restaurants/${o.rid}`).set({ scanPeriod: "2000-01" }, { merge: true });
    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 1, waiting: 0 });
    await waitForStatus(o.token, res.body.id);
    expect(await scanCount(o.rid)).toBe(1);
  });
});

describe("import: the deferred queue", () => {
  it("the release leaves 20 % of each month to the owner's own scans", async () => {
    const o = await newOwner();
    await setUsage(o.rid, 25);
    const files = [0, 1, 2].map((i) => ({ name: `r-${i}.jpg`, bytes: uniqueJpeg() }));
    const pre = await precheck(o, files.map((f) => ({ name: f.name, hash: sha(f.bytes) })));
    for (const f of files) expect((await sendFile(o, pre.id, f.name, f.bytes, sha(f.bytes))).body.status).toBe("deferred");
    // 19 scanned this month already: Free's release ceiling is 20 of 25.
    await setUsage(o.rid, 19);
    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 1, waiting: 1 });
    expect(await scanCount(o.rid)).toBe(20);
    // The owner's own scans still have their 5.
    expect((await upload("/invoices", o.token, uniqueJpeg())).status).toBe(201);
  });

  it("caps the queue at one month of scans: the pre-check and the upload say upgrade", async () => {
    const o = await newOwner();
    await setUsage(o.rid, 25);
    const files = Array.from({ length: 27 }, (_, i) => ({ name: `c-${i}.jpg`, bytes: uniqueJpeg() }));
    const pre = await precheck(o, files.map((f) => ({ name: f.name, hash: sha(f.bytes) })));
    // 25 wait (read over 2 months at 20 a month), 2 don't fit anywhere.
    expect(pre).toMatchObject({ needed: 27, fits: 0, later: 25, over: 2, months: 2, upgradeTo: "pro" });
    for (const f of files.slice(0, 25)) expect((await sendFile(o, pre.id, f.name, f.bytes, sha(f.bytes))).status).toBe(201);
    const refused = await sendFile(o, pre.id, files[25].name, files[25].bytes, sha(files[25].bytes));
    expect(refused.status).toBe(402);
    expect(refused.body).toMatchObject({ error: "import_deferred_cap", upgradeTo: "pro" });
    expect(await deferredCount(o.rid)).toBe(25);
    expect(await invoiceCount(o.rid)).toBe(25);
  });

  it("refuses uploads beyond the files the batch declared", async () => {
    const o = await newOwner();
    const pre = await precheck(o, [{ name: "a.jpg" }, { name: "b.jpg" }]);
    expect((await sendFile(o, pre.id, "a.jpg", uniqueJpeg())).status).toBe(201);
    expect((await sendFile(o, pre.id, "b.jpg", uniqueJpeg())).status).toBe(201);
    const third = await sendFile(o, pre.id, "c.jpg", uniqueJpeg());
    expect(third.status).toBe(409);
    expect(third.body.error).toBe("import_full");
    expect(await scanCount(o.rid)).toBe(2);
    expect(await invoiceCount(o.rid)).toBe(2);
  });

  it("a deferred document can't be approved, can be dismissed (out of the queue, nothing spent) and restored", async () => {
    const o = await newOwner();
    await setUsage(o.rid, 25);
    const pre = await precheck(o, [{ name: "a.jpg" }]);
    const res = await sendFile(o, pre.id, "a.jpg", uniqueJpeg());
    expect(res.body.status).toBe("deferred");
    const id = res.body.id as string;
    const approve = await put(`/invoices/${id}/approve`, o.token, {
      vendorName: "X",
      invoiceDate: "2026-01-01",
      lineItems: [{ name: "Tomate", qty: 1, unit: "kg", unitPrice: 2, total: 2 }],
    });
    expect(approve.status).toBe(409);
    expect((await put(`/invoices/${id}/expense`, o.token, { tag: "Luz" })).status).toBe(409);

    const off = await put(`/invoices/${id}/discard`, o.token, { discarded: true });
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ status: "discarded", wasDeferred: true });
    expect(await deferredCount(o.rid)).toBe(0);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ deferred: 0 });
    expect(await scanCount(o.rid)).toBe(25);
    // A dismissed one is never released.
    await db().doc(`restaurants/${o.rid}`).set({ scanPeriod: "2000-01" }, { merge: true });
    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 0, waiting: 0 });

    const back = await put(`/invoices/${id}/discard`, o.token, { discarded: false });
    expect(back.status).toBe(200);
    expect(back.body.status).toBe("deferred");
    expect(await deferredCount(o.rid)).toBe(1);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ deferred: 1 });
  });

  it("a deferred multi-page document: /complete doesn't read it, the release reads every page", async () => {
    const o = await newOwner();
    await setUsage(o.rid, 25);
    const pre = await precheck(o, [{ name: "albaran.pdf" }]);
    const first = await sendFile(o, pre.id, "albaran.pdf", uniqueJpeg(), undefined, { "X-More-Pages": "1" });
    expect(first.body).toMatchObject({ status: "deferred", pagesPending: true });
    // Still uploading: the release leaves it alone.
    await db().doc(`restaurants/${o.rid}`).set({ scanPeriod: "2000-01" }, { merge: true });
    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 0, waiting: 0 });
    expect((await upload(`/invoices/${first.body.id}/pages`, o.token, uniqueJpeg())).status).toBe(201);
    const done = await put(`/invoices/${first.body.id}/complete`, o.token);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ status: "deferred", pagesPending: false, lineItems: [] });

    expect(await releaseDeferred({ rid: o.rid })).toEqual({ released: 1, waiting: 0 });
    const read = await waitForStatus(o.token, first.body.id);
    expect(["needs_review", "failed"]).toContain(read.status);
    expect(read.imagePaths).toHaveLength(2);
    expect(await scanCount(o.rid)).toBe(1);
  });

  it("two releases racing read a document exactly once and charge one scan", async () => {
    const o = await newOwner();
    await setUsage(o.rid, 25);
    const pre = await precheck(o, [{ name: "a.jpg" }]);
    const res = await sendFile(o, pre.id, "a.jpg", uniqueJpeg());
    expect(res.body.status).toBe("deferred");
    await db().doc(`restaurants/${o.rid}`).set({ scanPeriod: "2000-01" }, { merge: true });
    const [r1, r2] = await Promise.all([releaseDeferred({ rid: o.rid }), releaseDeferred({ rid: o.rid })]);
    expect(r1.released + r2.released).toBe(1);
    expect(await scanCount(o.rid)).toBe(1);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ imported: 1, deferred: 0 });
    expect(await deferredCount(o.rid)).toBe(0);
  });

  it("shares each tick fairly between restaurants", async () => {
    const owners = [await newOwner(), await newOwner()];
    for (const o of owners) {
      await setUsage(o.rid, 25);
      const pre = await precheck(o, [{ name: "a.jpg" }, { name: "b.jpg" }]);
      for (const n of ["a.jpg", "b.jpg"]) expect((await sendFile(o, pre.id, n, uniqueJpeg())).body.status).toBe("deferred");
      await db().doc(`restaurants/${o.rid}`).set({ scanPeriod: "2000-01" }, { merge: true });
    }
    // One tick of 2: one each, never both from the first restaurant.
    expect(await releaseDeferred({ maxDocs: 2 })).toEqual({ released: 2, waiting: 0 });
    for (const o of owners) expect(await deferredCount(o.rid)).toBe(1);
  });
});

describe("import: duplicates spend no scan and reach no OCR", () => {
  it("the pre-check names files already in the restaurant and repeats inside the batch", async () => {
    const o = await newOwner();
    const scanned = uniqueJpeg();
    // Picked in the scanner earlier: the scanner sends the file's fingerprint too.
    const first = await upload("/invoices", o.token, uniqueJpeg(), undefined, { "X-File-Hash": sha(scanned) });
    expect(first.status).toBe(201);
    const fresh = uniqueJpeg();
    const pre = await precheck(o, [
      { name: "ya-escaneada.jpg", hash: sha(scanned) },
      { name: "nueva.jpg", hash: sha(fresh) },
      { name: "copia/nueva.jpg", hash: sha(fresh) },
      { name: "sin-huella.jpg" },
    ]);
    expect(pre.duplicates).toEqual([
      { index: 0, name: "ya-escaneada.jpg", invoiceId: first.body.id },
      { index: 2, name: "copia/nueva.jpg", invoiceId: null },
    ]);
    expect(pre).toMatchObject({ needed: 2, fits: 2, later: 0 });
    expect((await get(`/imports/${pre.id}`, o.token)).body.duplicateFiles).toHaveLength(2);
  });

  it("an upload of a file another document holds is refused before the meter: no document, no scan", async () => {
    const o = await newOwner();
    const bytes = uniqueJpeg();
    const earlier = await precheck(o, [{ name: "a.jpg", hash: sha(bytes) }]);
    expect((await sendFile(o, earlier.id, "a.jpg", bytes, sha(bytes))).status).toBe(201);
    const before = await scanCount(o.rid);
    const pre = await precheck(o, [{ name: "a-otra-vez.jpg" }, { name: "a-3.jpg" }]);
    // Same file in a later batch — by its fingerprint even though the page bytes differ…
    const again = await sendFile(o, pre.id, "a-otra-vez.jpg", uniqueJpeg(), sha(bytes));
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("duplicate_image");
    // …and by the page bytes alone, with no fingerprint at all.
    expect((await sendFile(o, pre.id, "a-3.jpg", bytes)).status).toBe(409);
    expect(await scanCount(o.rid)).toBe(before);
    expect(await invoiceCount(o.rid)).toBe(1);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ duplicates: 2, imported: 0 });
  });

  it("re-sending a file into its own batch (a lost response) is the same document, not a duplicate", async () => {
    const o = await newOwner();
    const bytes = uniqueJpeg();
    const pre = await precheck(o, [{ name: "a.jpg", hash: sha(bytes) }]);
    const first = await sendFile(o, pre.id, "a.jpg", bytes, sha(bytes));
    expect(first.status).toBe(201);
    const retry = await sendFile(o, pre.id, "a.jpg", bytes, sha(bytes));
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    expect(await scanCount(o.rid)).toBe(1);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ imported: 1, duplicates: 0 });
  });

  it("PUT /imports counts each failed file once", async () => {
    const o = await newOwner();
    const pre = await precheck(o, [{ name: "a.pdf" }, { name: "b.pdf" }]);
    const failed = [{ name: "a.pdf", reason: "unreadable" }];
    expect((await put(`/imports/${pre.id}`, o.token, { failed })).status).toBe(200);
    const res = await put(`/imports/${pre.id}`, o.token, { failed: [...failed, { name: "b.pdf", reason: "upload" }] });
    expect(res.status).toBe(200);
    expect(res.body.summary.failed).toBe(2);
    expect(res.body.failedFiles).toHaveLength(2);
    expect((await put(`/imports/${pre.id}`, o.token, { failed: [{ name: "c.pdf", reason: "nope" }] })).status).toBe(400);
  });

  it("the ?ids= poll reads only the rows asked for, and only from this batch", async () => {
    const o = await newOwner();
    const pre = await precheck(o, [{ name: "a.jpg" }, { name: "b.jpg" }]);
    const a = await sendFile(o, pre.id, "a.jpg", uniqueJpeg());
    await sendFile(o, pre.id, "b.jpg", uniqueJpeg());
    const outside = await upload("/invoices", o.token, uniqueJpeg());
    const res = await get(`/imports/${pre.id}?ids=${a.body.id},${outside.body.id}`, o.token);
    expect(res.status).toBe(200);
    expect(res.body.rows.map((r: { id: string }) => r.id)).toEqual([a.body.id]);
    expect(res.body.summary.reading).toBeNull();
  });
});

describe("import ↔ email: one fingerprint for both paths", () => {
  const CONN = "gmail_fake-inbox";
  const inbox = () => db().doc(`emailConnections/${CONN}`);
  // Message 002 of the fake inbox: FV-2026-0931.pdf, a digital PDF.
  const MSG = "fake-msg-002";
  const emailedPdf = () => fakeMailAdapter.getAttachment({} as MailAccess, MSG, `${MSG}-att-0`);

  async function connect(o: Owner): Promise<void> {
    const { body } = await api<{ url: string }>("/email/gmail/connect", { token: o.token, method: "POST" });
    const landed = new URL((await fetch(new URL(body.url), { redirect: "manual" })).headers.get("location") ?? "");
    const done = await api("/email/oauth", {
      token: o.token,
      method: "POST",
      body: { state: landed.searchParams.get("state"), code: landed.searchParams.get("code") },
    });
    expect(done.body.result).toBe("connected");
  }
  async function drain(o: Owner): Promise<void> {
    for (let i = 0; i < 6 && (await inbox().get()).get("ingestPending") !== false; i += 1) {
      expect((await api(`/email/inboxes/${CONN}/sync`, { token: o.token, method: "POST" })).status).toBe(200);
    }
    expect((await inbox().get()).get("ingestPending")).toBe(false);
  }
  const emailedFrom = async (o: Owner, messageId: string) =>
    (await get<{ id: string; source?: string; email?: { messageId: string } }[]>("/invoices", o.token)).body.filter(
      (i) => i.source === "email" && i.email?.messageId === messageId,
    );

  it("an invoice that came by email is a duplicate in a later dump — caught at the pre-check and at upload", async () => {
    const o = await newOwner();
    await connect(o);
    await drain(o);
    const [emailed] = await emailedFrom(o, MSG);
    expect(emailed).toBeDefined();
    const before = await scanCount(o.rid);

    const pdf = await emailedPdf();
    const pre = await precheck(o, [{ name: "FV-2026-0931.pdf", hash: sha(pdf) }]);
    expect(pre.duplicates).toEqual([{ index: 0, name: "FV-2026-0931.pdf", invoiceId: emailed.id }]);
    expect(pre.needed).toBe(0);
    // A client that uploads anyway (the rendered page) is refused by the fingerprint.
    const res = await sendFile(o, pre.id, "FV-2026-0931.pdf", uniqueJpeg(), sha(pdf));
    expect(res.status).toBe(409);
    expect(res.body.id).toBe(emailed.id);
    expect(await scanCount(o.rid)).toBe(before);
  });

  it("a file imported first is not ingested again when it arrives by email — no document, no scan", async () => {
    const o = await newOwner();
    const pdf = await emailedPdf();
    const pre = await precheck(o, [{ name: "FV-2026-0931.pdf", hash: sha(pdf) }]);
    const imported = await sendFile(o, pre.id, "FV-2026-0931.pdf", uniqueJpeg(), sha(pdf));
    expect(imported.status).toBe(201);
    expect(await scanCount(o.rid)).toBe(1);

    await connect(o);
    await drain(o);
    expect(await emailedFrom(o, MSG)).toEqual([]);
    // The fake inbox normally spends 6 scans (email-ingest.test.ts); 002 was skipped.
    expect(await scanCount(o.rid)).toBe(1 + 5);
    const rec = (await db().doc(`restaurants/${o.rid}/emailIngests/${CONN}_${MSG}`).get()).data()!;
    expect(rec.verdict).toBe("ingested");
    expect(rec.invoiceIds ?? []).toEqual([]);
    // The emailed copies it did create carry their attachment's fingerprint.
    const other = (await emailedFrom(o, "fake-msg-005"))[0];
    expect((await db().doc(`restaurants/${o.rid}/invoices/${other.id}`).get()).get("imageHashes")).toHaveLength(1);
  });
});

describe("backlog approval: an older invoice never overwrites a newer price", () => {
  const approve = (o: Owner, id: string, date: string, unitPrice: number) =>
    put(`/invoices/${id}/approve`, o.token, {
      vendorName: "Frescos",
      invoiceDate: date,
      lineItems: [{ name: "Tomate pera", qty: 10, unit: "kg", unitPrice, total: unitPrice * 10 }],
    });
  const tomato = async (rid: string) =>
    (await db().collection(`restaurants/${rid}/ingredients`).where("nameKey", "==", normalizeName("Tomate pera")).get()).docs[0].data();

  it("approving October after November adds the stock but keeps November's price", async () => {
    const o = await newOwner();
    const nov = await seedInvoice(o.rid);
    const oct = await seedInvoice(o.rid);
    expect((await approve(o, nov.id, "2026-11-02", 2.4)).status).toBe(200);
    expect(await tomato(o.rid)).toMatchObject({ lastUnitPrice: 2.4, lastPriceDate: "2026-11-02", theoreticalQty: 10 });
    expect((await approve(o, oct.id, "2026-10-05", 1.9)).status).toBe(200);
    expect(await tomato(o.rid)).toMatchObject({ lastUnitPrice: 2.4, prevUnitPrice: null, lastPriceDate: "2026-11-02", theoreticalQty: 20 });
    // A newer one still moves it forward, with the previous price kept for the alert.
    const dec = await seedInvoice(o.rid);
    expect((await approve(o, dec.id, "2026-12-01", 2.6)).status).toBe(200);
    expect(await tomato(o.rid)).toMatchObject({ lastUnitPrice: 2.6, prevUnitPrice: 2.4, lastPriceDate: "2026-12-01" });
  });

  it("a price with no document date (typed by hand, or older data) is rolled as before", async () => {
    const o = await newOwner();
    await seedIngredient(o.rid, { name: "Tomate pera", lastUnitPrice: 3, lastPriceAt: Date.now() });
    const old = await seedInvoice(o.rid);
    expect((await approve(o, old.id, "2025-01-10", 1.5)).status).toBe(200);
    expect(await tomato(o.rid)).toMatchObject({ lastUnitPrice: 1.5, prevUnitPrice: 3, lastPriceDate: "2025-01-10" });
  });
});

describe("import: a document dump of ~150 mixed files", () => {
  // The committed dummy samples (NEVER docs/samples/real — client data).
  // 16 photos (receipts, an albarán, a menu, a non-document photo),
  // multiplied to 150 files with distinct bytes (a unique trailer after
  // the JPEG's end marker), every 10th a two-page document, 10 of them
  // repeats of earlier files.
  const SAMPLES = fileURLToPath(new URL("../../../docs/samples/dummy/", import.meta.url));

  it("imports with correct counts, and the repeats never reach the meter", async () => {
    await clearStorage();
    const o = await newOwner();
    await setPlan(o.rid, "pro");
    const samples = readdirSync(SAMPLES)
      .filter((f) => f.endsWith(".jpg"))
      .map((f) => readFileSync(SAMPLES + f));
    expect(samples.length).toBeGreaterThanOrEqual(10);
    const UNIQUE = 140;
    const files = Array.from({ length: UNIQUE }, (_, i) => ({
      name: `dump/${String(i).padStart(3, "0")}.jpg`,
      bytes: Buffer.concat([samples[i % samples.length], Buffer.from(`teremu-import-${i}-${uniqueId()}`)]),
      pages: i % 10 === 9 ? 2 : 1,
    }));
    // 10 repeats of earlier files (renamed copies, as a messy folder has).
    const repeats = Array.from({ length: 10 }, (_, k) => ({ ...files[k * 7], name: `dump/copias/${k}.jpg` }));
    const all = [...files, ...repeats];

    const pre = await precheck(o, all.map((f) => ({ name: f.name, hash: sha(f.bytes) })));
    expect(pre).toMatchObject({ files: 150, needed: 140, fits: 140, later: 0 });
    expect(pre.duplicates).toHaveLength(10);
    expect(pre.duplicates.every((d) => d.invoiceId === null)).toBe(true);

    // The client sends what the pre-check did not call a duplicate, three at a time.
    const dupIdx = new Set(pre.duplicates.map((d) => d.index));
    const queue = all.filter((_, i) => !dupIdx.has(i));
    const ids: string[] = [];
    const lane = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        const res = await sendFile(o, pre.id, f.name, f.bytes, sha(f.bytes), f.pages > 1 ? { "X-More-Pages": "1" } : {});
        expect(res.status, f.name).toBe(201);
        if (f.pages > 1) {
          expect((await upload(`/invoices/${res.body.id}/pages`, o.token, uniqueJpeg())).status).toBe(201);
          expect((await put(`/invoices/${res.body.id}/complete`, o.token)).status).toBe(200);
        }
        ids.push(res.body.id);
      }
    };
    await Promise.all([lane(), lane(), lane()]);
    expect(ids).toHaveLength(140);

    // A second pass over the same dump (the owner drops it again): all 150 are duplicates.
    const again = await precheck(o, all.map((f) => ({ name: f.name, hash: sha(f.bytes) })));
    expect(again).toMatchObject({ needed: 0, fits: 0 });
    expect(again.duplicates).toHaveLength(150);

    const settled = await pollUntil(
      () => get(`/imports/${pre.id}`, o.token),
      (r) => r.status === 200 && r.body.summary.reading === 0,
      { timeoutMs: 240_000, intervalMs: 2000 },
    );
    const { summary, rows } = settled.body;
    expect(rows).toHaveLength(140);
    expect(rows.filter((r: { pages: number }) => r.pages === 2)).toHaveLength(14);
    expect(summary).toMatchObject({ files: 150, duplicates: 10, reading: 0, deferred: 0 });
    // Every document was read: in Triage (clean or flagged) or failed (the mock can refuse a photo).
    expect(summary.ready + summary.review + summary.failed + summary.approved).toBe(140);
    expect(await scanCount(o.rid)).toBe(140);
    expect(await invoiceCount(o.rid)).toBe(140);
    expect(await batchDoc(o.rid, pre.id)).toMatchObject({ files: 150, imported: 140, duplicates: 10, deferred: 0 });
  }, 300_000);
});
