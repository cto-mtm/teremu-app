import { getFirestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { defineSecret } from "firebase-functions/params";
import Stripe from "stripe";

// Explicit alias so the exported secret refs don't force TS to name a
// deep internal type (TS2742) when other modules import them.
type SecretParam = ReturnType<typeof defineSecret>;
import { resumeAfterPlanChange } from "./email/planChange.js";
import { normalizeTaxId, sameTaxId, type SettingsCard } from "./models.js";
import type { CountryPack } from "./countries/types.js";
import { planOf, type Plan } from "./plan.js";

export const STRIPE_SECRET_KEY: SecretParam = defineSecret("STRIPE_SECRET_KEY");
export const STRIPE_WEBHOOK_SECRET: SecretParam = defineSecret("STRIPE_WEBHOOK_SECRET");

export type BillingInterval = "month" | "year";
export type PaidPlan = "pro" | "max";

const PRICE_ENV: Record<PaidPlan, Record<BillingInterval, string>> = {
  pro: { month: "STRIPE_PRICE_PRO_MONTHLY", year: "STRIPE_PRICE_PRO_YEARLY" },
  max: { month: "STRIPE_PRICE_MAX_MONTHLY", year: "STRIPE_PRICE_MAX_YEARLY" },
};

/** Whether live billing is wired up (else callers fall back to 501).
 * All four price IDs are required — a partially configured ladder would
 * 500 on whichever plan is missing, which is worse than a clean 501.
 * TEREMU_TEST_MOCKS (set by the firebase test script) forces "not
 * configured" so the suite is hermetic despite real local secrets. */
export function billingConfigured(): boolean {
  if (process.env.TEREMU_TEST_MOCKS) return false;
  return Boolean(
    process.env.STRIPE_SECRET_KEY &&
      Object.values(PRICE_ENV).every((byInterval) =>
        Object.values(byInterval).every((envName) => process.env[envName]),
      ),
  );
}

function stripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error("STRIPE_SECRET_KEY not set");
  // apiVersion omitted on purpose: pin it in the Stripe dashboard so a
  // library bump can't silently change behavior.
  return new Stripe(key);
}

function priceFor(plan: PaidPlan, interval: BillingInterval): string {
  const price = process.env[PRICE_ENV[plan][interval]];
  if (!price) throw new Error(`no Stripe price configured for ${plan}/${interval}`);
  return price;
}

function returnBase(origin: string | undefined): string {
  // Prefer the configured APP_URL; fall back to the request origin so
  // dev/preview builds return to wherever the user actually is.
  return (process.env.APP_URL || origin || "").replace(/\/+$/, "");
}

/**
 * Create a Checkout Session for a paid plan at the chosen interval.
 * Reuses the restaurant's Stripe customer if one exists so a re-subscribe
 * doesn't duplicate customers. `rid` rides along on both the session
 * (client_reference_id) and the subscription metadata, so every webhook
 * event maps back to exactly one restaurant.
 *
 * Checkout is for NEW subscriptions only — a restaurant that already has
 * one changes plan through the customer portal (createPortalSession), or
 * a second live subscription would double-bill. The API layer enforces it.
 */
export async function createCheckoutSession(args: {
  rid: string;
  email: string;
  plan: PaidPlan;
  interval: BillingInterval;
  returnCard?: SettingsCard;
  origin: string | undefined;
}): Promise<string> {
  const { rid, email, plan, interval, returnCard, origin } = args;
  const db = getFirestore();
  const ref = db.collection("restaurants").doc(rid);
  const existingCustomer = (await ref.get()).get("stripeCustomerId") as string | undefined;
  const base = returnBase(origin);

  const session = await stripe().checkout.sessions.create(
    checkoutSessionParams({ rid, email, price: priceFor(plan, interval), existingCustomer, base, returnCard }),
  );
  if (!session.url) throw new Error("Stripe returned no checkout URL");
  return session.url;
}

/**
 * The Checkout Session body, pure so the tax/address settings are
 * unit-tested without Stripe (test/billing-units.test.ts).
 *
 * Tax (docs/us-market-readiness.md A3): prices are tax-exclusive
 * everywhere ("taxes not included" on /pricing), so Stripe Tax computes
 * and adds US sales tax / EU VAT from the billing address it collects
 * here. Stripe Tax itself is switched on in the dashboard (Tier C); with
 * it off, `automatic_tax` makes the session fail loudly rather than
 * silently under-collect. EU businesses enter a VAT id for reverse
 * charge and for their invoice. An existing customer must let Checkout
 * refresh name and address, or Stripe refuses automatic tax for them.
 */
