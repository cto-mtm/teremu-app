import { beforeEach, describe, expect, it } from "vitest";
import { getStorage } from "firebase-admin/storage";
import type { InvoiceDoc } from "../src/models";
import { thumbPath } from "../src/thumbs";
import {
  api,
  clearFirestore,
  clearStorage,
  col,
  FAKE_JPEG,
  FUNCTIONS_BASE,
  get,
  makeOwner,
  makeUserToken,
  pollUntil,
  post,
  seedInvoice,
  seedMember,
  uniqueId,
  upload,
  waitForStatus,
} from "./helpers";

// GET /invoices/:id/thumb — the Triage card's first-page thumbnail
// (docs/client-feedback-2026-11-plan.md #10). The email paths (vision,
// text-layer, body → 404) are asserted in email-ingest.test.ts.

beforeEach(async () => {
  await clearFirestore();
  await clearStorage();
});

/** A real, decodable JPEG (the suite's FAKE_JPEG is only a header). */
async function realJpeg(width = 900, height = 1600): Promise<Buffer> {
  const { createCanvas } = await import("@napi-rs/canvas");
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#f4efe6";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#222";
  ctx.fillRect(60, 80, width - 120, 40);
  // Unique bytes per call: POST /invoices dedups identical uploads.
  ctx.fillRect(60, 200, 10 + Math.floor(Math.random() * 500), 20);
  return canvas.encode("jpeg", 80);
}

async function jpegSize(bytes: Buffer): Promise<{ width: number; height: number }> {
  const { loadImage } = await import("@napi-rs/canvas");
  const img = await loadImage(bytes);
  return { width: img.width, height: img.height };
}

const newOwner = () => makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });

