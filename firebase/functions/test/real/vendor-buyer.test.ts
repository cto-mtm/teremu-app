/**
 * Real-corpus cases for "the vendor became the restaurant"
 * (docs/client-feedback-2026-11-plan.md #4). Replay only, no emulator
 * traffic, no model: every RECORDED reply is fed through the same
 * `toResult` the pipeline uses, with the buyer context prod would send
 * (corpus.json `buyer.name`, and `buyer.taxId` when it is filled in).
 *
 * The cases are found, not listed: a recorded reply whose raw "vendor" is
 * the buyer (any corpus.json buyer alias) is a case. Nothing about a
 * client document is written into this file — the ids and names stay in
 * the gitignored corpus (docs/real-samples.md).
 *
 * Every recorded set under _derived/cassettes/ is checked (or only the one
 * `npm run test:real -- --model <set>` replays), so the older sets that
 * produced the misassignment keep guarding the backstop after a
 * re-recording on the new prompt has (hopefully) stopped producing it.
 *
 * Asserted per case: the stored vendor is never the buyer; when the
 * backstop changed the model's answer, the reviewer is asked
 * (`vendor_unsure`). And over every recorded document: no result names
 * the buyer as vendor.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CASSETTES_ROOT,
  DERIVED_DIR,
  corpusPresent,
  loadConfig,
  loadManifest,
  sameVendor,
  uniquePages,
} from "../../../../scripts/real-samples/corpus.mjs";
import { cassetteKeyForImages, parseModelJson } from "../../src/llm";
import { imageDataUrl, toResult, VENDOR_UNSURE, type ExtractionContext } from "../../src/ocr";
import { packFor } from "../../src/countries/index";
import type { Currency } from "../../src/models";

interface Page { path: string; sha256: string }
interface Doc { id: string; file: string; pages: Page[] }

const present = corpusPresent();
const manifest: { docs: Doc[] } = present ? loadManifest() : { docs: [] };
const config = (present ? loadConfig() : null) ?? { buyer: { name: null, aliases: [] } };
const buyers: string[] = [config.buyer?.name, ...(config.buyer?.aliases ?? [])].filter(Boolean);
const restaurant = { country: "ES", currency: "EUR", timezone: "Europe/Madrid", ...(config.restaurant ?? {}) };
const context: ExtractionContext = {
  restaurantName: config.buyer?.name ?? null,
  restaurantTaxId: config.buyer?.taxId ?? null,
  baseCurrency: restaurant.currency as Currency,
  pack: packFor(restaurant.country),
  timezone: restaurant.timezone,
};

// The set `npm run test:real` replays, else every recorded set.
const sets: string[] = process.env.LLM_CASSETTE_DIR
  ? [process.env.LLM_CASSETTE_DIR]
  : present && existsSync(CASSETTES_ROOT)
    ? readdirSync(CASSETTES_ROOT).map((m) => join(CASSETTES_ROOT, m))
    : [];

const isBuyer = (name: string | null | undefined) => Boolean(name) && buyers.some((b) => sameVendor(name, b));

interface Reply { set: string; doc: Doc; raw: string; rawVendor: string | null }
function replies(): Reply[] {
  const out: Reply[] = [];
  for (const doc of manifest.docs) {
    const urls = uniquePages(doc).map((p: Page) => imageDataUrl(readFileSync(join(DERIVED_DIR, p.path)).toString("base64")));
    const key = cassetteKeyForImages("ocr", urls);
    for (const set of sets) {
      const file = join(set, `${key}.json`);
      if (!existsSync(file)) continue;
      const cassette = JSON.parse(readFileSync(file, "utf8")) as { content?: string; error?: string };
      if (cassette.error || !cassette.content) continue;
      let rawVendor: string | null = null;
      try {
        const parsed = parseModelJson(cassette.content) as { vendor?: unknown };
        rawVendor = typeof parsed?.vendor === "string" ? parsed.vendor : null;
      } catch {
        continue; // unparseable: the pipeline stores it as failed, no vendor
      }
      out.push({ set: set.split(/[\\/]/).pop() ?? set, doc, raw: cassette.content, rawVendor });
    }
  }
  return out;
}

const all = present && buyers.length ? replies() : [];
const cases = all.filter((r) => isBuyer(r.rawVendor));

describe.skipIf(!present || all.length === 0)("buyer read as vendor (recorded replies)", () => {
  it("lists the recorded cases (informational)", () => {
    // Printed for the eval write-up; ids only, never content.
    console.info(`buyer-as-vendor replies: ${cases.length} of ${all.length}` + cases.map((c) => `\n  ${c.set}  ${c.doc.id}`).join(""));
    expect(all.length).toBeGreaterThan(0);
  });

  it.each(cases.map((c) => [`${c.set} ${c.doc.id}`, c] as const))("%s: the restaurant never ends up as its own vendor", (_, c) => {
    const r = toResult(c.raw, context);
    if (r.notDocument || r.unreadable) return; // nothing is stored as vendor either way
    expect(isBuyer(r.vendor), `vendor "${r.vendor}"`).toBe(false);
    expect(r.warnings ?? []).toContain(VENDOR_UNSURE);
  });

  it("no recorded document resolves to the buyer as vendor", () => {
    const wrong = all
      .map((c) => ({ c, r: toResult(c.raw, context) }))
      .filter(({ r }) => !r.notDocument && !r.unreadable && isBuyer(r.vendor))
      .map(({ c }) => `${c.set} ${c.doc.id}`);
    expect(wrong).toEqual([]);
  });
});
