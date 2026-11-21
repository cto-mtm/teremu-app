import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { productAccountSchema, productPaymentSchema, type PaymentDoc, type ProductAccount, type ProductPayment } from "../src/models";
import { toPayment } from "../src/partners/payments";
import { clearAuth, clearFirestore, makeOwner, partner, postWebhook, stripeEvent, uniqueId } from "./helpers";

/**
 * Money in the partner API (docs/partner-api.md): the Stripe webhook
 * records every paid invoice in `payments`, refunds and lost disputes
 * land on that document, and GET /partner/payments reports the ones on
 * accounts in the feed. Events are signed locally (helpers `postWebhook`),
 * like billing.test.ts — no call to Stripe.
 */

const db = () => getFirestore();
const DAY = 86_400;
const seconds = () => Math.floor(Date.now() / 1000);

async function openAccount(): Promise<string> {
  const res = await partner("/partner/accounts", {
    method: "POST",
    body: {
      plan: "pro", businessName: "Casa Lola", ownerName: "Lola Ficticia", ownerEmail: `lola-${uniqueId()}@example.com`,
      whatsapp: null, partnerId: "partner-1", managerId: null, source: "rep",
    },
  });
  expect(res.status).toBe(201);
  return res.body.accountId as string;
}

interface Paid {
  rid?: string;
  id?: string;
  amount?: number;
  tax?: number;
  interval?: "month" | "year";
  periodEnd?: number;
  customer?: string;
  currency?: string;
}

/** An `invoice.paid` event for one subscription line; returns the ids to refund against. */
async function pay(args: Paid): Promise<{ invoiceId: string; chargeId: string }> {
  const { rid, id = `in_${uniqueId()}`, amount = 3900, tax = 0, interval = "month", periodEnd = seconds() + 30 * DAY, customer = `cus_${uniqueId()}`, currency = "usd" } = args;
  const chargeId = `ch_${id}`;
  const res = await postWebhook(
    stripeEvent("invoice.paid", {
      id,
      object: "invoice",
      amount_paid: amount,
      tax,
      currency,
      customer,
      created: seconds(),
      status_transitions: { paid_at: seconds() },
      charge: chargeId,
      payment_intent: `pi_${id}`,
      subscription_details: { metadata: rid ? { rid, interval } : {} },
      lines: { data: [{ amount: amount - tax, proration: false, period: { start: seconds(), end: periodEnd }, price: { id: "price_test", recurring: { interval } } }] },
    }),
  );
  expect(res.status).toBe(200);
  return { invoiceId: id, chargeId };
}

const refundEvent = (chargeId: string, refunds: { id: string; amount: number }[], invoice: string | null = null) =>
  postWebhook(
    stripeEvent("charge.refunded", {
      id: chargeId,
      object: "charge",
      invoice,
      payment_intent: null,
      amount_refunded: refunds.reduce((sum, r) => sum + r.amount, 0),
      refunds: { data: refunds.map((r) => ({ ...r, object: "refund", status: "succeeded", created: seconds() })) },
    }),
  );

const paymentsFeed = async (since?: string): Promise<ProductPayment[]> => {
  const res = await partner<{ payments: unknown[] }>(`/partner/payments${since ? `?since=${encodeURIComponent(since)}` : ""}`);
  expect(res.status).toBe(200);
  return res.body.payments.map((p) => productPaymentSchema.parse(p));
};
const account = async (rid: string): Promise<ProductAccount> => {
  const res = await partner<{ accounts: unknown[] }>("/partner/accounts");
  return res.body.accounts.map((a) => productAccountSchema.parse(a)).find((a) => a.accountId === rid)!;
};

beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
});