export function checkoutSessionParams(args: {
  rid: string;
  email: string;
  price: string;
  existingCustomer: string | undefined;
  base: string;
  /** The Settings card to land on afterwards (`?card=`), e.g. the email
   * card when the owner upgraded from its paywall. */
  returnCard?: SettingsCard;
}): Stripe.Checkout.SessionCreateParams {
  const { rid, email, price, existingCustomer, base, returnCard } = args;
  return {
    mode: "subscription",
    line_items: [{ price, quantity: 1 }],
    client_reference_id: rid,
    ...(existingCustomer
      ? { customer: existingCustomer, customer_update: { address: "auto", name: "auto" } }
      : { customer_email: email }),
    subscription_data: { metadata: { rid } },
    allow_promotion_codes: true,
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    tax_id_collection: { enabled: true },
    // The webhook is what actually flips the plan; these URLs just bring
    // the user back. ?billing=success lets Settings re-read the profile.
    success_url: `${base}/settings?billing=success${returnCard ? `&card=${returnCard}` : ""}`,
    cancel_url: `${base}/pricing?billing=cancelled`,
  };
}

/** Billing/customer portal so owners can change card, switch interval, or cancel. */
export async function createPortalSession(args: {
  rid: string;
  origin: string | undefined;
}): Promise<string | null> {
  const db = getFirestore();
  const customer = (await db.collection("restaurants").doc(args.rid).get()).get(
    "stripeCustomerId",
  ) as string | undefined;
  if (!customer) return null; // never subscribed — nothing to manage
  const session = await stripe().billingPortal.sessions.create({
    customer,
    return_url: `${returnBase(args.origin)}/settings`,
  });
  return session.url;
}

/**
 * Cancel a location's Stripe subscription immediately (used when the
 * owner deletes the restaurant — see DELETE /restaurants/:rid). A no-op
 * if billing isn't configured or the restaurant never subscribed; the
 * webhook's own `customer.subscription.deleted` handling is idempotent
 * with this, so there's no double-processing risk either way.
 */
export async function cancelSubscription(rid: string): Promise<void> {
  if (!billingConfigured()) return;
  const snap = await getFirestore().collection("restaurants").doc(rid).get();
  const subId = snap.get("stripeSubscriptionId") as string | undefined;
  if (!subId) return;
  try {
    await stripe().subscriptions.cancel(subId);
  } catch (err) {
    // Already-cancelled subscriptions (e.g. re-running a delete) throw —
    // deleting the restaurant should still proceed.
    logger.warn("Stripe subscription cancel failed (continuing)", { rid, subId, err });
  }
}

// ── The restaurant's tax id ↔ the Stripe customer's ─────────────────
// One tax id per restaurant (docs/client-feedback-2026-11-plan.md #4):
// Checkout's tax_id_collection gathers it for billing, Settings edits it
// for the OCR. Stripe → app on the webhook: a completed Checkout fills an
// empty field; `customer.tax_id.created` (Checkout, or an edit in the
// customer portal — a portal "edit" is a delete + create) is adopted only
// when the restaurant's id is empty or no longer on the customer. App →
// Stripe when the owner saves it (syncStripeTaxId).

/** A customer's tax id as Stripe lists it (the fields we use). */
export interface StripeTaxIdRow {
  id: string;
  type: string;
  value: string;
}

type StripeTaxIdMapping = NonNullable<CountryPack["stripeTaxId"]>;

/**
 * Pure: what to delete and create on the customer so it holds the
 * restaurant's id. Every row that already holds it (prefix-insensitive)
 * stays; only rows of the pack's own type that hold something else go —
 * an id of another type (a second EU VAT number…) is the customer's
 * business, not ours. A cleared id removes the pack-type rows. Without a
 * pack mapping nothing is touched.
 */
export function stripeTaxIdPlan(
  existing: StripeTaxIdRow[],
  next: string | null,
  mapping: StripeTaxIdMapping | undefined,
): { remove: string[]; create: { type: string; value: string } | null } {
  if (!mapping) return { remove: [], create: null };
  const matches = (r: StripeTaxIdRow) => Boolean(next) && sameTaxId(r.value, next);
  const remove = existing.filter((r) => r.type === mapping.type && !matches(r)).map((r) => r.id);
  if (!next || existing.some(matches)) return { remove, create: null };
  return { remove, create: { type: mapping.type, value: mapping.format(normalizeTaxId(next)) } };
}

