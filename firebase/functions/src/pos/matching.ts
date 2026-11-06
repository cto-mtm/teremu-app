import { z } from "zod";
import { logger } from "firebase-functions/v2";
import { chatCompletion, llmEnabled, parseModelJson } from "../llm.js";
import { bigrams, dice, tokenCounts, tokens } from "@teremu/shared";

/**
 * POS catalog item ↔ Teremu dish matching (docs/pos.md §Matcher). Pure
 * and provider-blind: it sees names and prices, never a provider.
 *
 *   1. exact   — same normalized key as exactly ONE active dish → auto-link.
 *                Two or more → never auto; they become suggestions.
 *   2. fuzzy   — token/character overlap above a floor → suggestions,
 *                name first; price only breaks ties.
 *   3. llm     — batched calls for the residue (≤ 4 × 80) → suggestions only.
 *
 * Only active dishes are candidates. The caller decides which links are
 * eligible (it never re-matches confirmed / ignored ones).
 */

export interface MatchDish {
  id: string;
  name: string;
  price: number;
}

export interface MatchItem {
  name: string;
  /** In the dish price's units (major), or null for an open price. */
  price: number | null;
}

export interface Candidate {
  menuItemId: string;
  score: number;
  by: "exact" | "fuzzy" | "llm";
}

export type MatchOutcome = { kind: "auto"; menuItemId: string } | { kind: "suggest"; candidates: Candidate[] };

const SUGGEST_FLOOR = 0.55;
const MAX_CANDIDATES = 3;

// tokens / bigrams / dice live in @teremu/shared (similarity.ts) so the app
// scores pantry duplicates the same way; re-exported for listing/merge.ts.
export { tokens };

const keyOf = (t: string[]): string => t.join(" ");
const counts = tokenCounts;

interface Prepared extends MatchDish {
  tokens: string[];
  key: string;
  grams: Map<string, number>;
}

/** Precompute dish keys once per matching run. */
export function prepareDishes(dishes: MatchDish[]): Prepared[] {
  return dishes.map((d) => {
    const t = tokens(d.name);
    return { ...d, tokens: t, key: keyOf(t), grams: bigrams(keyOf(t)) };
  });
}

/** Tiers 1–2 for one item. `allowAuto: false` turns an exact hit into a
 * suggestion — for a link the owner deliberately unlinked. */
export function matchItem(item: MatchItem, dishes: Prepared[], allowAuto = true): MatchOutcome {
  const t = tokens(item.name);
  const key = keyOf(t);
  if (!key) return { kind: "suggest", candidates: [] };

  const exact = dishes.filter((d) => d.key === key);
  if (exact.length === 1 && allowAuto) return { kind: "auto", menuItemId: exact[0].id };
  if (exact.length > 0) {
    return { kind: "suggest", candidates: exact.slice(0, MAX_CANDIDATES).map((d) => ({ menuItemId: d.id, score: 1, by: "exact" })) };
  }

  const grams = bigrams(key);
  const priceGap = (d: MatchDish): number => (item.price === null ? 0 : Math.abs(d.price - item.price));
  const scored = dishes
    .map((d) => ({ d, score: 0.6 * dice(counts(t), counts(d.tokens)) + 0.4 * dice(grams, d.grams) }))
    .filter((s) => s.score >= SUGGEST_FLOOR)
    // Name decides; within 0.02 of each other, the closer price wins.
    .sort((a, b) => (Math.abs(a.score - b.score) > 0.02 ? b.score - a.score : priceGap(a.d) - priceGap(b.d)));
  return {
    kind: "suggest",
    candidates: scored
      .slice(0, MAX_CANDIDATES)
      .map((s) => ({ menuItemId: s.d.id, score: Math.round(s.score * 100) / 100, by: "fuzzy" })),
  };
}

// ── Tier 3: LLM assist (suggestions only) ───────────────────────────

const MAX_LLM_ITEMS = 80;
/** Batches per sync: a catalog of up to 320 unmatched products is asked in one setup. */
export const MAX_LLM_BATCHES = 4;
const MAX_LLM_DISHES = 300;

const llmResponseSchema = z.object({
  matches: z
    .array(z.object({ item: z.coerce.number().int(), dish: z.coerce.number().int().nullable().catch(null) }))
    .catch([]),
});

