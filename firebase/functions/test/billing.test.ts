import { beforeEach, describe, expect, it } from "vitest";
import Stripe from "stripe";
import { getFirestore } from "firebase-admin/firestore";
import { clearFirestore, FUNCTIONS_BASE, get, makeOwner, post, put, setPlan, uniqueId } from "./helpers";

/**
 * The webhook test needs a real (if fake) STRIPE_SECRET_KEY +
 * STRIPE_WEBHOOK_SECRET in the Functions emulator's environment so
 * `stripe().webhooks.constructEvent` can verify a locally-signed test
 * payload — pure crypto, no network call to Stripe. These MUST match
 * firebase/functions/.secret.local exactly (see that file's comment).
 * They are test-only placeholder strings, never real credentials.
 */
const FAKE_WEBHOOK_SECRET = "whsec_teremu_ci_fake_0000000000000000000000000000";

const STRIPE_WEBHOOK_URL = `${FUNCTIONS_BASE}/stripeWebhook`;

function subscriptionEvent(args: {
  rid: string;
  status: Stripe.Subscription.Status;
  interval?: "month" | "year";
  type?: string;
}): string {
  const { rid, status, interval = "month", type = "customer.subscription.updated" } = args;
  return JSON.stringify({
    id: `evt_${uniqueId()}`,
    object: "event",
    api_version: "2024-06-20",
    created: Math.floor(Date.now() / 1000),
    livemode: false,
    pending_webhooks: 0,
    request: { id: null, idempotency_key: null },
    type,
    data: {
      object: {
        id: `sub_${uniqueId()}`,
        object: "subscription",
        status,
        customer: `cus_${uniqueId()}`,
        metadata: { rid },
        items: { data: [{ price: { recurring: { interval } } }] },
      },
    },
  });
}

async function postWebhook(payload: string): Promise<{ status: number; text: string }> {
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret: FAKE_WEBHOOK_SECRET,
  });
  const res = await fetch(STRIPE_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "stripe-signature": signature },
    body: payload,
  });
  return { status: res.status, text: await res.text() };
}

beforeEach(async () => {
  await clearFirestore();
});