/** Pure: the tax id a completed Checkout collected, if any. */
export function taxIdFromCheckout(session: Pick<Stripe.Checkout.Session, "customer_details">): string | null {
  const value = session.customer_details?.tax_ids?.find((t) => t.value)?.value;
  return value ? value.trim() : null;
}

/**
 * Pure: should a `customer.tax_id.created` event replace the restaurant's
 * id? Decided on the customer's CURRENT ids (Stripe does not order
 * events): a stale event — its id already deleted again — changes
 * nothing; the owner's id is kept while it is still on the customer (a
 * re-subscribe that collects a second id must not overwrite it); an empty
 * field, or an id the customer no longer has (edited in the portal), takes
 * the new one.
 */
export function shouldAdoptTaxId(
  event: Pick<StripeTaxIdRow, "id" | "value">,
  current: StripeTaxIdRow[],
  restaurantTaxId: string | null | undefined,
): boolean {
  if (!event.value || !current.some((r) => r.id === event.id)) return false;
  if (!restaurantTaxId) return true;
  return !current.some((r) => sameTaxId(r.value, restaurantTaxId));
}

/** The customer's current tax ids. Under the emulator with
 * TEREMU_TEST_MOCKS (the integration suite) it reads a fixture document
 * instead (`_testStripe/{customer}` → `{ taxIds: [...] }`), so the webhook
 * runs end to end without a Stripe call; never in a deployed function. */
async function listCustomerTaxIds(customer: string): Promise<StripeTaxIdRow[]> {
  if (process.env.TEREMU_TEST_MOCKS && process.env.FUNCTIONS_EMULATOR === "true") {
    const snap = await getFirestore().collection("_testStripe").doc(customer).get();
    return (snap.get("taxIds") as StripeTaxIdRow[] | undefined) ?? [];
  }
  const listed = await stripe().customers.listTaxIds(customer, { limit: 20 });
  return listed.data.map((t) => ({ id: t.id, type: t.type, value: t.value }));
}

/**
 * Write the restaurant's tax id to its Stripe customer (Settings save).
 * Best effort: no billing, no customer, or a Stripe refusal (a value its
 * own validation rejects) is logged and the Settings save still stands.
 */
export async function syncStripeTaxId(
  rid: string,
  taxId: string | null,
  pack: Pick<CountryPack, "stripeTaxId">,
): Promise<void> {
  if (!billingConfigured()) return;
  const customer = (await getFirestore().collection("restaurants").doc(rid).get()).get("stripeCustomerId") as
    | string
    | undefined;
  if (!customer) return;
  try {
    const plan = stripeTaxIdPlan(await listCustomerTaxIds(customer), taxId, pack.stripeTaxId);
    // Create first: a refused value leaves the old id in place.
    if (plan.create) {
      await stripe().customers.createTaxId(customer, {
        type: plan.create.type as Stripe.CustomerCreateTaxIdParams.Type,
        value: plan.create.value,
      });
    }
    for (const id of plan.remove) await stripe().customers.deleteTaxId(customer, id);
  } catch (err) {
    logger.warn("Stripe tax id sync failed (Settings value kept)", { rid, err });
  }
}

/** Checkout → app: fill the restaurant's tax id only while it is empty. */
async function adoptCheckoutTaxId(rid: string, value: string): Promise<void> {
  const ref = getFirestore().collection("restaurants").doc(rid);
  await getFirestore().runTransaction(async (tx) => {
    if ((await tx.get(ref)).get("taxId")) return;
    tx.set(ref, { taxId: value }, { merge: true });
  });
}

/** `customer.tax_id.created` → every restaurant billed to that customer. */
async function onTaxIdCreated(row: Stripe.TaxId): Promise<void> {
  const customer = typeof row.customer === "string" ? row.customer : row.customer?.id;
  if (!customer || !row.value) return;
  const owners = await getFirestore().collection("restaurants").where("stripeCustomerId", "==", customer).limit(5).get();
  if (owners.empty) return;
  const current = await listCustomerTaxIds(customer);
  await Promise.all(
    owners.docs.map(async (d) => {
      if (shouldAdoptTaxId({ id: row.id, value: row.value }, current, d.get("taxId") as string | null | undefined)) {
        await d.ref.set({ taxId: row.value }, { merge: true });
      }
    }),
  );
}

// ── Webhook ─────────────────────────────────────────────────────────

/** Subscription statuses that keep the tier that was bought:
 *
 *   active, trialing   paid (or in a trial)
 *   past_due           a renewal failed and Stripe is retrying (~3 weeks
 *                      by default) — a card problem must not re-cap a
 *                      paying restaurant mid-retry (decided 2026-10-29,
 *                      docs/business-model.md §3)
 *
 * Everything else is Free: canceled; unpaid (the retries ran out);
 * incomplete / incomplete_expired (the first payment never completed);
 * paused (collection paused on purpose). */
