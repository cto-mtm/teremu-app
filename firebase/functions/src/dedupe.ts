import { createHash } from "node:crypto";
import { getFirestore } from "firebase-admin/firestore";

/**
 * The document fingerprint, ONE implementation for every way a document
 * arrives (docs/client-feedback-2026-11-plan.md #14): the scanner and the
 * batch import (POST /invoices), the import pre-check (POST /imports) and
 * email ingestion (email/ingest.ts). An invoice that came by email and
 * again in a document dump is caught here, before any scan or OCR is
 * spent.
 *
 * The fingerprint is the SHA-256 of the bytes, kept on the invoice in
 * `imageHashes`: every uploaded page (what the server receives), plus the
 * ORIGINAL file the page came from — a picked photo or PDF before the
 * client compressed or rendered it (the `X-File-Hash` header), or an
 * email attachment as the mailbox served it. Same file, same hash, on
 * every path.
 *
 * It catches exact copies only. The same paper photographed twice is
 * different bytes; that one is the post-OCR `possible_duplicate` warning
 * (pipeline.ts isTwin), also shared by every source — a warning, never a
 * block.
 */

/** Lower-case hex SHA-256 of `bytes`. */
export const contentHash = (bytes: Buffer | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Firestore's `array-contains-any` takes at most 30 values per query. */
const ANY_MAX = 30;

/**
 * Which of `hashes` an invoice of this restaurant already holds, as
 * hash → that invoice's id. Any status counts: a dismissed copy is still
 * the restaurant's copy (restoring it is one tap in Triage).
 */
export async function knownHashes(rid: string, hashes: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(hashes.filter(Boolean))];
  const found = new Map<string, string>();
  const col = getFirestore().collection("restaurants").doc(rid).collection("invoices");
  const chunks: string[][] = [];
  for (let i = 0; i < wanted.length; i += ANY_MAX) chunks.push(wanted.slice(i, i + ANY_MAX));
  const snaps = await Promise.all(chunks.map((chunk) => col.where("imageHashes", "array-contains-any", chunk).select("imageHashes").get()));
  snaps.forEach((snap, i) => {
    const chunk = new Set(chunks[i]);
    for (const doc of snap.docs) {
      for (const h of (doc.get("imageHashes") as string[] | undefined) ?? []) {
        if (chunk.has(h) && !found.has(h)) found.set(h, doc.id);
      }
    }
  });
  return found;
}

/** The invoice already holding any of `hashes`, or null. */
export async function findDuplicate(rid: string, hashes: string[]): Promise<string | null> {
  const found = await knownHashes(rid, hashes);
  for (const h of hashes) if (found.has(h)) return found.get(h)!;
  return null;
}
