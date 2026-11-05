import { getFirestore } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { logger } from "firebase-functions/v2";
import { downscaleJpeg } from "./images.js";
import type { InvoiceDoc } from "./models.js";

/**
 * Triage thumbnails (docs/client-feedback-2026-11-plan.md #10): a small
 * JPEG of a document's FIRST page, so the list can show which invoice is
 * which without pulling the 1600px page.
 *
 * One helper for every path: the pipeline calls `storeThumb` with the page
 * it already holds (camera, app PDF, share target, email vision), email
 * ingestion calls it for text-layer PDFs (they skip the image pipeline),
 * and `GET /invoices/:id/thumb` calls `thumbFor`, which generates on first
 * miss — the lazy backfill for documents older than this feature.
 *
 * Best effort everywhere: a thumbnail failure is logged, never thrown, so
 * it can never fail an ingestion.
 */

/** Long edge in px — the card shows it at 48px, so 240 covers 3x DPR with room. */
const THUMB_EDGE = 240;
/** @napi-rs/canvas JPEG quality (0-100): about 10 KB at 240px. */
const THUMB_QUALITY = 70;

/** One level below receipts/{rid}/ — the Storage trigger never matches it,
 * and the workspace/demo prefix deletes (`receipts/{rid}/`) remove it. */
export const thumbPath = (rid: string, invoiceId: string): string => `receipts/${rid}/${invoiceId}/thumb.jpg`;

/** Every page of a document, in order (pre-multi-page docs: imagePath alone). */
const pagesOf = (inv: InvoiceDoc): string[] =>
  (inv.imagePaths ?? (inv.imagePath ? [inv.imagePath] : [])).filter(Boolean);

/** Downscale a page image to the thumbnail JPEG. Throws on an unreadable image. */
export const renderThumb = (page: Buffer): Promise<Buffer> => downscaleJpeg(page, THUMB_EDGE, THUMB_QUALITY);

/**
 * Render + store the thumbnail from the document's first page and flag the
 * doc `thumbReady: true`. A page that won't decode flags `thumbReady: false`
 * instead, so GET /thumb answers 404 without re-reading it on every request.
 * Returns the JPEG, or null on any failure (logged, never thrown).
 */
export async function storeThumb(rid: string, invoiceId: string, firstPage: Buffer): Promise<Buffer | null> {
  const doc = getFirestore().doc(`restaurants/${rid}/invoices/${invoiceId}`);
  try {
    let thumb: Buffer;
    try {
      thumb = await renderThumb(firstPage);
    } catch (err) {
      logger.warn("thumbnail: page does not decode (ingestion continues)", { rid, invoiceId, err: String(err) });
      await doc.update({ thumbReady: false });
      return null;
    }
    await getStorage().bucket().file(thumbPath(rid, invoiceId)).save(thumb, { contentType: "image/jpeg" });
    await doc.update({ thumbReady: true });
    return thumb;
  } catch (err) {
    logger.warn("thumbnail failed (ingestion continues)", { rid, invoiceId, err: String(err) });
    return null;
  }
}

/**
 * The thumbnail for GET /invoices/:id/thumb: the stored one, or — first
 * miss on a document from before thumbnails, or one whose ingest-time
 * render failed — generated now from page 1. Null = nothing to show (a
 * text-only email invoice, or no readable page): the card keeps its icon.
 */
export async function thumbFor(rid: string, invoiceId: string, inv: InvoiceDoc): Promise<Buffer | null> {
  const pages = pagesOf(inv);
  // No page image (a body invoice), or page 1 is known not to decode.
  if (pages.length === 0 || inv.thumbReady === false) return null;
  const bucket = getStorage().bucket();
  try {
    const [thumb] = await bucket.file(thumbPath(rid, invoiceId)).download();
    return thumb;
  } catch (err) {
    if ((err as { code?: number }).code !== 404) throw err;
  }
  let first: Buffer;
  try {
    [first] = await bucket.file(pages[0]).download();
  } catch (err) {
    // A doc whose page never landed (or was cleaned up): no thumbnail.
    if ((err as { code?: number }).code === 404) return null;
    throw err;
  }
  return storeThumb(rid, invoiceId, first);
}
