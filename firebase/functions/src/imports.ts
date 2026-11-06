import { FieldValue, getFirestore, type DocumentReference, type Query } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { knownHashes } from "./dedupe.js";
import { MAX_IMPORT_FILES, type ImportDoc, type InvoiceDoc } from "./models.js";
import { processInvoiceImage, restCol } from "./pipeline.js";
import { CONSUME_SCAN_ATTEMPTS, monthKey, PLAN_LIMITS, planOf, planRose, upgradeFrom, type Plan, type PlanInfo } from "./plan.js";

/**
 * Batch import — "Import your documents" (docs/client-feedback-2026-11-plan.md
 * #14, decision 4: batch documents ARE scans, no new plan field).
 *
 *   1. POST /imports (`createImport`) — the pre-check, once, before any
 *      upload: fingerprints first (dedupe.ts, shared with the scanner and
 *      email ingestion), then the month's meter and the deferred queue's
 *      room. Creates the batch doc (`restaurants/{rid}/imports/{id}`).
 *   2. POST /invoices with `X-Import-Id` — the scanner's own upload. Each
 *      document takes a slot (`reserveUpload`, one transaction over the
 *      batch and the meter): read now (one scan), or stored as "deferred"
 *      when the meter is full, or refused — the batch is full (no more
 *      documents than it declared), or the deferred queue is (402).
 *   3. `releaseDeferred` (hourly `importRelease`, and right after a plan
 *      upgrade) reads deferred documents oldest first.
 *
 * The deferred queue, per restaurant (`importDeferredCount` on the
 * restaurant doc, kept in the same transactions as the documents):
 *   - holds at most one month of the plan's scans (DEFERRED_CAP_MONTHS) —
 *     beyond that the pre-check and the upload say "upgrade";
 *   - is released at most up to RELEASE_SHARE of each month's meter, so
 *     the owner's own scans always keep the rest (20 %): Free reads 20 a
 *     month from the queue and keeps 5, Pro 400 / 100, Max 1200 / 300;
 *   - can be dismissed document by document (Triage's discard route).
 */

export const importsCol = (rid: string) => restCol(rid, "imports");

/** The deferred queue holds at most this many months of the plan's scans. */
export const DEFERRED_CAP_MONTHS = 1;
/** Share of each month's meter the release may use; the rest is the owner's. */
export const RELEASE_SHARE = 0.8;
export const deferredCap = (limit: number): number => Math.floor(limit * DEFERRED_CAP_MONTHS);
export const releaseCeiling = (limit: number): number => Math.floor(limit * RELEASE_SHARE);

export interface PrecheckDuplicate {
  /** Index into the declared files. */
  index: number;
  name: string;
  /** The invoice that already holds this file; null = an earlier file in the same batch. */
  invoiceId: string | null;
}

export interface Precheck {
  id: string;
  files: number;
  duplicates: PrecheckDuplicate[];
  /** Documents the batch will create (files − duplicates). */
  needed: number;
  /** Scans left this month before the batch. */
  remaining: number;
  limit: number;
  /** Read now. */
  fits: number;
  /** Stored as deferred, read in the coming months. */
  later: number;
  /** Months the deferred queue (with what already waits) takes to read. */
  months: number;
  /** Don't fit at all (the deferred queue is full): only an upgrade brings them. */
  over: number;
  plan: Plan;
  upgradeTo: Plan | null;
}

const deferredCount = (snap: FirebaseFirestore.DocumentSnapshot): number =>
  Math.max(0, (snap.get("importDeferredCount") as number | undefined) ?? 0);

