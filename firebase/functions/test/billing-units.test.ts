import { afterEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { checkoutSessionParams, planFromSubscription, shouldAdoptTaxId, stripeTaxIdPlan, taxIdFromCheckout } from "../src/billing.js";

/**
 * Pure: the Checkout Session body (docs/us-market-readiness.md A3). The
 * emulator suite can only prove the 501 path (billing is "not
 * configured" under TEREMU_TEST_MOCKS), so the tax and address settings
 * are pinned here.
 */
describe("checkoutSessionParams", () => {
  const base = { rid: "r1", email: "owner@example.com", price: "price_pro_month", base: "https://app.example" };

  it("collects a billing address and tax id and lets Stripe Tax add the tax", () => {
    const p = checkoutSessionParams({ ...base, existingCustomer: undefined });
    expect(p.automatic_tax).toEqual({ enabled: true });
    expect(p.billing_address_collection).toBe("required");
    expect(p.tax_id_collection).toEqual({ enabled: true });
    expect(p.customer_email).toBe("owner@example.com");
    expect(p.customer).toBeUndefined();
    expect(p.client_reference_id).toBe("r1");
    expect(p.subscription_data?.metadata).toEqual({ rid: "r1" });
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
 * Pure: the restaurant has ONE tax id, shared with its Stripe customer
 * (docs/client-feedback-2026-11-plan.md #4). What a Settings save deletes
 * and creates on the customer, and what a completed Checkout prefills.
 */
describe("stripeTaxIdPlan", () => {
  const vat = { type: "eu_vat", format: (n: string) => (n.startsWith("ES") ? n : `ES${n}`) };
  const rows = [
    { id: "txi_1", type: "eu_vat", value: "ESB12345674" },
    { id: "txi_2", type: "eu_vat", value: "ESA11111111" },
    { id: "txi_3", type: "es_cif", value: "B12345674" },
    { id: "txi_4", type: "gb_vat", value: "GB123456789" },
  ];

  it("keeps every row that holds the id and removes only pack-type rows that do not", () => {
    expect(stripeTaxIdPlan(rows, "B-12345674", vat)).toEqual({ remove: ["txi_2"], create: null });
  });

  it("creates the new id in Stripe's shape and removes the pack-type rows it replaces", () => {
    expect(stripeTaxIdPlan(rows, "b-99999999", vat)).toEqual({
      remove: ["txi_1", "txi_2"],
      create: { type: "eu_vat", value: "ESB99999999" },
    });
    const ein = { type: "us_ein", format: (n: string) => `${n.slice(0, 2)}-${n.slice(2)}` };
    expect(stripeTaxIdPlan([], "123456789", ein)).toEqual({ remove: [], create: { type: "us_ein", value: "12-3456789" } });
  });

  it("does not double a prefix already typed", () => {
    expect(stripeTaxIdPlan([], "ESB99999999", vat).create).toEqual({ type: "eu_vat", value: "ESB99999999" });
  });

  it("a cleared id removes only the pack-type rows", () => {
    expect(stripeTaxIdPlan(rows, null, vat)).toEqual({ remove: ["txi_1", "txi_2"], create: null });
  });

  it("touches nothing without a pack mapping", () => {
    expect(stripeTaxIdPlan(rows, "B99999999", undefined)).toEqual({ remove: [], create: null });
    expect(stripeTaxIdPlan(rows, null, undefined)).toEqual({ remove: [], create: null });
  });
});

describe("shouldAdoptTaxId (customer.tax_id.created)", () => {
  const owner = { id: "txi_owner", type: "eu_vat", value: "ESB12345674" };
  const fresh = { id: "txi_new", type: "eu_vat", value: "ESA11111111" };

  it("fills an empty restaurant id", () => {
    expect(shouldAdoptTaxId(fresh, [fresh], null)).toBe(true);
  });

  it("keeps the owner's id while the customer still has it (re-subscribe collecting a second one)", () => {
    expect(shouldAdoptTaxId(fresh, [owner, fresh], "B-12345674")).toBe(false);
  });

  it("takes the new id once the owner's is gone from the customer (portal edit)", () => {
    expect(shouldAdoptTaxId(fresh, [fresh], "B12345674")).toBe(true);
  });

  it("ignores a stale event whose id was deleted again", () => {
    expect(shouldAdoptTaxId(fresh, [owner], null)).toBe(false);
  });
});

describe("taxIdFromCheckout", () => {
  it("reads the first collected tax id", () => {
    const session = { customer_details: { tax_ids: [{ type: "eu_vat", value: " ESB12345674 " }] } } as unknown as Stripe.Checkout.Session;
    expect(taxIdFromCheckout(session)).toBe("ESB12345674");
  });

  it("is null when Checkout collected none", () => {
    expect(taxIdFromCheckout({ customer_details: null } as unknown as Stripe.Checkout.Session)).toBeNull();
    expect(taxIdFromCheckout({ customer_details: { tax_ids: [] } } as unknown as Stripe.Checkout.Session)).toBeNull();
  });
});
