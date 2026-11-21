import { getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import {
  partnerBlockSchema,
  paymentDocSchema,
  productPaymentSchema,
  type PartnerBlock,
  type PaymentDoc,
  type ProductPayment,
} from "../models.js";
import { FEED_PAGE, iso } from "./accounts.js";

/**
 * The payment record (docs/partner-api.md): `payments/{stripe invoice id}`,
 * one document per collected payment of ANY restaurant, written by the
 * Stripe webhook through hooks.ts, with its refunds and lost disputes.
 * `attributed` is copied from the restaurant when it pays; the payments
 * feed reports only those. Teremu has no manual rail (routes.ts answers
 * 422), so `rail` is always `card`.
 */

/** A paid Stripe invoice, as billing.ts read it. Amounts are what was charged, tax included. */
export interface CollectedPayment {
  rid: string;
  invoiceId: string;
  plan: PaymentDoc["plan"];
  interval: PaymentDoc["interval"];
  amountCents: number;
  taxCents: number;
  paidAt: number;
  periodEnd: number | null;
  stripeChargeId: string | null;
  stripePaymentIntentId: string | null;
}

/** Money that went back on one payment; the ids are how to find it. */
export interface RefundedPayment {
  invoiceId: string | null;
  stripeChargeId: string | null;
  stripePaymentIntentId: string | null;
  reason: "refund" | "dispute";
  refunds: { id: string; amountCents: number; at: number }[];
}

const payments = () => getFirestore().collection("payments");
const refunded = (pay: Pick<PaymentDoc, "refunds">): number => pay.refunds.reduce((sum, r) => sum + r.amountCents, 0);

/**
 * Record a collected payment, once (Stripe redelivers events), and move
 * what the accounts feed reports for a restaurant that is in it: the plan
 * and interval paid for, the first payment, the end of the paid period.
 */
export async function record(payment: CollectedPayment): Promise<void> {
  const db = getFirestore();
  const { rid, invoiceId, ...facts } = payment;
  const payRef = payments().doc(invoiceId);
  const restRef = db.collection("restaurants").doc(rid);
  await db.runTransaction(async (tx) => {
    const [pay, rest] = await Promise.all([tx.get(payRef), tx.get(restRef)]);
    if (pay.exists) return;
    const partner = partnerBlockSchema.safeParse(rest.get("partner")).data;
    const now = Date.now();
    tx.set(payRef, { rid, ...facts, currency: "USD", rail: "card", refunds: [], attributed: Boolean(partner), updatedAt: now } satisfies PaymentDoc);
    if (!partner) return;
    tx.update(restRef, {
      "partner.paidPlan": facts.plan,
      "partner.interval": facts.interval,
      "partner.firstPaidAt": partner.firstPaidAt ?? facts.paidAt,
      "partner.periodEnd": facts.periodEnd ?? partner.periodEnd,
      "partner.canceledAt": null,
      "partner.updatedAt": now,
    } satisfies Partial<Record<`partner.${keyof PartnerBlock}`, unknown>>);
  });
}

/** By invoice id when Stripe gives it, else by the charge or payment intent stored with the payment. */
async function find(r: RefundedPayment): Promise<DocumentReference | null> {
  if (r.invoiceId) return payments().doc(r.invoiceId);
  for (const [field, value] of [["stripeChargeId", r.stripeChargeId], ["stripePaymentIntentId", r.stripePaymentIntentId]] as const) {
    if (!value) continue;
    const snap = await payments().where(field, "==", value).limit(1).get();
    if (!snap.empty) return snap.docs[0].ref;
  }
  return null;
}

/**
 * Append the refunds not yet on the payment (by id, so a redelivered
 * event adds nothing). A payment refunded in full no longer pays for its
 * period: if that is still the account's current one, it ends now. The
 * subscription is not touched — cancelling it is Stripe's side of the
 * same decision, and the webhook follows it.
 */
export async function refund(r: RefundedPayment): Promise<void> {
  const db = getFirestore();
  const payRef = await find(r);
  if (!payRef) {
    logger.warn("Refund for a payment that is not on record", { charge: r.stripeChargeId, reason: r.reason });
    return;
  }
  await db.runTransaction(async (tx) => {
    const pay = paymentDocSchema.safeParse((await tx.get(payRef)).data()).data;
    if (!pay) {
      logger.warn("Refund for a payment that is not on record", { charge: r.stripeChargeId, reason: r.reason });
      return;
    }
    const restRef = db.collection("restaurants").doc(pay.rid);
    const partner = pay.attributed ? partnerBlockSchema.safeParse((await tx.get(restRef)).get("partner")).data : undefined;
    const fresh = r.refunds.filter((x) => !pay.refunds.some((y) => y.id === x.id));
    if (fresh.length === 0) return;
    const refunds = [...pay.refunds, ...fresh.map((x) => ({ ...x, reason: r.reason }))];
    const now = Date.now();
    tx.update(payRef, { refunds, updatedAt: now });
    if (partner && refunded({ refunds }) >= pay.amountCents && partner.periodEnd === pay.periodEnd) {
      tx.update(restRef, {
        "partner.periodEnd": Math.min(partner.periodEnd ?? now, now),
        "partner.canceledAt": partner.canceledAt ?? now,
        "partner.updatedAt": now,
      });
    }
  });
}

// ── The payments feed ───────────────────────────────────────────────

/**
 * The wire shape reports revenue, so sales tax is left out: prices are
 * tax-exclusive and Stripe adds the tax on top (billing.ts), which is not
 * the restaurant's payment for Teremu. `net` is the share of a charged
 * amount that is not tax; refunds are converted on the running total, so
 * they always add up to exactly the payment's net amount when it is
 * refunded in full, whatever the rounding of each one.
 */
export function toPayment(paymentId: string, pay: PaymentDoc): ProductPayment {
  const net = (charged: number): number =>
    Math.round((Math.min(charged, pay.amountCents) * (pay.amountCents - pay.taxCents)) / pay.amountCents);
  let charged = 0;
  const refunds = pay.refunds.map((r) => {
    const before = net(charged);
    charged += r.amountCents;
    return { id: r.id, amountCents: net(charged) - before, at: iso(r.at), reason: r.reason };
  });
  return productPaymentSchema.parse({
    product: "teremu",
    paymentId,
    accountId: pay.rid,
    plan: pay.plan,
    interval: pay.interval,
    amountCents: net(pay.amountCents),
    feeCents: 0,
    currency: pay.currency,
    rail: pay.rail,
    paidAt: iso(pay.paidAt),
    refunds: refunds.filter((r) => r.amountCents > 0),
    updatedAt: iso(pay.updatedAt),
  } satisfies ProductPayment);
}

/** Payments on accounts in the feed, changed at or after `since` (epoch ms), oldest change first. */
export async function listPayments(since: number): Promise<ProductPayment[]> {
  const snap = await payments()
    .where("attributed", "==", true)
    .where("updatedAt", ">=", since)
    .orderBy("updatedAt", "asc")
    .limit(FEED_PAGE)
    .get();
  return snap.docs.flatMap((d) => {
    const pay = paymentDocSchema.safeParse(d.data());
    return pay.success ? toPayment(d.id, pay.data) : [];
  });
}
