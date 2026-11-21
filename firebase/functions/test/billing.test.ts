import { beforeEach, describe, expect, it } from "vitest";
import type Stripe from "stripe";
import { getFirestore } from "firebase-admin/firestore";
import { clearFirestore, get, makeOwner, post, postWebhook, put, setPlan, stripeEvent, uniqueId } from "./helpers";

function subscriptionEvent(args: {
  rid: string;
  status: Stripe.Subscription.Status;
  interval?: "month" | "year";
  type?: string;
}): string {
  const { rid, status, interval = "month", type = "customer.subscription.updated" } = args;
  return stripeEvent(type, {
    id: `sub_${uniqueId()}`,
    object: "subscription",
    status,
    customer: `cus_${uniqueId()}`,
    metadata: { rid },
    items: { data: [{ price: { recurring: { interval } } }] },
  });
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
});
