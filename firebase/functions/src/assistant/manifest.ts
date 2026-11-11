import type { Manifest } from "@mtmcya/assistant";
import { defineAssistant } from "@mtmcya/assistant/server";
import { mockModel } from "@mtmcya/assistant/testing";
import { DEFAULT_TIMEZONE, type Currency, type Locale } from "@teremu/shared";
import { PLAN_LIMITS } from "../plan.js";
import prompt from "./prompt.md?raw";
import { script } from "./script.js";
import { tools } from "./tools.js";

/**
 * The shared MTM assistant (@mtmcya/assistant), configured for Teremu as
 * DATA: who the user is, which restaurant, what they may do, the domain
 * prompt and the tool rows. The engine (Vertex Gemini via the Vercel AI
 * SDK, conversation, quota, streaming) lives in the package. See
 * docs/llm.md § Assistant and ../mtmcya-app-assistant/docs/integrations/teremu.md.
 */

/** What api.ts puts on every assistant request; `manifest` reads it by path. */
export interface AssistantPrincipal {
  uid: string;
  restaurantId: string;
  role: "owner" | "member";
  plan: "free" | "pro" | "max";
  /** Restaurant BASE currency (docs/multi-currency.md); the model is told it via `facts`. */
  currency: Currency;
  locale: Locale;
  timezone: string;
  /** `<area>:<read|write>` strings from the member's perms, or `['*']` for owners. */
  permissions: string[];
  /** Ready-made fact strings (resolved in api.ts where planInfo already lives,
   *  so the manifest stays declarative and no extra Firestore read is made). */
  planLabel: string;
  scansLabel: string;
  assistantLabel: string;
  /** From the confirmed listing (docs/restaurant-listing.md); "not set" until then. */
  restaurantLabel: string;
  cuisineLabel: string;
  priceLabel: string;
  websiteLabel: string;
  countryLabel: string;
  googleLabel: string;
  /** The menu-price tax setting (docs/us-market-readiness.md A6), so "why is my margin X" has its answer. */
  taxLabel: string;
}

export const manifest = {
  app: "teremu",
  tenant: { from: "principal.restaurantId" },
  permissions: { from: "principal.permissions" },
  plan: { from: "principal.plan" },
  locale: { from: "principal.locale", default: "es" },
  timezone: { from: "principal.timezone", default: DEFAULT_TIMEZONE },
  // Base currency for `format: 'money'` cards — resolved on the server and
  // sent to the modal (replaces the old client `currency` plugin option).
  currency: { from: "principal.currency", default: "EUR" },
  facts: {
    "Restaurant base currency (all amounts)": "principal.currency",
    "Current plan": "principal.planLabel",
    "Invoice scans this month": "principal.scansLabel",
    "Assistant questions this plan allows": "principal.assistantLabel",
    "Restaurant": "principal.restaurantLabel",
    "Cuisine": "principal.cuisineLabel",
    "Price range": "principal.priceLabel",
    "Website": "principal.websiteLabel",
    "Country": "principal.countryLabel",
    "Google listing": "principal.googleLabel",
    "Menu prices include tax": "principal.taxLabel",
  },
  conversation: { path: "restaurants/{tenant}/assistantConversations", ttlDays: 7, window: 30 },
  // Monthly turn counter on the restaurant doc, next to plan/scanCount.
  // Free gets a taste (docs/business-model.md §3); at the limit the modal
  // shows the upgrade notice.
  quota: {
    doc: "restaurants/{tenant}",
    field: "aiUsage",
    // Questions per month per plan live in plan.ts PLAN_LIMITS (one source).
    limit: {
      byPlan: { free: PLAN_LIMITS.free.assistantTurns, pro: PLAN_LIMITS.pro.assistantTurns, max: PLAN_LIMITS.max.assistantTurns },
      default: 0,
    },
    dailyPerUser: 60,
  },
  usage: "ai_usage",
  instructions: prompt,
  // Everywhere the assistant can send the user, declared once: entity links
  // (card({ entity })), handoff rows (`to`), and pageContext all resolve
  // through this. Entity-link paths are filled with `{id}` (the carded
  // field's value) — so `vendor` uses {id}, holding the vendor key.
  destinations: {
    dish: "/menu/{id}",
    ingredient: "/pantry/{id}",
    invoice: "/triage/{id}",
    vendor: "/vendors/{id}",
    scanner: "/scan",
    triage: "/triage",
    // openScreen: the pages read these query params (`/pulse` and `/setup`
    // are router redirects to `/` and `/setup/restaurant`). fillPath drops
    // the empty ones, so `{screen:"pantry"}` is just `/pantry`.
    screen: "/{screen}?sheet={sheet}&tab={tab}&card={card}",
  },
  // Keyed by destination name; the placeholder comes from its path.
  pageContext: {
    dish: "The user is viewing dish {id}.",
    ingredient: "The user is viewing ingredient {id}.",
    invoice: "The user is viewing invoice {id} in triage.",
    vendor: "The user is viewing vendor {id}.",
  },
  // getRecentInvoices: equality on status + order by createdAt.
  indexes: [{ collectionGroup: "invoices", fields: [{ fieldPath: "status" }, { fieldPath: "createdAt", order: "DESCENDING" }] }],
  // Revenue/expense rows return up to 90 days. The prompt prefix carries
  // five handoffs plus the openScreen enums (every screen, sheet, tab and
  // Settings card the support answers can open); the package default of
  // 16k is sized for a smaller tool set, so the budget is raised here and
  // still asserted at startup. Raised to 19k with listIngredientsByCategory
  // (17.9k used then), leaving room for the tax / beverage-cost rows
  // planned next (docs/client-feedback-2026-11-plan.md §5). Raised to 20k
  // when those landed (getTaxSummary, getFoodBeverageCost and net / tax
  // on the invoice rows, the period / truncation prompt line: ~19.4k used).
  // Raised to 25k with the second batch (docs/assistant-refinement-plan.md
  // §2): getSales, compareVendors, getCostImpact, getTriageQueue,
  // getPosStatus, getBankStatus, proposeRevenue, proposeExpense (23.4k used). The next batch trims first.
  limits: { maxQueryLimit: 90, maxPromptPrefixChars: 25_000 },
  tools,
} satisfies Manifest;

/**
 * TEREMU_TEST_MOCKS (the firebase test script) swaps in the scripted model
 * so the integration suite and e2e never call Vertex. The engine refuses a
 * mock on Cloud Run outside the emulator, so this can never leak to prod.
 */
export const assistant = defineAssistant(manifest, process.env.TEREMU_TEST_MOCKS ? { model: mockModel(script) } : {});
