import { getFirestore } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { defineSecret } from "firebase-functions/params";
import Stripe from "stripe";

// Explicit alias so the exported secret refs don't force TS to name a
// deep internal type (TS2742) when other modules import them.
type SecretParam = ReturnType<typeof defineSecret>;
import { resumeAfterPlanChange } from "./email/planChange.js";
import type { SettingsCard } from "./models.js";
import { planOf, type Plan } from "./plan.js";
import { billingChanged, paymentCollected, paymentRefunded, type CollectedPayment, type RefundedPayment } from "./partners/hooks.js";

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

export function returnBase(origin: string | undefined): string {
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
 * Two callers: the owner (POST /billing/checkout) and the partner API,
 * for a restaurant the caller does not own (partners/checkout.ts) — no
 * `origin` there, so it returns to APP_URL, and `email` is whoever the
 * restaurant was opened for (absent = Checkout asks).
 *
 * Checkout is for NEW subscriptions only — a restaurant that already has
 * one changes plan through the customer portal (createPortalSession), or
 * a second live subscription would double-bill. The API layer enforces it.
 */
export async function createCheckoutSession(args: {
  rid: string;
  email: string | undefined;
  plan: PaidPlan;
  interval: BillingInterval;
  returnCard?: SettingsCard;
  origin: string | undefined;
  /** Rides on the subscription metadata (the partner API's `partnerId`). */
  partnerId?: string;
}): Promise<string> {
  const { rid, email, plan, interval, returnCard, origin, partnerId } = args;
  const db = getFirestore();
  const ref = db.collection("restaurants").doc(rid);
  const existingCustomer = (await ref.get()).get("stripeCustomerId") as string | undefined;
  const base = returnBase(origin);

  const session = await stripe().checkout.sessions.create(
    checkoutSessionParams({ rid, email, price: priceFor(plan, interval), interval, existingCustomer, base, returnCard, partnerId }),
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
  email: string | undefined;
  price: string;
  interval: BillingInterval;
  existingCustomer: string | undefined;
  base: string;
  /** The Settings card to land on afterwards (`?card=`), e.g. the email
   * card when the owner upgraded from its paywall. */
  returnCard?: SettingsCard;
  partnerId?: string;
}): Stripe.Checkout.SessionCreateParams {
  const { rid, email, price, interval, existingCustomer, base, returnCard, partnerId } = args;
  return {
    mode: "subscription",
    line_items: [{ price, quantity: 1 }],
    client_reference_id: rid,
    ...(existingCustomer
      ? { customer: existingCustomer, customer_update: { address: "auto", name: "auto" } }
      : email
        ? { customer_email: email }
        : {}),
    // Stripe copies this onto every invoice of the subscription, so a
    // renewal still says which restaurant paid and on what interval.
    subscription_data: { metadata: { rid, interval, ...(partnerId ? { partnerId } : {}) } },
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
  return planForPrice(sub.items.data[0]?.price?.id);
}

function planForPrice(priceId: string | undefined): PaidPlan {
  for (const plan of Object.keys(PRICE_ENV) as PaidPlan[]) {
    if (Object.values(PRICE_ENV[plan]).some((envName) => process.env[envName] === priceId)) {
      return plan;
    }
  }
  logger.warn("Stripe price not in configured ladder — defaulting to pro", { priceId });
  return "pro";
}

/** Stripe timestamps are seconds. */
const ms = (seconds: number): number => seconds * 1000;
const idOf = (ref: string | { id: string } | null | undefined): string | null =>
  typeof ref === "string" ? ref : (ref?.id ?? null);

/**
 * A paid invoice as the payment record wants it (partners/hooks.ts
 * `paymentCollected`), or null when no money was collected (a 100 %
 * coupon) or it is not in USD (every price is). Pure, like
 * checkoutSessionParams (test/billing-units.test.ts). `rid` is null when
 * the invoice's copy of the subscription metadata does not carry it — the
 * webhook then finds the restaurant by its Stripe customer.
 *
 * Plan, interval and period come from the line that charges the most: on
 * a mid-period upgrade that is the new plan's line, not the credit for
 * the old one.
 */
export function paymentFromInvoice(invoice: Stripe.Invoice): (Omit<CollectedPayment, "rid"> & { rid: string | null }) | null {
  if (invoice.amount_paid <= 0) return null;
  if (invoice.currency !== "usd") {
    logger.warn("Paid invoice not in USD — not recorded", { invoice: invoice.id, currency: invoice.currency });
    return null;
  }
  const line = [...invoice.lines.data].sort((a, b) => b.amount - a.amount)[0];
  const metadata = invoice.subscription_details?.metadata ?? {};
  const interval = line?.price?.recurring?.interval ?? metadata.interval;
  return {
    rid: metadata.rid || null,
    invoiceId: invoice.id,
    plan: planForPrice(line?.price?.id),
    interval: interval === "year" ? "year" : "month",
    amountCents: invoice.amount_paid,
    taxCents: invoice.tax ?? 0,
    paidAt: ms(invoice.status_transitions?.paid_at ?? invoice.created),
    periodEnd: line ? ms(line.period.end) : null,
    stripeChargeId: idOf(invoice.charge),
    stripePaymentIntentId: idOf(invoice.payment_intent),
  };
}

/**
 * The refunds a `charge.refunded` event reports (`paymentRefunded` skips
 * the ones it already has). With the refund list on the charge, each
 * succeeded refund under its own id; without it (newer API versions leave
 * it out) the one this event is about: the growth of `amount_refunded`,
 * under an id derived from the running total.
 */
export function refundsFromCharge(charge: Stripe.Charge, previousRefunded: number | undefined, at: number): RefundedPayment {
  const listed = charge.refunds?.data;
  const delta = charge.amount_refunded - (previousRefunded ?? 0);
  return {
    invoiceId: idOf(charge.invoice),
    stripeChargeId: charge.id,
    stripePaymentIntentId: idOf(charge.payment_intent),
    reason: "refund",
    refunds: listed?.length
      ? listed.filter((r) => r.status === "succeeded").map((r) => ({ id: r.id, amountCents: r.amount, at: ms(r.created) }))
      : delta > 0
        ? [{ id: `${charge.id}_${charge.amount_refunded}`, amountCents: delta, at }]
        : [],
  };
}

/** The restaurant a paid invoice belongs to when its metadata does not say. */
async function ridOfCustomer(customer: Stripe.Invoice["customer"]): Promise<string | null> {
  const id = idOf(customer);
  if (!id) return null;
  const snap = await getFirestore().collection("restaurants").where("stripeCustomerId", "==", id).limit(1).get();
  return snap.docs[0]?.id ?? null;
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
  const planInterval: BillingInterval = interval === "year" ? "year" : "month";
  // Where the paid period ends (epoch ms), beside the interval. Stripe moved
  // it from the subscription to its items in 2025; read whichever is there.
  const periodEndSeconds =
    (sub.current_period_end as number | undefined) ??
    (sub.items.data[0] as { current_period_end?: number } | undefined)?.current_period_end;
  await ref.set(
    {
      plan: to,
      planInterval,
      planPeriodEnd: to !== "free" && periodEndSeconds ? ms(periodEndSeconds) : null,
      stripeCustomerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      stripeSubscriptionId: sub.id,
      // "past_due" keeps the plan; the app shows the payment problem.
      subscriptionStatus: sub.status,
    },
    { merge: true },
  );
  logger.info("Applied subscription", { rid, status: sub.status });
  await billingChanged(rid, {
    plan: to,
    interval: planInterval,
    // Cancelled now, or set to end with the period it already paid for.
    canceledAt: to === "free" ? Date.now() : sub.cancel_at_period_end ? ms(sub.canceled_at ?? sub.created) : null,
  });
  await resumeAfterPlanChange(rid, from, to);
}

/**
 * Verify and process a Stripe webhook. Handles the subscription
 * lifecycle (created via checkout, renewed, cancelled). Idempotent:
 * every relevant event just re-derives plan state from the subscription.
 *
 * It also records money (docs/partner-api.md): a paid invoice becomes a
 * `payments` document, a refund or a lost dispute an entry on it. Those
 * never touch the plan — only the subscription events do. Subscribe the
 * endpoint to invoice.paid, charge.refunded and charge.dispute.closed.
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
      break;
    }
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.created":
      await applySubscription(event.data.object as Stripe.Subscription);
      break;
    case "invoice.paid": {
      const payment = paymentFromInvoice(event.data.object);
      const rid = payment && (payment.rid ?? (await ridOfCustomer(event.data.object.customer)));
      if (payment && rid) await paymentCollected({ ...payment, rid });
      else if (payment) logger.warn("Paid invoice without a restaurant — not recorded", { invoice: payment.invoiceId });
      break;
    }
    case "charge.refunded": {
      const previous = (event.data.previous_attributes as { amount_refunded?: number } | undefined)?.amount_refunded;
      await paymentRefunded(refundsFromCharge(event.data.object, previous, ms(event.created)));
      break;
    }
    case "charge.dispute.closed": {
      const dispute = event.data.object;
      if (dispute.status !== "lost") break;
      await paymentRefunded({
        invoiceId: null,
        stripeChargeId: idOf(dispute.charge),
        stripePaymentIntentId: idOf(dispute.payment_intent),
        reason: "dispute",
        refunds: [{ id: dispute.id, amountCents: dispute.amount, at: ms(event.created) }],
      });
      break;
    }
    default:
      // Unhandled event types are acknowledged (200) and ignored.
      break;
  }
}