describe("the Stripe webhook records money", () => {
  it("a paid invoice becomes a payment in the feed and starts the account's paid period", async () => {
    const rid = await openAccount();
    const periodEnd = seconds() + 365 * DAY;
    const { invoiceId } = await pay({ rid, amount: 41340, tax: 2340, interval: "year", periodEnd });

    const stored = (await db().doc(`payments/${invoiceId}`).get()).data() as PaymentDoc;
    expect(stored).toMatchObject({ rid, plan: "pro", interval: "year", amountCents: 41340, taxCents: 2340, currency: "USD", rail: "card", attributed: true, refunds: [] });

    const [payment] = await paymentsFeed();
    expect(payment).toMatchObject({
      product: "teremu", paymentId: invoiceId, accountId: rid, plan: "pro", interval: "year",
      amountCents: 39000, // what Teremu collected for itself: the sales tax is left out
      feeCents: 0, currency: "USD", rail: "card", refunds: [],
    });

    const acct = await account(rid);
    expect(acct).toMatchObject({ plan: "pro", interval: "year", firstPaidAt: payment.paidAt, periodEnd: new Date(periodEnd * 1000).toISOString(), canceledAt: null });
    // Recording money never decides the plan: only subscription events do.
    expect((await db().doc(`restaurants/${rid}`).get()).get("plan")).toBe("free");
  });

  it("records a redelivered event once, and a renewal as a second payment that moves the period", async () => {
    const rid = await openAccount();
    const first = await pay({ rid, periodEnd: seconds() + 30 * DAY });
    await pay({ rid, id: first.invoiceId, periodEnd: seconds() + 30 * DAY });
    expect(await paymentsFeed()).toHaveLength(1);
    const afterFirst = await account(rid);

    const renewalEnd = seconds() + 60 * DAY;
    await pay({ rid, periodEnd: renewalEnd });
    expect(await paymentsFeed()).toHaveLength(2);
    const afterRenewal = await account(rid);
    expect(afterRenewal.firstPaidAt).toBe(afterFirst.firstPaidAt);
    expect(afterRenewal.periodEnd).toBe(new Date(renewalEnd * 1000).toISOString());
    expect(afterRenewal.updatedAt >= afterFirst.updatedAt).toBe(true);
  });

  it("finds the restaurant by its Stripe customer when the invoice does not name it", async () => {
    const rid = await openAccount();
    await db().doc(`restaurants/${rid}`).set({ stripeCustomerId: "cus_known" }, { merge: true });
    const { invoiceId } = await pay({ customer: "cus_known" });
    expect((await db().doc(`payments/${invoiceId}`).get()).get("rid")).toBe(rid);
    // …and records nothing for a customer nobody knows, or for no money, or another currency.
    for (const odd of [{ customer: "cus_stranger" }, { rid, amount: 0 }, { rid, currency: "eur" }]) {
      const { invoiceId: skipped } = await pay(odd);
      expect((await db().doc(`payments/${skipped}`).get()).exists).toBe(false);
    }
  });

  it("records a restaurant outside the feed too, and never reports it", async () => {
    const own = await makeOwner({ uid: `solo-${uniqueId()}`, email: `solo-${uniqueId()}@example.com` });
    const { invoiceId } = await pay({ rid: own.rid });
    expect((await db().doc(`payments/${invoiceId}`).get()).get("attributed")).toBe(false);
    expect(await paymentsFeed()).toEqual([]);
  });

  it("a partial refund is an entry on the payment; the paid period stands", async () => {
    const rid = await openAccount();
    const { invoiceId, chargeId } = await pay({ rid, amount: 3900 });
    const before = (await paymentsFeed())[0];
    await new Promise((r) => setTimeout(r, 5));

    expect((await refundEvent(chargeId, [{ id: "re_1", amount: 1000 }])).status).toBe(200);
    expect((await refundEvent(chargeId, [{ id: "re_1", amount: 1000 }])).status).toBe(200); // redelivered

    const [payment] = await paymentsFeed();
    expect(payment.paymentId).toBe(invoiceId);
    expect(payment.refunds).toEqual([{ id: "re_1", amountCents: 1000, at: expect.any(String), reason: "refund" }]);
    expect(payment.updatedAt > before.updatedAt).toBe(true);
    expect(await paymentsFeed(payment.updatedAt)).toHaveLength(1); // the cursor is inclusive
    expect((await account(rid)).canceledAt).toBeNull();
  });

  it("a full refund ends the paid period now", async () => {
    const rid = await openAccount();
    const { chargeId, invoiceId } = await pay({ rid, amount: 4134, tax: 234 });
    // Matched by the invoice id here, by the stored charge id above.
    await refundEvent("ch_other", [{ id: "re_a", amount: 2000 }, { id: "re_b", amount: 2134 }], invoiceId);
    expect(chargeId).not.toBe("ch_other");

    const [payment] = await paymentsFeed();
    expect(payment.amountCents).toBe(3900);
    expect(payment.refunds.map((r) => r.amountCents).reduce((a, b) => a + b, 0)).toBe(3900);
    const acct = await account(rid);
    expect(acct.canceledAt).not.toBeNull();
    expect(Date.parse(acct.periodEnd!)).toBeLessThanOrEqual(Date.now());
  });

  it("a lost dispute is an entry with reason `dispute`; one that is won is nothing", async () => {
    const rid = await openAccount();
    const { chargeId } = await pay({ rid, amount: 3900 });
    const dispute = (status: string) =>
      postWebhook(stripeEvent("charge.dispute.closed", { id: `dp_${status}`, object: "dispute", status, amount: 3900, charge: chargeId, payment_intent: null }));

    expect((await dispute("won")).status).toBe(200);
    expect((await paymentsFeed())[0].refunds).toEqual([]);
    expect((await dispute("lost")).status).toBe(200);
    expect((await paymentsFeed())[0].refunds).toEqual([{ id: "dp_lost", amountCents: 3900, at: expect.any(String), reason: "dispute" }]);
    expect((await account(rid)).canceledAt).not.toBeNull();
  });

  it("acknowledges a refund for a charge it never recorded", async () => {
    expect((await refundEvent("ch_unknown", [{ id: "re_x", amount: 500 }])).status).toBe(200);
    expect((await db().collection("payments").get()).size).toBe(0);
  });

  it("a subscription event stores the period end beside the interval, and a cancellation reaches the feed", async () => {
    const rid = await openAccount();
    await pay({ rid });
    const periodEnd = seconds() + 30 * DAY;
    const subscription = (status: string, type: string) =>
      postWebhook(
        stripeEvent(type, {
          id: "sub_partner_test", object: "subscription", status, customer: "cus_partner_test", metadata: { rid },
          current_period_end: periodEnd, cancel_at_period_end: false, canceled_at: null, created: seconds(),
          items: { data: [{ price: { id: "price_test", recurring: { interval: "month" } } }] },
        }),
      );

    expect((await subscription("active", "customer.subscription.updated")).status).toBe(200);
    const rest = await db().doc(`restaurants/${rid}`).get();
    expect(rest.get("plan")).toBe("pro");
    expect(rest.get("planInterval")).toBe("month");
    expect(rest.get("planPeriodEnd")).toBe(periodEnd * 1000);
    expect((await account(rid)).canceledAt).toBeNull();

    expect((await subscription("canceled", "customer.subscription.deleted")).status).toBe(200);
    const gone = await db().doc(`restaurants/${rid}`).get();
    expect(gone.get("plan")).toBe("free");
    expect(gone.get("planPeriodEnd")).toBeNull();
    const acct = await account(rid);
    expect(acct.plan).toBe("pro"); // the plan it paid for; Free is never reported
    expect(acct.canceledAt).not.toBeNull();
    expect(Date.parse(acct.periodEnd!)).toBeLessThanOrEqual(Date.now());
  });
});