/** The pre-check: fingerprints first (no meter, no OCR), then the meter. */
export async function createImport(
  rid: string,
  uid: string,
  files: { name: string; hash?: string }[],
  plan: PlanInfo,
): Promise<Precheck> {
  const [known, rest] = await Promise.all([
    knownHashes(rid, files.flatMap((f) => (f.hash ? [f.hash] : []))),
    getFirestore().collection("restaurants").doc(rid).get(),
  ]);
  const seen = new Set<string>();
  const duplicates: PrecheckDuplicate[] = [];
  files.forEach((f, index) => {
    if (!f.hash) return;
    if (known.has(f.hash)) duplicates.push({ index, name: f.name, invoiceId: known.get(f.hash)! });
    else if (seen.has(f.hash)) duplicates.push({ index, name: f.name, invoiceId: null });
    else seen.add(f.hash);
  });
  const limit = plan.limits.scans;
  const needed = files.length - duplicates.length;
  const remaining = Math.max(0, limit - plan.scanCount);
  const fits = Math.min(needed, remaining);
  const waiting = deferredCount(rest);
  const later = Math.min(needed - fits, Math.max(0, deferredCap(limit) - waiting));
  const ref = importsCol(rid).doc();
  const doc: ImportDoc = {
    createdAt: Date.now(),
    createdBy: uid,
    status: "open",
    files: files.length,
    needed,
    imported: 0,
    deferred: 0,
    duplicates: duplicates.length,
    failed: 0,
    // A repeat of a payslip keeps no file name (#16: payroll file names
    // often carry a person's name). The pre-check answer below still
    // names it — the client sent it and shows it once.
    duplicateFiles: await (async () => {
      const kept = duplicates.slice(0, MAX_IMPORT_FILES);
      const slips = await payslipIds(rid, kept.flatMap((d) => (d.invoiceId ? [d.invoiceId] : [])));
      return kept.map((d) => ({ name: d.invoiceId && slips.has(d.invoiceId) ? "" : d.name, invoiceId: d.invoiceId }));
    })(),
    failedFiles: [],
  };
  await ref.set(doc);
  return {
    id: ref.id,
    files: files.length,
    duplicates,
    needed,
    remaining,
    limit,
    fits,
    later,
    months: later > 0 ? Math.ceil((waiting + later) / Math.max(1, releaseCeiling(limit))) : 0,
    over: needed - fits - later,
    plan: plan.plan,
    upgradeTo: upgradeFrom(plan.plan),
  };
}

/** The batch, or null. Its id comes from a header or a path: callers validate its shape. */
export async function loadImport(rid: string, id: string): Promise<ImportDoc | null> {
  const snap = await importsCol(rid).doc(id).get();
  return snap.exists ? (snap.data() as ImportDoc) : null;
}

export type Reservation = "imported" | "deferred" | "not_found" | "finished" | "full" | "deferred_cap";

/**
 * One batch upload's slot, atomically with the meter (POST /invoices):
 * "imported" spent a scan; "deferred" took a place in the deferred queue;
 * the rest refuse — the batch is gone or finished, it already holds every
 * document it declared, or the deferred queue is full.
 */
export async function reserveUpload(rid: string, id: string): Promise<Reservation> {
  const db = getFirestore();
  const restRef = db.collection("restaurants").doc(rid);
  const batchRef = importsCol(rid).doc(id);
  return db.runTransaction(async (tx) => {
    const [rest, batchSnap] = await Promise.all([tx.get(restRef), tx.get(batchRef)]);
    if (!batchSnap.exists) return "not_found";
    const batch = batchSnap.data() as ImportDoc;
    if (batch.status !== "open") return "finished";
    if (batch.imported + batch.deferred >= (batch.needed ?? batch.files)) return "full";
    const limit = PLAN_LIMITS[planOf(rest.get("plan"))].scans;
    const period = monthKey(rest.get("timezone"));
    const count = rest.get("scanPeriod") === period ? ((rest.get("scanCount") as number) ?? 0) : 0;
    if (count < limit) {
      tx.set(restRef, { scanPeriod: period, scanCount: count + 1 }, { merge: true });
      tx.update(batchRef, { imported: FieldValue.increment(1) });
      return "imported";
    }
    if (deferredCount(rest) >= deferredCap(limit)) return "deferred_cap";
    tx.set(restRef, { importDeferredCount: deferredCount(rest) + 1 }, { merge: true });
    tx.update(batchRef, { deferred: FieldValue.increment(1) });
    return "deferred";
  }, { maxAttempts: CONSUME_SCAN_ATTEMPTS });
}

/** An upload refused as a duplicate of a document outside its own batch. */
export async function recordDuplicate(rid: string, id: string, name: string, invoiceId: string): Promise<void> {
  const payslip = (await payslipIds(rid, [invoiceId])).has(invoiceId);
  await importsCol(rid).doc(id).update({
    duplicates: FieldValue.increment(1),
    duplicateFiles: FieldValue.arrayUnion({ name: payslip ? "" : name, invoiceId }),
  });
}

