import { billingConfigured, createCheckoutSession, returnBase } from "../billing.js";
import { billingIntervalSchema, paidPlanSchema, type StoredAttribution } from "../models.js";
import { RequestError } from "../pipeline.js";
import { planOf } from "../plan.js";
import { loadAccount, ownerEmail } from "./accounts.js";

/**
 * A checkout link for a restaurant the caller does not own
 * (docs/partner-api.md): Teremu's own Checkout — same prices, one
 * subscription per location, same return pages — made by the session
 * code the owner's own route uses (billing.ts). The partner sends the
 * link; whoever opens it pays, and the Stripe webhook does the rest.
 */
export async function checkoutUrl(rid: string, planId: string, intervalId: string): Promise<string> {
  const plan = paidPlanSchema.safeParse(planId);
  const interval = billingIntervalSchema.safeParse(intervalId);
  if (!plan.success || !interval.success) throw new RequestError("unsupported", 422);
  const account = await loadAccount(rid);
  // Checkout only ever starts a subscription; one that exists changes in
  // Stripe's portal, by its owner (the rule of POST /billing/checkout).
  if (planOf(account.get("plan")) !== "free") throw new RequestError("conflict", 409);

  if (!billingConfigured()) {
    // No Stripe in the emulator or the tests: a stand-in on the app's own
    // pricing page, so the hub's flow has a link to show. Nothing is charged.
    if (process.env.FUNCTIONS_EMULATOR === "true") {
      return `${returnBase(undefined)}/pricing?${new URLSearchParams({ billing: "emulator", plan: plan.data, interval: interval.data })}`;
    }
    throw new RequestError("not_configured", 503);
  }
  return createCheckoutSession({
    rid,
    email: await ownerEmail(account),
    plan: plan.data,
    interval: interval.data,
    origin: undefined,
    partnerId: (account.get("attribution") as StoredAttribution | undefined)?.partnerId ?? undefined,
  });
}
