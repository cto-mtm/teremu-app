/**
 * Real-corpus cases for taxes on purchase documents
 * (docs/client-feedback-2026-11-plan.md #7). Replay only, no emulator
 * traffic, no model: every RECORDED reply that carries a totals block is
 * fed through the same `toResult` + `invoicePatchFromOcr` the pipeline
 * uses, with the context prod would send (corpus.json buyer, base
 * currency, country pack).
 *
 * The cases are found, not listed — nothing about a client document is
 * written into this file (docs/real-samples.md). A reply is:
 *   - MIXED-RATE when its block prints two or more VAT / sales rates,
 *   - DISCOUNT when it reports a document discount,
 *   - GROSS-PRINTED when its lines come out tax-inclusive.
 * The brief asks for ≥ 10 / 3 / 2 of them; until replies recorded on the
 * #7 prompt exist (a live `npm run real:eval -- --vertex` re-recording),
 * no recorded reply carries a block and the suite skips. The candidate
 * documents are listed in the #7 hand-off, by id only.
 *
 * Asserted, per case:
 *   - the stored total is the printed GROSS total (golden.json `total`
 *     when the export has it) and the subtotal the export's "Base
 *     imponible" — a ratchet on the share, not on every document;
 *   - a `confirmed` attribution really reconciles: each rate group's net
 *     line sum equals the printed base (the invariant re-checked here
 *     from the stored lines, independently of taxes.ts' search);
 *   - an `unresolved` attribution stores no guessed per-line rate;
 *   - gross-printed lines are kept as printed (never silently netted).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CASSETTES_ROOT,
  DERIVED_DIR,
  GOLDEN_PATH,
  corpusPresent,
  loadConfig,
  loadGolden,
  loadManifest,
  uniquePages,
} from "../../../../scripts/real-samples/corpus.mjs";
import { cassetteKeyForImages } from "../../src/llm";
import { imageDataUrl, toResult, type ExtractionContext, type OcrResult } from "../../src/ocr";
import { invoicePatchFromOcr } from "../../src/pipeline";
import { isRateTax, near } from "../../src/taxes";
import { packFor } from "../../src/countries/index";
import type { Currency, InvoiceDoc } from "../../src/models";

interface Page { path: string; sha256: string }
interface Doc { id: string; file: string; pages: Page[] }
interface Golden { total?: number | null; taxBase?: number | null; docType?: string }

const present = corpusPresent();
const manifest: { docs: Doc[] } = present ? loadManifest() : { docs: [] };
const config = (present ? loadConfig() : null) ?? { buyer: { name: null } };
const golden: Record<string, Golden> = (present && existsSync(GOLDEN_PATH) ? loadGolden()?.docs : null) ?? {};
const restaurant = { country: "ES", currency: "EUR", timezone: "Europe/Madrid", ...(config.restaurant ?? {}) };
const pack = packFor(restaurant.country);
const context: ExtractionContext = {
  restaurantName: config.buyer?.name ?? null,
  restaurantTaxId: config.buyer?.taxId ?? null,
  baseCurrency: restaurant.currency as Currency,
  pack,
  timezone: restaurant.timezone,
};

const sets: string[] = process.env.LLM_CASSETTE_DIR
  ? [process.env.LLM_CASSETTE_DIR]
  : present && existsSync(CASSETTES_ROOT)
    ? readdirSync(CASSETTES_ROOT).map((m) => join(CASSETTES_ROOT, m))
    : [];

type Patch = Extract<ReturnType<typeof invoicePatchFromOcr>, { status: "needs_review" }>;
interface Case { set: string; doc: Doc; result: OcrResult; patch: Patch }

function cases(): Case[] {
  const out: Case[] = [];
  for (const doc of manifest.docs) {
    const urls = uniquePages(doc).map((p: Page) => imageDataUrl(readFileSync(join(DERIVED_DIR, p.path)).toString("base64")));
    const key = cassetteKeyForImages("ocr", urls);
    for (const set of sets) {
      const file = join(set, `${key}.json`);
      if (!existsSync(file)) continue;
      const cassette = JSON.parse(readFileSync(file, "utf8")) as { content?: string; error?: string };
      if (cassette.error || !cassette.content) continue;
      let result: OcrResult;
      try {
        result = toResult(cassette.content, context);
      } catch {
        continue; // unparseable: stored as failed, no block
      }
      if (!result.taxes?.length && result.subtotal == null) continue; // recorded before #7
      const patch = invoicePatchFromOcr(result, "2026-01-01", pack);
      if (patch.status !== "needs_review") continue;
      out.push({ set: set.split(/[\\/]/).pop() ?? set, doc, result, patch });
    }
  }
  return out;
}

const all = present ? cases() : [];
const rates = (p: Pick<InvoiceDoc, "taxes">) => new Set((p.taxes ?? []).filter((t) => isRateTax(t) && t.rate != null && t.amount > 0).map((t) => t.rate));
const mixed = all.filter((c) => rates(c.patch).size >= 2);
const discounted = all.filter((c) => (c.patch.discount ?? 0) > 0);
// A gross document with no lines (`no_lines`) has nothing to take to net.
const gross = all.filter((c) => c.patch.linePricesIncludeTax && c.patch.lineItems.length > 0);
const label = (c: Case) => `${c.set} ${c.doc.id}`;

describe.skipIf(!present || all.length === 0)("purchase taxes (recorded replies with a totals block)", () => {
  it("lists the recorded cases (informational)", () => {
    // Ids only, never content — for the eval write-up.
    const ids = (cs: Case[]) => cs.map((c) => `\n    ${label(c)}`).join("");
    console.info(
      `replies with a totals block: ${all.length}` +
        `\n  mixed-rate ${mixed.length}${ids(mixed)}` +
        `\n  discount ${discounted.length}${ids(discounted)}` +
        `\n  gross-printed ${gross.length}${ids(gross)}`,
    );
    expect(all.length).toBeGreaterThan(0);
  });

  it("finds the corpus groups the brief asks for (10 mixed-rate, 3 discount, 2 gross-printed)", () => {
    expect(mixed.length).toBeGreaterThanOrEqual(10);
    expect(discounted.length).toBeGreaterThanOrEqual(3);
    expect(gross.length).toBeGreaterThanOrEqual(2);
  });

  it("the stored total is the printed gross total and the subtotal the export's base (≥ 95 % of the scored ones)", () => {
    const scored = all.filter((c) => typeof golden[c.doc.id]?.total === "number");
    const totals = scored.filter((c) => Math.abs(c.patch.total - golden[c.doc.id].total!) <= 0.01);
    const based = all.filter((c) => typeof golden[c.doc.id]?.taxBase === "number" && c.patch.subtotal != null);
    const bases = based.filter((c) => Math.abs(c.patch.subtotal! - golden[c.doc.id].taxBase!) <= 0.01);
    console.info(`totals ${totals.length}/${scored.length} · subtotals ${bases.length}/${based.length}`);
    if (scored.length) expect(totals.length / scored.length).toBeGreaterThanOrEqual(0.95);
    if (based.length) expect(bases.length / based.length).toBeGreaterThanOrEqual(0.9);
  });

  it.each(all.filter((c) => c.patch.taxAttribution === "confirmed").map((c) => [label(c), c] as const))(
    "%s: a confirmed attribution reconciles every printed base",
    (_, c) => {
      const p = c.patch;
      const sum = p.lineItems.reduce((s, l) => s + l.total, 0);
      const spread = p.discount && p.discount > 0 && sum > 0 ? (sum - p.discount) / sum : 1;
      const bases = new Map<number, number>();
      for (const t of p.taxes ?? []) if (isRateTax(t) && t.rate != null) bases.set(t.rate, (bases.get(t.rate) ?? 0) + (t.base ?? (t.amount * 100) / t.rate));
      for (const [rate, base] of bases) {
        const got = p.lineItems
          .filter((l) => l.taxRate === rate)
          .reduce((s, l) => s + (l.total * spread) / (p.linePricesIncludeTax ? 1 + rate / 100 : 1), 0);
        expect(near(got, base, base), `rate ${rate}: lines ${got.toFixed(2)} vs base ${base}`).toBe(true);
      }
      expect(p.lineItems.every((l) => typeof l.taxRate === "number")).toBe(true);
    },
  );

  it.each(all.filter((c) => c.patch.taxAttribution === "unresolved").map((c) => [label(c), c] as const))(
    "%s: an unresolved attribution keeps no guessed rate",
    (_, c) => {
      // By position, not name: a ticket repeats names ("Pan" ×11). The
      // validation stage keeps the order and the count of the lines.
      expect(c.patch.lineItems).toHaveLength(c.result.lineItems.length);
      c.patch.lineItems.forEach((l, i) => {
        if (l.taxRate != null) expect(c.result.lineItems[i].taxRate, `line ${i}`).toBe(l.taxRate);
      });
    },
  );

  it.each(gross.map((c) => [label(c), c] as const))("%s: gross-printed lines stay as printed", (_, c) => {
    if (c.patch.warnings.includes("thousands_repaired")) return; // a repaired figure moved on purpose
    expect(c.patch.lineItems.map((l) => l.total)).toEqual(c.result.lineItems.map((l) => l.total));
    if (c.patch.taxAttribution !== "confirmed") expect(c.patch.warnings).toContain("tax_mismatch");
  });
});