/** Which of these invoices are payslips (#16) — their file names are not kept. */
async function payslipIds(rid: string, ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Set();
  const col = getFirestore().collection(`restaurants/${rid}/invoices`);
  const snaps = await getFirestore().getAll(...unique.map((i) => col.doc(i)), { fieldMask: ["docType"] });
  return new Set(snaps.filter((d) => d.get("docType") === "payslip").map((d) => d.id));
}

/** PUT /imports/:id — files the client could not send (each counted once), and "all sent". */
export async function updateImport(
  rid: string,
  id: string,
  body: { failed?: { name: string; reason: string }[]; finished?: boolean },
): Promise<void> {
  const ref = importsCol(rid).doc(id);
  await getFirestore().runTransaction(async (tx) => {
    const batch = (await tx.get(ref)).data() as ImportDoc | undefined;
    if (!batch) return;
    const patch: Record<string, unknown> = {};
    if (body.failed?.length) {
      const key = (f: { name: string; reason: string }) => `${f.reason}\u0000${f.name}`;
      const have = new Set(batch.failedFiles.map(key));
      const merged = [...batch.failedFiles];
      for (const f of body.failed) {
        if (have.has(key(f)) || merged.length >= MAX_IMPORT_FILES) continue;
        have.add(key(f));
        merged.push({ name: f.name, reason: f.reason });
      }
      patch.failedFiles = merged;
      patch.failed = merged.length;
    }
    if (body.finished) patch.status = "finished";
    if (Object.keys(patch).length) tx.update(ref, patch);
  });
}

/** One document of the batch, as the import list shows it. */
export interface ImportRow {
  id: string;
  name: string;
  pages: number;
  status: InvoiceDoc["status"];
  error: string | null;
  warnings: string[];
  vendorName: string | null;
  total: number | null;
  createdAt: number;
}

export interface ImportView {
  id: string;
  createdAt: number;
  status: ImportDoc["status"];
  files: number;
  rows: ImportRow[];
  duplicateFiles: ImportDoc["duplicateFiles"];
  failedFiles: ImportDoc["failedFiles"];
  /** The batch's counters; the row-derived counts only on a full read (null with `ids`). */
  summary: {
    files: number;
    imported: number;
    deferred: number;
    duplicates: number;
    failed: number;
    reading: number | null;
    /** Read and waiting in Triage with nothing flagged — approve-all material. */
    ready: number | null;
    /** Read with a warning (a possible duplicate among them). */
    review: number | null;
    approved: number | null;
  };
}

/** Only what a row shows. */
const ROW_FIELDS = ["batchId", "fileName", "imagePaths", "status", "error", "warnings", "vendorName", "total", "createdAt"];

/**
 * GET /imports/:id — the batch and its documents. With `ids` (the rows
 * the client still sees reading, at most 30), only those are read — the
 * poll while OCR runs — and the row-derived counts are left out.
 */
export async function importView(rid: string, id: string, batch: ImportDoc, ids?: string[]): Promise<ImportView> {
  const col = restCol(rid, "invoices");
  const docs = ids
    ? ids.length
      ? (await getFirestore().getAll(...ids.map((i) => col.doc(i)), { fieldMask: ROW_FIELDS })).filter(
          (d) => d.exists && d.get("batchId") === id,
        )
      : []
    : // Equality on one field: served by the automatic single-field index.
      (await col.where("batchId", "==", id).select(...ROW_FIELDS).limit(MAX_IMPORT_FILES).get()).docs;
  const rows: ImportRow[] = docs
    .map((d) => {
      const inv = d.data() as Partial<InvoiceDoc>;
      return {
        id: d.id,
        name: inv.fileName ?? "",
        pages: inv.imagePaths?.length ?? 1,
        status: inv.status!,
        error: inv.error ?? null,
        warnings: inv.warnings ?? [],
        vendorName: inv.vendorName ?? null,
        total: inv.total ?? null,
        createdAt: inv.createdAt ?? 0,
      };
    })
    .sort((a, b) => a.createdAt - b.createdAt);
  const count = (p: (r: ImportRow) => boolean): number | null => (ids ? null : rows.filter(p).length);
  return {
    id,
    createdAt: batch.createdAt,
    status: batch.status,
    files: batch.files,
    rows,
    duplicateFiles: batch.duplicateFiles,
    failedFiles: batch.failedFiles,
    summary: {
      files: batch.files,
      imported: batch.imported,
      deferred: batch.deferred,
      duplicates: batch.duplicates,
      failed: batch.failed,
      reading: count((r) => r.status === "processing"),
      ready: count((r) => r.status === "needs_review" && r.warnings.length === 0),
      review: count((r) => r.status === "needs_review" && r.warnings.length > 0),
      approved: count((r) => r.status === "approved"),
    },
  };
}