const PAID_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set(["active", "trialing", "past_due"]);

/** subscription state → our plan: dead → free, else the tier whose
 * price was actually bought. An unrecognized price falls back to "pro"
 * (fail-open to the cheaper tier, logged for investigation). Pure apart
 * from the price ids in the environment (test/billing-units.test.ts). */
export function planFromSubscription(sub: Stripe.Subscription): Plan {
  if (!PAID_STATUSES.has(sub.status)) return "free";
  const priceId = sub.items.data[0]?.price?.id;
  for (const plan of Object.keys(PRICE_ENV) as PaidPlan[]) {
    if (Object.values(PRICE_ENV[plan]).some((envName) => process.env[envName] === priceId)) {
      return plan;
    }
  }
  logger.warn("Stripe price not in configured ladder — defaulting to pro", { priceId });
  return "pro";
}

async function applySubscription(sub: Stripe.Subscription): Promise<void> {
  const rid = sub.metadata?.rid;
  if (!rid) {
    logger.warn("Stripe subscription without rid metadata", { sub: sub.id });
    return;
  }
  // Stripe does not guarantee event ordering: a delayed `updated` event
  // processed after `deleted` would re-apply its stale active status and
  // resurrect a cancelled plan. Re-fetch so every event applies the
  // subscription's CURRENT state; on failure fall back to the snapshot
  // (Stripe retries non-2xx deliveries anyway).
  try {
    const fresh = await stripe().subscriptions.retrieve(sub.id);
    if (!fresh.metadata?.rid) fresh.metadata = { ...fresh.metadata, rid };
    sub = fresh;
  } catch (err) {
    logger.warn("Could not re-fetch subscription — applying event snapshot", { sub: sub.id, err });
  }
  const interval = sub.items.data[0]?.price?.recurring?.interval;
  const ref = getFirestore().collection("restaurants").doc(rid);
  const from = planOf((await ref.get()).get("plan"));
  const to = planFromSubscription(sub);
  await ref.set(
    {
      plan: to,
      planInterval: interval === "year" ? "year" : "month",
      stripeCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      stripeSubscriptionId: sub.id,
      // "past_due" keeps the plan; the app shows the payment problem.
      subscriptionStatus: sub.status,
    },
    { merge: true },
  );
  logger.info("Applied subscription", { rid, status: sub.status });
  await resumeAfterPlanChange(rid, from, to);
}

/**
 * Verify and process a Stripe webhook. Handles the subscription
 * lifecycle (created via checkout, renewed, cancelled). Idempotent:
 * every relevant event just re-derives plan state from the subscription.
 */
export async function handleWebhook(rawBody: Buffer, signature: string): Promise<void> {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw new Error("STRIPE_WEBHOOK_SECRET not set");
  const event = stripe().webhooks.constructEvent(rawBody, signature, secret);

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.subscription) {
        const sub = await stripe().subscriptions.retrieve(
          typeof session.subscription === "string" ? session.subscription : session.subscription.id,
        );
        // The subscription may not yet carry rid if metadata lagged —
        // fall back to the session's client_reference_id.
        if (!sub.metadata?.rid && session.client_reference_id) {
          sub.metadata = { ...sub.metadata, rid: session.client_reference_id };
        }
        await applySubscription(sub);
      }
      // The billing country Checkout collected (A3): shown nowhere yet,
      // kept so tax reporting and the US/EU split don't need a Stripe
      // round trip. The subscription doc is the plan's source of truth;
      // this is a side fact on the same restaurant.
      const country = session.customer_details?.address?.country;
      if (session.client_reference_id && country) {
        await getFirestore()
          .collection("restaurants")
          .doc(session.client_reference_id)
          .set({ billingCountry: country.toUpperCase() }, { merge: true });
      }
      // The tax id Checkout collected prefills the restaurant's (Settings,
      // OCR) — never over one the owner already set.
      const taxId = taxIdFromCheckout(session);
      if (session.client_reference_id && taxId) await adoptCheckoutTaxId(session.client_reference_id, taxId);
      break;
    }
    case "customer.tax_id.created":
      // Only "created": "updated" fires for verification status, and a
      // portal edit arrives as delete + create.
      await onTaxIdCreated(event.data.object as Stripe.TaxId);
      break;
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.created":
      await applySubscription(event.data.object as Stripe.Subscription);
      break;
    default:
      // Unhandled event types are acknowledged (200) and ignored.
      break;
  }
}