/** Pure: the wire shape leaves the sales tax out, refunds included. */
describe("toPayment", () => {
  const doc = (over: Partial<PaymentDoc> = {}): PaymentDoc => ({
    rid: "r1", plan: "max", interval: "month", amountCents: 6254, taxCents: 354, currency: "USD", rail: "card",
    paidAt: 1_700_000_000_000, periodEnd: null, refunds: [], attributed: true, stripeChargeId: null, stripePaymentIntentId: null,
    updatedAt: 1_700_000_000_000, ...over,
  });
  const refund = (id: string, amountCents: number) => ({ id, amountCents, at: 1_700_000_100_000, reason: "refund" as const });

  it("reports the amount net of tax", () => {
    expect(toPayment("in_1", doc()).amountCents).toBe(5900);
    expect(toPayment("in_1", doc({ taxCents: 0 })).amountCents).toBe(6254);
  });

  it("converts refunds on the running total, so a full refund is exactly the net amount", () => {
    const thirds = toPayment("in_1", doc({ refunds: [refund("a", 2085), refund("b", 2085), refund("c", 2084)] })).refunds;
    expect(thirds.map((r) => r.amountCents).reduce((a, b) => a + b, 0)).toBe(5900);
    expect(thirds.map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("never reports more refunded than was paid (a dispute lost after a refund)", () => {
    const over = toPayment("in_1", doc({ refunds: [refund("a", 6254), { ...refund("dp", 6254), reason: "dispute" }] })).refunds;
    expect(over).toEqual([{ id: "a", amountCents: 5900, at: new Date(1_700_000_100_000).toISOString(), reason: "refund" }]);
  });
});
