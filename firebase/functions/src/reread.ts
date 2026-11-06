import { getFirestore } from "firebase-admin/firestore";
import { hasTaxBlock } from "@teremu/shared";
import type { InvoiceDoc } from "./models.js";
import { readAgain, restCol, storedPages, type ExtractionOutcome } from "./pipeline.js";

/**
 * Re-read the documents still waiting in Triage that were read before the
 * purchase-tax pipeline (docs/client-feedback-2026-11-plan.md #7), so they
 * get the totals block, per-line tax rates and the vendor tax id before a
 * person approves them. Run once after the deploy that shipped it, by
 * scripts/reread-pending.ts (docs/deploy-runbook.md); the logic lives here
 * so the integration suite drives the same code against the emulators.
 *
 * Every document goes through the pipeline's own `readAgain` (what
 * POST /invoices/:id/reprocess calls) in its re-read mode: one model call,
 * no scan charged, and the old draft stays exactly as it was unless the new
 * read is reviewable and the document is still eligible when it is written.
 */

/** Why a document is left alone; null = it is re-read. */
export type RereadSkip =
  /** Approved, discarded, deferred, processing or failed (incl. a routed bank statement). */
  | "status"
  /** Already carries a totals block. */
  | "has_totals_block"
  /** Read by the current pipeline: it always writes `vendorTaxId` (null
   * when none was printed); the one before it never did. This is also
   * what makes a re-run skip what an earlier run re-read. */
  | "current_pipeline"
  /** A person acted on it before approval: reconciled it to an invoice or
   * marked it handled (delivery notes), or recorded how it was paid. */
  | "edited"
  /** A multi-page capture still open. */
  | "capture_open"
  /** No stored pages or text (an emailed document never stored). */
  | "nothing_to_read";

export function rereadSkip(doc: InvoiceDoc): RereadSkip | null {
  if (doc.status !== "needs_review") return "status";
  if (hasTaxBlock(doc)) return "has_totals_block";
  if (doc.vendorTaxId !== undefined) return "current_pipeline";
  if (doc.reconInvoiceId != null || doc.reconHandled === true || doc.reconGap != null || doc.payment != null) return "edited";
  if (doc.pagesPending) return "capture_open";
  if (!storedPages(doc).length && !doc.email?.textPath) return "nothing_to_read";
  return null;
}

export interface RereadCandidate {
  rid: string;
  id: string;
  createdAt: number;
  invoiceDate: string | null;
  pages: number;
}

export interface RereadPlan {
  restaurants: { rid: string; name: string | null; candidates: RereadCandidate[] }[];
  /** Pending (needs_review) documents left alone, by reason. */
  skipped: Partial<Record<RereadSkip, number>>;
}

/**
 * The documents a run would re-read, per restaurant, oldest scan first.
 * Only `needs_review` documents are read at all; `limit` caps the total.
 */
export async function planRereads(opts: { restaurant?: string; limit?: number } = {}): Promise<RereadPlan> {
  const db = getFirestore();
  const restaurants = opts.restaurant
    ? [await db.collection("restaurants").doc(opts.restaurant).get()]
    : (await db.collection("restaurants").select("name").get()).docs;
  const plan: RereadPlan = { restaurants: [], skipped: {} };
  let left = opts.limit ?? Infinity;
  for (const restaurant of restaurants) {
    const rid = restaurant.id;
    // One restaurant at a time, a collection (not collection-group) query:
    // the automatic single-field index serves it.
    const snap = await restCol(rid, "invoices").where("status", "==", "needs_review").get();
    const candidates: RereadCandidate[] = [];
    for (const d of snap.docs) {
      const doc = d.data() as InvoiceDoc;
      const skip = rereadSkip(doc);
      if (skip) plan.skipped[skip] = (plan.skipped[skip] ?? 0) + 1;
      else candidates.push({ rid, id: d.id, createdAt: doc.createdAt, invoiceDate: doc.invoiceDate, pages: storedPages(doc).length });
    }
    candidates.sort((a, b) => a.createdAt - b.createdAt);
    const taken = candidates.slice(0, Math.max(0, left));
    left -= taken.length;
    if (taken.length) plan.restaurants.push({ rid, name: (restaurant.get("name") as string | undefined) ?? null, candidates: taken });
  }
  return plan;
}

/** How one document's re-read ended: the pipeline's outcome, or skipped
 * because it stopped being eligible before the model was called. */
export type RereadResult = ExtractionOutcome | `skipped:${RereadSkip}` | "skipped:gone";

/**
 * Re-read one document if it is still eligible. The pipeline re-checks
 * eligibility inside the transaction that writes the new read
 * (`changed` = someone approved or edited it while the model was reading).
 */
export async function rereadOne(rid: string, id: string): Promise<RereadResult> {
  const snap = await restCol(rid, "invoices").doc(id).get();
  if (!snap.exists) return "skipped:gone";
  const inv = snap.data() as InvoiceDoc;
  const skip = rereadSkip(inv);
  if (skip) return `skipped:${skip}`;
  return readAgain(rid, id, inv, (current) => rereadSkip(current) === null);
}

/**
 * Run the plan with at most `concurrency` model calls in flight, each new
 * one started at least `delayMs` after the previous, so a backlog never
 * spikes the model quota. Reports every document as it finishes.
 */
export async function runRereads(
  candidates: RereadCandidate[],
  opts: { concurrency: number; delayMs: number; onResult?: (c: RereadCandidate, r: RereadResult) => void },
): Promise<Map<RereadResult, number>> {
  const counts = new Map<RereadResult, number>();
  let next = 0;
  let lastStart = 0;
  const worker = async () => {
    while (next < candidates.length) {
      const c = candidates[next++]!;
      const wait = lastStart + opts.delayMs - Date.now();
      lastStart = Date.now() + Math.max(0, wait);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      let result: RereadResult;
      try {
        result = await rereadOne(c.rid, c.id);
      } catch {
        // rereadOne's own reads failing (the pipeline reports its errors as "error").
        result = "error";
      }
      counts.set(result, (counts.get(result) ?? 0) + 1);
      opts.onResult?.(c, result);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, opts.concurrency) }, worker));
  return counts;
}
