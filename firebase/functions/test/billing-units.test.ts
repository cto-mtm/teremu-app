import { afterEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { checkoutSessionParams, paymentFromInvoice, planFromSubscription, refundsFromCharge } from "../src/billing.js";

/**
 * Pure: the Checkout Session body (docs/us-market-readiness.md A3). The
 * emulator suite can only prove the 501 path (billing is "not
 * configured" under TEREMU_TEST_MOCKS), so the tax and address settings
 * are pinned here.
 */
describe("checkoutSessionParams", () => {
  const base = { rid: "r1", email: "owner@example.com", price: "price_pro_month", interval: "month" as const, base: "https://app.example" };

  it("collects a billing address and tax id and lets Stripe Tax add the tax", () => {
    const p = checkoutSessionParams({ ...base, existingCustomer: undefined });
    expect(p.automatic_tax).toEqual({ enabled: true });
    expect(p.billing_address_collection).toBe("required");
    expect(p.tax_id_collection).toEqual({ enabled: true });
    expect(p.customer_email).toBe("owner@example.com");
    expect(p.customer).toBeUndefined();
    expect(p.client_reference_id).toBe("r1");
    // On the subscription, so every later invoice (a renewal) carries them.
    expect(p.subscription_data?.metadata).toEqual({ rid: "r1", interval: "month" });
  });

  it("for a restaurant the caller does not own (the partner API): the partner id rides along, and no email is fine", () => {
    const p = checkoutSessionParams({ ...base, email: undefined, interval: "year", existingCustomer: undefined, partnerId: "partner-1" });
    expect(p.subscription_data?.metadata).toEqual({ rid: "r1", interval: "year", partnerId: "partner-1" });
    expect(p.customer_email).toBeUndefined();
    expect(p.customer).toBeUndefined();
    expect(p.success_url).toBe("https://app.example/settings?billing=success");
  });

  it("lets Checkout refresh an existing customer's address and name (required for automatic tax)", () => {
    const p = checkoutSessionParams({ ...base, existingCustomer: "cus_123" });
    expect(p.customer).toBe("cus_123");
    expect(p.customer_email).toBeUndefined();
    expect(p.customer_update).toEqual({ address: "auto", name: "auto" });
    expect(p.automatic_tax).toEqual({ enabled: true });
  });

  it("returns to Settings on success and to pricing on cancel", () => {
    const p = checkoutSessionParams({ ...base, existingCustomer: undefined });
    expect(p.success_url).toBe("https://app.example/settings?billing=success");
    expect(p.cancel_url).toBe("https://app.example/pricing?billing=cancelled");
  });

  it("lands on the Settings card the upgrade came from", () => {
    const p = checkoutSessionParams({ ...base, existingCustomer: undefined, returnCard: "email" });
    expect(p.success_url).toBe("https://app.example/settings?billing=success&card=email");
    expect(p.cancel_url).toBe("https://app.example/pricing?billing=cancelled");
  });
});

/**
 * Pure apart from the price ids in the environment: which Stripe statuses
 * keep the tier that was bought (decided 2026-10-29 — a failing renewal
 * keeps the plan while Stripe retries; docs/business-model.md §3).
 */
describe("planFromSubscription", () => {
  afterEach(() => vi.unstubAllEnvs());

  const sub = (status: string, price = "price_max_month") =>
    ({ status, items: { data: [{ price: { id: price } }] } }) as unknown as Stripe.Subscription;

  it("keeps the bought tier while active, trialing or past due", () => {
    vi.stubEnv("STRIPE_PRICE_MAX_MONTHLY", "price_max_month");
    for (const status of ["active", "trialing", "past_due"]) expect(planFromSubscription(sub(status)), status).toBe("max");
  });

  it("drops to free once the subscription is dead, unpaid, never paid or paused", () => {
    vi.stubEnv("STRIPE_PRICE_MAX_MONTHLY", "price_max_month");
    for (const status of ["canceled", "unpaid", "incomplete", "incomplete_expired", "paused"]) {
      expect(planFromSubscription(sub(status)), status).toBe("free");
    }
  });

  it("falls back to pro for a price outside the configured ladder", () => {
    expect(planFromSubscription(sub("active", "price_unknown"))).toBe("pro");
  });
});

/**
 * Pure: what the webhook records for a paid invoice and for a refund
 * (docs/partner-api.md). The HTTP path is in partners-payments.test.ts.
 */
describe("paymentFromInvoice", () => {
  afterEach(() => vi.unstubAllEnvs());

  const line = (amount: number, price: string, interval: string, end: number) => ({ amount, period: { start: 0, end }, price: { id: price, recurring: { interval } } });
  const invoice = (over: Record<string, unknown> = {}) =>
    ({
      id: "in_1",
      amount_paid: 6254,
      tax: 354,
      currency: "usd",
      created: 100,
      status_transitions: { paid_at: 200 },
      charge: "ch_1",
      payment_intent: { id: "pi_1" },
      subscription_details: { metadata: { rid: "r1", interval: "month" } },
      lines: { data: [line(5900, "price_max_month", "month", 5000)] },
      ...over,
    }) as unknown as Stripe.Invoice;

  it("reads the amount, the tax, the plan and interval of the line, and the ids a refund will name", () => {
    vi.stubEnv("STRIPE_PRICE_MAX_MONTHLY", "price_max_month");
    expect(paymentFromInvoice(invoice())).toEqual({
      rid: "r1", invoiceId: "in_1", plan: "max", interval: "month", amountCents: 6254, taxCents: 354,
      paidAt: 200_000, periodEnd: 5_000_000, stripeChargeId: "ch_1", stripePaymentIntentId: "pi_1",
    });
  });

  it("takes plan and period from the line that charges, not from a proration credit", () => {
    vi.stubEnv("STRIPE_PRICE_PRO_MONTHLY", "price_pro_month");
    vi.stubEnv("STRIPE_PRICE_MAX_YEARLY", "price_max_year");
    const upgrade = invoice({ lines: { data: [line(-1900, "price_pro_month", "month", 5000), line(59000, "price_max_year", "year", 9000)] } });
    expect(paymentFromInvoice(upgrade)).toMatchObject({ plan: "max", interval: "year", periodEnd: 9_000_000 });
  });

  it("falls back to the subscription metadata for the interval, and leaves the restaurant open when unnamed", () => {
    const bare = invoice({ subscription_details: { metadata: { interval: "year" } }, lines: { data: [{ amount: 5900, period: { start: 0, end: 5000 } }] }, tax: null });
    expect(paymentFromInvoice(bare)).toMatchObject({ rid: null, interval: "year", taxCents: 0 });
    expect(paymentFromInvoice(invoice({ subscription_details: null }))).toMatchObject({ rid: null, interval: "month" });
  });

  it("is nothing when no money was collected, or not in USD", () => {
    expect(paymentFromInvoice(invoice({ amount_paid: 0 }))).toBeNull();
    expect(paymentFromInvoice(invoice({ currency: "eur" }))).toBeNull();
  });
});

describe("refundsFromCharge", () => {
  const charge = (over: Record<string, unknown> = {}) =>
    ({ id: "ch_1", invoice: "in_1", payment_intent: "pi_1", amount_refunded: 1500, ...over }) as unknown as Stripe.Charge;

  it("lists each succeeded refund under its own id", () => {
    const refunds = { data: [{ id: "re_1", amount: 1000, created: 10, status: "succeeded" }, { id: "re_2", amount: 500, created: 20, status: "succeeded" }, { id: "re_3", amount: 99, created: 30, status: "failed" }] };
    expect(refundsFromCharge(charge({ refunds }), 1000, 99_000)).toEqual({
      invoiceId: "in_1", stripeChargeId: "ch_1", stripePaymentIntentId: "pi_1", reason: "refund",
      refunds: [{ id: "re_1", amountCents: 1000, at: 10_000 }, { id: "re_2", amountCents: 500, at: 20_000 }],
    });
  });

  it("without the list, reports the growth of amount_refunded once", () => {
    expect(refundsFromCharge(charge(), 1000, 99_000).refunds).toEqual([{ id: "ch_1_1500", amountCents: 500, at: 99_000 }]);
    expect(refundsFromCharge(charge(), undefined, 99_000).refunds).toEqual([{ id: "ch_1_1500", amountCents: 1500, at: 99_000 }]);
    expect(refundsFromCharge(charge(), 1500, 99_000).refunds).toEqual([]);
  });
});