describe("GET /invoices/:id/thumb", () => {
  it("is 401 without a token", async () => {
    const owner = await newOwner();
    const inv = await seedInvoice(owner.rid);
    expect((await api(`/invoices/${inv.id}/thumb`)).status).toBe(401);
  });

  it("never serves another restaurant's thumbnail", async () => {
    const a = await newOwner();
    const b = await newOwner();
    const inv = await seedInvoice(b.rid);
    // A's own active restaurant scopes the lookup whatever header is sent,
    // so B's invoice simply does not exist for A (as in tenancy.test.ts).
    expect((await get(`/invoices/${inv.id}/thumb`, a.token, b.rid)).status).toBe(404);
    // A's own restaurant scope: B's invoice id does not exist in it.
    expect((await get(`/invoices/${inv.id}/thumb`, a.token)).status).toBe(404);
  });

  it("is 403 for a member without Triage access", async () => {
    const owner = await newOwner();
    const inv = await seedInvoice(owner.rid);
    const uid = `scanner-${uniqueId()}`;
    const email = `${uid}@example.com`;
    const token = await makeUserToken({ uid, email });
    await seedMember(owner.rid, uid, { triage: "none", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none", scan: true }, "member", email);
    expect((await get(`/invoices/${inv.id}/thumb`, token, owner.rid)).status).toBe(403);
  });

  it("a scan gets its thumbnail at ingest: 240px long edge, private cache", async () => {
    const owner = await newOwner();
    const created = await upload<{ id: string } & InvoiceDoc>("/invoices", owner.token, await realJpeg());
    expect(created.status).toBe(201);
    const id = created.body.id;

    const doc = await pollUntil(
      async () => (await col(owner.rid, "invoices").doc(id).get()).data() as InvoiceDoc,
      (d) => d.thumbReady === true,
    );
    expect(doc.thumbReady).toBe(true);
    const [stored] = await getStorage().bucket().file(thumbPath(owner.rid, id)).exists();
    expect(stored).toBe(true);

    const thumb = await get<Buffer>(`/invoices/${id}/thumb`, owner.token);
    expect(thumb.status).toBe(200);
    expect(Buffer.isBuffer(thumb.body)).toBe(true);
    expect(await jpegSize(thumb.body)).toEqual({ width: 135, height: 240 });
    // Same headers as the full image route: private, never a shared cache.
    const raw = await fetch(`${FUNCTIONS_BASE}/api/invoices/${id}/thumb`, { headers: { Authorization: `Bearer ${owner.token}` } });
    expect(raw.headers.get("content-type")).toBe("image/jpeg");
    expect(raw.headers.get("cache-control")).toBe("private, max-age=3600");
    // The card's GET /invoices carries the flag.
    const list = await get<({ id: string } & InvoiceDoc)[]>("/invoices", owner.token);
    expect(list.body.find((i) => i.id === id)?.thumbReady).toBe(true);
  });

  it("an older document without a thumbnail gets one on first request", async () => {
    const owner = await newOwner();
    // Nested like a multi-page page: a top-level receipts/{rid}/{x}.jpg
    // would fire the Storage trigger, which renders its own thumbnail.
    const imagePath = `receipts/${owner.rid}/${uniqueId()}/p1.jpg`;
    await getStorage().bucket().file(imagePath).save(await realJpeg(1600, 1000), { contentType: "image/jpeg" });
    const inv = await seedInvoice(owner.rid, { imagePath });
    expect(inv.thumbReady).toBeUndefined();

    const thumb = await get<Buffer>(`/invoices/${inv.id}/thumb`, owner.token);
    expect(thumb.status).toBe(200);
    expect(await jpegSize(thumb.body)).toEqual({ width: 240, height: 150 });
    // Generated once: stored and flagged, so the next request just reads it.
    expect((await col(owner.rid, "invoices").doc(inv.id).get()).get("thumbReady")).toBe(true);
    const [stored] = await getStorage().bucket().file(thumbPath(owner.rid, inv.id)).exists();
    expect(stored).toBe(true);
    expect((await get(`/invoices/${inv.id}/thumb`, owner.token)).status).toBe(200);
  });

  it("is 404 for a text-only document (no page image), and for a page that never landed", async () => {
    const owner = await newOwner();
    const body = await seedInvoice(owner.rid, { imagePath: "", imagePaths: [], source: "email", extraction: "body" });
    expect((await get(`/invoices/${body.id}/thumb`, owner.token)).status).toBe(404);
    const missing = await seedInvoice(owner.rid, { imagePath: `receipts/${owner.rid}/gone.jpg` });
    expect((await get(`/invoices/${missing.id}/thumb`, owner.token)).status).toBe(404);
    expect((await get(`/invoices/does-not-exist/thumb`, owner.token)).status).toBe(404);
  });

  it("an undecodable image never fails ingestion — it is marked, and /thumb is a 404", async () => {
    const owner = await newOwner();
    const created = await upload<{ id: string } & InvoiceDoc>("/invoices", owner.token, FAKE_JPEG);
    await waitForStatus(owner.token, created.body.id, "needs_review");
    const doc = await pollUntil(
      async () => (await col(owner.rid, "invoices").doc(created.body.id).get()).data() as InvoiceDoc,
      (d) => d.thumbReady !== undefined,
    );
    expect(doc.thumbReady).toBe(false);
    expect((await get(`/invoices/${created.body.id}/thumb`, owner.token)).status).toBe(404);
    const [stored] = await getStorage().bucket().file(thumbPath(owner.rid, created.body.id)).exists();
    expect(stored).toBe(false);
  });

  it("a reprocess keeps the thumbnail and does not render it again", async () => {
    const owner = await newOwner();
    const created = await upload<{ id: string } & InvoiceDoc>("/invoices", owner.token, await realJpeg());
    const id = created.body.id;
    await pollUntil(
      async () => (await col(owner.rid, "invoices").doc(id).get()).data() as InvoiceDoc,
      (d) => d.thumbReady === true && d.status !== "processing",
    );
    // Remove the stored file: a reprocess that rendered again would put it back.
    await getStorage().bucket().file(thumbPath(owner.rid, id)).delete();
    const again = await post<InvoiceDoc>(`/invoices/${id}/reprocess`, owner.token);
    expect(again.status).toBe(200);
    expect(again.body.thumbReady).toBe(true);
    const [stored] = await getStorage().bucket().file(thumbPath(owner.rid, id)).exists();
    expect(stored).toBe(false);
  });
});