const LLM_PROMPT = `You match a restaurant's point-of-sale catalog to its own menu. Names may differ in language, spelling, abbreviations, sizes or word order.

Reply with ONLY a JSON object: {"matches": [{"item": <ITEM index>, "dish": <DISH index or null>}]}

Rules:
- One entry per ITEM. "dish" is the DISH that is the same product, or null when none clearly is.
- Never guess: drinks, extras, fees and custom amounts with no matching dish are null.
- A size variant ("Burger — Grande") may match its base dish ("Burger").`;

/** Offline only: a product name carrying this makes the stand-ins below
 * fail like a model call would — how the integration suite checks that a
 * failed AI setup is not counted (docs/pos.md §Plan gating). Never
 * consulted when a model is configured. */
export const OFFLINE_AI_FAILURE = "#ai-fail";

/** Offline, the model is played by a deterministic rule (like OCR's mock):
 * an item and a dish sharing a word of five letters or more. */
function offlineMatches(batch: string[], menu: MatchDish[]): Map<number, number> {
  if (batch.some((n) => n.includes(OFFLINE_AI_FAILURE))) throw new Error("offline AI stand-in: simulated failure");
  const out = new Map<number, number>();
  const menuWords = menu.map((d) => new Set(tokens(d.name).filter((w) => w.length >= 5)));
  batch.forEach((name, i) => {
    const words = tokens(name).filter((w) => w.length >= 5);
    const at = menuWords.findIndex((set) => words.some((w) => set.has(w)));
    if (at >= 0) out.set(i, at);
  });
  return out;
}

async function modelMatches(batch: string[], menu: MatchDish[]): Promise<Map<number, number>> {
  const prompt = `${LLM_PROMPT}\n\nITEMS:\n${JSON.stringify(batch.map((name, i) => ({ i, name })))}\n\nDISHES:\n${JSON.stringify(
    menu.map((d, i) => ({ i, name: d.name })),
  )}`;
  const raw = await chatCompletion([{ role: "user", content: prompt }], {
    maxTokens: 2048,
    temperature: 0,
    label: "pos-matching",
    json: { name: "pos_matches", schema: llmResponseSchema },
  });
  const out = new Map<number, number>();
  for (const m of llmResponseSchema.parse(parseModelJson(raw)).matches) {
    if (m.dish !== null && m.dish >= 0 && m.dish < menu.length && m.item >= 0 && m.item < batch.length) out.set(m.item, m.dish);
  }
  return out;
}

export interface LlmSuggestionResult {
  /** How many of `items` (from the start) the model answered for — the
   * caller records that per item, so the same names are never sent twice. */
  asked: number;
  /** item index → dish id. */
  hints: Map<number, string>;
  /** A call failed (the rest stay un-asked, and are asked next sync). */
  failed: boolean;
  /** The daily budget ran out before every item was asked. */
  capped: boolean;
}

/**
 * Tier 3 for the items tiers 1–2 left without candidates: batches of
 * MAX_LLM_ITEMS, at most `maxBatches` of them, each one call through
 * llm.ts (label `pos-matching`). `allow` spends one call of the
 * restaurant's daily budget before each batch (helpers/dailyCap.ts).
 * Offline a deterministic stand-in answers instead. Nothing to match
 * against (no dishes) asks nothing.
 */
export async function llmSuggestions(
  items: string[],
  dishes: MatchDish[],
  opts: { maxBatches?: number; allow?: () => Promise<boolean> } = {},
): Promise<LlmSuggestionResult> {
  const result: LlmSuggestionResult = { asked: 0, hints: new Map(), failed: false, capped: false };
  if (items.length === 0 || dishes.length === 0) return result;
  const menu = dishes.slice(0, MAX_LLM_DISHES);
  const maxBatches = opts.maxBatches ?? MAX_LLM_BATCHES;
  for (let b = 0; b < maxBatches && result.asked < items.length; b++) {
    if (opts.allow && !(await opts.allow())) {
      result.capped = true;
      break;
    }
    const batch = items.slice(result.asked, result.asked + MAX_LLM_ITEMS);
    try {
      const matches = llmEnabled() ? await modelMatches(batch, menu) : offlineMatches(batch, menu);
      for (const [i, d] of matches) result.hints.set(result.asked + i, menu[d].id);
      result.asked += batch.length;
    } catch (err) {
      // A hint that failed is no hint — the queue still works without it.
      logger.warn("POS LLM matching failed (continuing without)", { err });
      result.failed = true;
      break;
    }
  }
  return result;
}