/** GET /imports — the location's recent batches, newest first. */
export async function listImports(rid: string, limit = 10): Promise<{ id: string; createdAt: number; status: string; files: number }[]> {
  const snap = await importsCol(rid).orderBy("createdAt", "desc").select("createdAt", "status", "files").limit(limit).get();
  return snap.docs.map((d) => ({ id: d.id, createdAt: d.get("createdAt"), status: d.get("status"), files: d.get("files") }));
}

/** Leave the deferred queue (dismissed, or read): the restaurant's count and the batch's. */
function leaveQueue(
  tx: FirebaseFirestore.Transaction,
  rest: FirebaseFirestore.DocumentSnapshot,
  batchId: string | undefined,
  rid: string,
  extra: { imported?: boolean } = {},
): void {
  tx.set(rest.ref, { importDeferredCount: Math.max(0, deferredCount(rest) - 1) }, { merge: true });
  if (batchId) {
    tx.set(
      importsCol(rid).doc(batchId),
      { deferred: FieldValue.increment(-1), ...(extra.imported ? { imported: FieldValue.increment(1) } : {}) },
      { merge: true },
    );
  }
}

/** Triage's dismiss on a deferred document: out of the queue, nothing read, nothing spent. */
export async function discardDeferred(rid: string, invoiceId: string): Promise<boolean> {
  const db = getFirestore();
  const invRef = restCol(rid, "invoices").doc(invoiceId);
  const restRef = db.collection("restaurants").doc(rid);
  return db.runTransaction(async (tx) => {
    const [inv, rest] = await Promise.all([tx.get(invRef), tx.get(restRef)]);
    if (inv.get("status") !== "deferred") return false;
    leaveQueue(tx, rest, inv.get("batchId") as string | undefined, rid);
    tx.update(invRef, { status: "discarded", wasDeferred: true });
    return true;
  }, { maxAttempts: CONSUME_SCAN_ATTEMPTS });
}

/** Restoring a dismissed deferred document puts it back in the queue — if it has room. */
export async function restoreDeferred(rid: string, invoiceId: string): Promise<"restored" | "deferred_cap"> {
  const db = getFirestore();
  const invRef = restCol(rid, "invoices").doc(invoiceId);
  const restRef = db.collection("restaurants").doc(rid);
  return db.runTransaction(async (tx) => {
    const [inv, rest] = await Promise.all([tx.get(invRef), tx.get(restRef)]);
    const limit = PLAN_LIMITS[planOf(rest.get("plan"))].scans;
    if (deferredCount(rest) >= deferredCap(limit)) return "deferred_cap" as const;
    tx.set(restRef, { importDeferredCount: deferredCount(rest) + 1 }, { merge: true });
    const batchId = inv.get("batchId") as string | undefined;
    if (batchId) tx.set(importsCol(rid).doc(batchId), { deferred: FieldValue.increment(1) }, { merge: true });
    tx.update(invRef, { status: "deferred", wasDeferred: FieldValue.delete() });
    return "restored" as const;
  }, { maxAttempts: CONSUME_SCAN_ATTEMPTS });
}

export interface ReleaseResult {
  released: number;
  /** Restaurants whose release share of the meter is used up (they wait for the next tick). */
  waiting: number;
}

/** Documents released per tick: each is one extraction call (~5–10 s real). */
export const RELEASE_PER_TICK = 40;
/** Stop starting new documents this long into a tick (the scheduler's timeout is 540 s). */
const RELEASE_BUDGET_MS = 400_000;

