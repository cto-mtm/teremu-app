import { z } from "zod";
import { logger } from "firebase-functions/v2";
import { pairSectionByName } from "@teremu/shared";
import { chatCompletion, llmEnabled, parseModelJson } from "../llm.js";
import { isBeverageCategory } from "./categories.js";
import { OFFLINE_AI_FAILURE } from "./matching.js";

/**
 * Section pairing (docs/pos.md §Section pairing): which section of the
 * restaurant's own menu (`menuItems.section`) each POS category belongs
 * in, and whether it is drinks. When the catalog has no categories at all,
 * the products themselves are grouped into sections instead. Provider-blind:
 * it sees names only.
 *
 *   ai    one structured call through llm.ts (label `pos-sections`); offline
 *         (no key) a deterministic stand-in plays the model, so the emulator
 *         and tests walk the same path.
 *   rule  no model: an existing section with the same name, else the
 *         category's own name; drinks by the name rule (categories.ts).
 *         Products are not grouped without the model.
 *
 * Only ever a proposal: the owner confirms the list on the review page.
 */

export interface SectionProposal {
  section: string;
  beverage: boolean;
}

export interface SectionInput {
  categories: { id: string; name: string; parents: string[] }[];
  /** Products with no category, when the catalog has none. */
  products: { id: string; name: string }[];
  /** The menu's existing sections, to pair with before inventing one. */
  sections: string[];
}

export interface SectionResult {
  by: "ai" | "rule";
  categories: Map<string, SectionProposal>;
  products: Map<string, SectionProposal>;
  /** The AI was allowed but its call failed or the daily budget was spent:
   * the result is the name rule's, and products went ungrouped. */
  failed: boolean;
}

const MAX_CATEGORIES = 150;
/** Products grouped per sync (the rest wait for the next one). */
export const SECTION_MAX_PRODUCTS = 300;
const MAX_SECTIONS = 100;

const responseSchema = z.object({
  categories: z
    .array(
      z.object({
        category: z.coerce.number().int(),
        section: z.string().catch(""),
        beverage: z.boolean().catch(false),
      }),
    )
    .catch([]),
  groups: z
    .array(
      z.object({
        section: z.string().catch(""),
        beverage: z.boolean().catch(false),
        products: z.array(z.coerce.number().int()).catch([]),
      }),
    )
    .catch([]),
});

const PROMPT = `You organize a restaurant's point-of-sale catalog into the sections of its own menu.

Reply with ONLY a JSON object: {"categories": [{"category": <CATEGORY index>, "section": "<menu section>", "beverage": true|false}], "groups": [{"section": "<menu section>", "beverage": true|false, "products": [<PRODUCT index>, ...]}]}

Rules:
- One entry in "categories" per CATEGORY. "section" is the EXISTING SECTION it belongs in when one clearly fits (copy it exactly), else a short new section name in the catalog's own language ("Vinos", "Entrantes", "Starters").
- PRODUCTS, if any, have no category: put each in exactly one of "groups" — an EXISTING SECTION when one fits, else a new one. Few groups (usually 3 to 10), named like a printed menu.
- "beverage" is true only when everything in it is a drink (wine, beer, coffee, soft drinks, cocktails, spirits). Food, desserts and mixed sections are false.`;

const clean = (s: string): string => s.trim().replace(/\s+/g, " ").slice(0, 80);

/** The no-model answer: categories paired by name, drinks by the rule.
 * `groupProducts` also groups uncategorized products into drinks / food —
 * only the offline stand-in for the model does that. */
function byRule(input: SectionInput, groupProducts: boolean): Omit<SectionResult, "by" | "failed"> {
  const categories = new Map(
    input.categories.map((c) => [c.id, { section: pairSectionByName(c.name, input.sections), beverage: isBeverageCategory(c) }]),
  );
  const products = new Map<string, SectionProposal>();
  if (groupProducts) {
    const drinks = pairSectionByName("Bebidas", input.sections);
    const food = pairSectionByName("Platos", input.sections);
    for (const p of input.products) {
      const beverage = isBeverageCategory({ name: p.name, parents: [] });
      products.set(p.id, { section: beverage ? drinks : food, beverage });
    }
  }
  return { categories, products };
}

/** `allow` spends one call of the restaurant's daily budget (helpers/dailyCap.ts). */
export async function proposeSections(
  input: SectionInput,
  opts: { ai: boolean; allow?: () => Promise<boolean> },
): Promise<SectionResult> {
  if (input.categories.length === 0 && input.products.length === 0) {
    return { by: opts.ai ? "ai" : "rule", categories: new Map(), products: new Map(), failed: false };
  }
  if (!opts.ai) return { by: "rule", ...byRule(input, false), failed: false };
  if (opts.allow && !(await opts.allow())) {
    logger.warn("POS section pairing skipped: daily AI budget spent (pairing by name instead)");
    return { by: "rule", ...byRule(input, false), failed: true };
  }
  if (!llmEnabled()) {
    // The offline stand-in (a test can make it fail like a model would).
    const names = [...input.categories.map((c) => c.name), ...input.products.map((p) => p.name)];
    if (names.some((n) => n.includes(OFFLINE_AI_FAILURE))) return { by: "rule", ...byRule(input, false), failed: true };
    return { by: "ai", ...byRule(input, true), failed: false };
  }

  const categories = input.categories.slice(0, MAX_CATEGORIES);
  const products = input.products.slice(0, SECTION_MAX_PRODUCTS);
  const sections = input.sections.slice(0, MAX_SECTIONS);
  const prompt = [
    PROMPT,
    `EXISTING SECTIONS:\n${JSON.stringify(sections)}`,
    `CATEGORIES:\n${JSON.stringify(categories.map((c, i) => ({ i, name: c.name, ...(c.parents.length ? { parents: c.parents } : {}) })))}`,
    `PRODUCTS:\n${JSON.stringify(products.map((p, i) => ({ i, name: p.name })))}`,
  ].join("\n\n");
  try {
    const raw = await chatCompletion([{ role: "user", content: prompt }], {
      maxTokens: 4096,
      temperature: 0,
      label: "pos-sections",
      json: { name: "pos_sections", schema: responseSchema },
    });
    const reply = responseSchema.parse(parseModelJson(raw, "pos-sections"));
    // Anything the model skipped falls back to the rule (categories) or
    // stays ungrouped (products); the owner reviews it all anyway.
    const fallback = byRule(input, false);
    const outCategories = new Map(fallback.categories);
    for (const c of reply.categories) {
      const cat = categories[c.category];
      const section = clean(c.section);
      if (cat && section) outCategories.set(cat.id, { section, beverage: c.beverage });
    }
    const outProducts = new Map<string, SectionProposal>();
    for (const g of reply.groups) {
      const section = clean(g.section);
      if (!section) continue;
      for (const i of g.products) {
        const p = products[i];
        if (p && !outProducts.has(p.id)) outProducts.set(p.id, { section, beverage: g.beverage });
      }
    }
    return { by: "ai", categories: outCategories, products: outProducts, failed: false };
  } catch (err) {
    // A proposal that failed is no proposal: pair by name, group nothing.
    logger.warn("POS section pairing failed (pairing by name instead)", { err });
    return { by: "rule", ...byRule(input, false), failed: true };
  }
}