describe("billing", () => {
  it("POST /billing/checkout returns 501 when Stripe isn't fully configured", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    const { status, body } = await post("/billing/checkout", owner.token, { interval: "month" });
    expect(status).toBe(501);
    expect(body.error).toBe("billing_not_configured");
  });

  it("PUT /billing/plan (emulator switch) flips the plan and GET /me + paywalls follow", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });

    // The assistant (@mtmcya/assistant) gates by plan through its monthly
    // quota: free = 20 turns, then 429 quota_exceeded (the modal shows the
    // upgrade notice). A turn goes to /assistant/conversation/turn.
    const ask = () => post("/assistant/conversation/turn", owner.token, { message: { text: "hola" } });
    expect((await ask()).status).toBe(200); // free plan: a taste
    const ref = getFirestore().doc(`restaurants/${owner.rid}`);
    const usage = (await ref.get()).get("aiUsage") as Record<string, unknown>;
    await ref.set({ aiUsage: { ...usage, used: 20 } }, { merge: true });
    const before = await ask();
    expect(before.status).toBe(429); // the free month is spent
    expect(before.body.error).toBe("quota_exceeded");

    const flip = await put("/billing/plan", owner.token, { plan: "pro" });
    expect(flip.status).toBe(200);
    expect(flip.body.plan).toBe("pro");

    const me = await get<{ plan: string }>("/me", owner.token);
    expect(me.body.plan).toBe("pro");

    const after = await ask();
    expect(after.status).toBe(200); // quota lifted now that the plan is pro (streamed answer)
  });

  it("a validly-signed Stripe webhook flips restaurants/{rid}.plan without any real Stripe network call", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    await setPlan(owner.rid, "free"); // explicit baseline

    const activated = await postWebhook(
      subscriptionEvent({ rid: owner.rid, status: "active", interval: "year" }),
    );
    expect(activated.status).toBe(200);
    let restDoc = await getFirestore().collection("restaurants").doc(owner.rid).get();
    expect(restDoc.get("plan")).toBe("pro");
    expect(restDoc.get("planInterval")).toBe("year");

    const cancelled = await postWebhook(
      subscriptionEvent({ rid: owner.rid, status: "canceled", type: "customer.subscription.deleted" }),
    );
    expect(cancelled.status).toBe(200);
    restDoc = await getFirestore().collection("restaurants").doc(owner.rid).get();
    expect(restDoc.get("plan")).toBe("free");
  });

  // The restaurant has ONE tax id (docs/client-feedback-2026-11-plan.md #4):
  // what Checkout collected prefills Settings, never over the owner's own,
  // and customer.tax_id.created is adopted only when the owner's id is gone.
  it("a completed Checkout prefills the restaurant tax id, never over an existing one", async () => {
    const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
    const checkout = (taxId: string) =>
      JSON.stringify({
        id: `evt_${uniqueId()}`,
        object: "event",
        api_version: "2024-06-20",
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        pending_webhooks: 0,
        request: { id: null, idempotency_key: null },
        type: "checkout.session.completed",
        data: {
          object: {
            id: `cs_${uniqueId()}`,
            object: "checkout.session",
            client_reference_id: owner.rid,
            subscription: null,
            customer_details: { address: { country: "es" }, tax_ids: [{ type: "eu_vat", value: taxId }] },
          },
        },
      });
    expect((await postWebhook(checkout("ESB12345674"))).status).toBe(200);
    let restDoc = await getFirestore().collection("restaurants").doc(owner.rid).get();
    expect(restDoc.get("taxId")).toBe("ESB12345674");
    expect(restDoc.get("billingCountry")).toBe("ES");

    expect((await postWebhook(checkout("ESA00000000"))).status).toBe(200);
    restDoc = await getFirestore().collection("restaurants").doc(owner.rid).get();
    expect(restDoc.get("taxId")).toBe("ESB12345674");
  });

  // customer.tax_id.created is judged against the customer's CURRENT ids.
  // The suite runs with TEREMU_TEST_MOCKS, so billing.ts reads them from the
  // emulator fixture `_testStripe/{customer}` — no Stripe call.
  describe("customer.tax_id.created", () => {
    const createdEvent = (customer: string, id: string, value: string) =>
      JSON.stringify({
        id: `evt_${uniqueId()}`,
        object: "event",
        api_version: "2024-06-20",
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        pending_webhooks: 0,
        request: { id: null, idempotency_key: null },
        type: "customer.tax_id.created",
        data: { object: { id, object: "tax_id", customer, type: "eu_vat", value } },
      });
    async function billed(taxId: string | null, customerIds: { id: string; type: string; value: string }[]) {
      const owner = await makeOwner({ uid: `owner-${uniqueId()}`, email: `owner-${uniqueId()}@example.com` });
      const customer = `cus_${uniqueId()}`;
      await getFirestore().collection("restaurants").doc(owner.rid).set({ stripeCustomerId: customer, taxId }, { merge: true });
      await getFirestore().collection("_testStripe").doc(customer).set({ taxIds: customerIds });
      return { rid: owner.rid, customer };
    }
    const taxIdOf = async (rid: string) => (await getFirestore().collection("restaurants").doc(rid).get()).get("taxId");

    it("replaces an id the customer no longer has (edited in the portal)", async () => {
      const { rid, customer } = await billed("B12345674", [{ id: "txi_new", type: "eu_vat", value: "ESB99999999" }]);
      expect((await postWebhook(createdEvent(customer, "txi_new", "ESB99999999"))).status).toBe(200);
      expect(await taxIdOf(rid)).toBe("ESB99999999");
    });

    it("keeps the owner's id on a re-subscribe that collects a second one", async () => {
      const { rid, customer } = await billed("B12345674", [
        { id: "txi_owner", type: "eu_vat", value: "ESB12345674" },
        { id: "txi_new", type: "eu_vat", value: "ESA11111111" },
      ]);
      expect((await postWebhook(createdEvent(customer, "txi_new", "ESA11111111"))).status).toBe(200);
      expect(await taxIdOf(rid)).toBe("B12345674");
    });

    it("ignores a stale event whose id is already gone", async () => {
      const { rid, customer } = await billed(null, [{ id: "txi_other", type: "eu_vat", value: "ESB12345674" }]);
      expect((await postWebhook(createdEvent(customer, "txi_gone", "ESA11111111"))).status).toBe(200);
      expect(await taxIdOf(rid)).toBeNull();
    });
  });
});