/** Ready to read: deferred and fully uploaded (index: invoices status, pagesPending, createdAt). */
const releasable = (rid: string): Query =>
  restCol(rid, "invoices").where("status", "==", "deferred").where("pagesPending", "==", false).orderBy("createdAt", "asc");

/**
 * Claim one deferred document and charge its scan in ONE transaction: a
 * second release racing this one finds it claimed and charges nothing.
 * "full" = the release's share of this month's meter is used up.
 */
async function claim(rid: string, ref: DocumentReference): Promise<"claimed" | "gone" | "full"> {
  const db = getFirestore();
  const restRef = db.collection("restaurants").doc(rid);
  return db.runTransaction(async (tx) => {
    const [inv, rest] = await Promise.all([tx.get(ref), tx.get(restRef)]);
    if (inv.get("status") !== "deferred" || inv.get("pagesPending") !== false) return "gone" as const;
    const limit = PLAN_LIMITS[planOf(rest.get("plan"))].scans;
    const period = monthKey(rest.get("timezone"));
    const count = rest.get("scanPeriod") === period ? ((rest.get("scanCount") as number) ?? 0) : 0;
    if (count >= releaseCeiling(limit)) return "full" as const;
    tx.set(restRef, { scanPeriod: period, scanCount: count + 1 }, { merge: true });
    leaveQueue(tx, rest, inv.get("batchId") as string | undefined, rid, { imported: true });
    tx.update(ref, { status: "processing", scanPeriod: period });
    return "claimed" as const;
  }, { maxAttempts: CONSUME_SCAN_ATTEMPTS });
}

/**
 * Read deferred batch documents while the meter allows — oldest first,
 * one scan each, the same pipeline as an upload. Each restaurant gets an
 * equal share of the tick (ceil(maxDocs / restaurants)), so one big
 * backlog never starves the others. `rid` limits the pass to one location
 * (a plan upgrade, tests).
 */
export async function releaseDeferred(opts: { rid?: string; maxDocs?: number } = {}): Promise<ReleaseResult> {
  const db = getFirestore();
  const started = Date.now();
  const maxDocs = opts.maxDocs ?? RELEASE_PER_TICK;
  const rids = opts.rid
    ? [opts.rid]
    : (await db.collection("restaurants").where("importDeferredCount", ">", 0).select().get()).docs.map((d) => d.id);
  const share = Math.max(1, Math.ceil(maxDocs / Math.max(1, rids.length)));
  const result: ReleaseResult = { released: 0, waiting: 0 };
  for (const rid of rids) {
    if (result.released >= maxDocs || Date.now() - started > RELEASE_BUDGET_MS) break;
    const snap = await releasable(rid).limit(share).get();
    if (snap.empty) {
      // Nothing deferred at all (not even still uploading): the count
      // drifted (a deleted document) — re-checked inside the transaction.
      const restRef = db.collection("restaurants").doc(rid);
      await db.runTransaction(async (tx) => {
        const any = await tx.get(restCol(rid, "invoices").where("status", "==", "deferred").limit(1));
        if (any.empty) tx.set(restRef, { importDeferredCount: 0 }, { merge: true });
      });
      continue;
    }
    for (const doc of snap.docs) {
      if (result.released >= maxDocs || Date.now() - started > RELEASE_BUDGET_MS) break;
      const got = await claim(rid, doc.ref);
      if (got === "full") {
        result.waiting += 1;
        break;
      }
      if (got === "gone") continue;
      const inv = doc.data() as InvoiceDoc;
      await processInvoiceImage(rid, doc.id, inv.imagePaths ?? [inv.imagePath]);
      result.released += 1;
    }
  }
  if (result.released || result.waiting) logger.info("import release", result);
  return result;
}

/** Documents read right away when a plan grows; the hourly tick reads the rest. */
const RELEASE_ON_UPGRADE = 3;

/** The plan grew (Stripe webhook, emulator PUT /billing/plan): start reading
 * the deferred queue now. Best effort — never fails the caller. */
export async function releaseAfterPlanChange(rid: string, from: Plan, to: Plan): Promise<void> {
  if (!planRose(from, to)) return;
  try {
    await releaseDeferred({ rid, maxDocs: RELEASE_ON_UPGRADE });
  } catch (err) {
    logger.warn("import release after plan change failed (the hourly tick will retry)", { rid, err: String(err) });
  }
}
