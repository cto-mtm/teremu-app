import type { WriteBatch } from "firebase-admin/firestore";
import * as accounts from "./accounts.js";
import * as payments from "./payments.js";

/**
 * What Teremu tells the partner module when something happens
 * (docs/partner-api.md). THE ONLY FILE THE REST OF TEREMU IMPORTS from
 * `partners/` — besides the `partnerApi` function, re-exported by
 * index.ts. Everything here is about what the two feeds report; none of
 * it decides a plan, a permission or a paywall.
 *
 * A restaurant is in the accounts feed when it has a `partner` block
 * (the partner API opened it, or it signed up from a partner's link).
 * Every hook except `paymentCollected` / `paymentRefunded` is a no-op for
 * a restaurant without one; those two record money for every restaurant.
 */

export type { CollectedPayment, RefundedPayment } from "./payments.js";

/** tenancy.ts, new restaurant: the fields that put a signup from a
 * partner's link (`signupSource` = `p-<code>`) in the feed. Empty for
 * any other source. */
export const linkSignupFields = accounts.linkSignupFields;

/** tenancy.ts, owner invite accepted: stamps `ownerAcceptedAt`. Joins the
 * caller's batch, so the membership and the stamp land together. */
export function ownerAccepted(batch: WriteBatch, rid: string, at: number): void {
  accounts.stampOwnerAccepted(batch, rid, at);
}

/** api.ts, a document was approved: the first one is the activation
 * moment (docs/business-model.md), stamped once. */
export const activated = (rid: string): Promise<void> => accounts.stampActivated(rid);

/** api.ts / listing/commit.ts, the restaurant's name changed. */
export const renamed = (rid: string): Promise<void> => accounts.touch(rid);

/** billing.ts, a subscription event was applied to the restaurant. */
export const billingChanged = accounts.applyBilling;

/** billing.ts, `invoice.paid`: one `payments` document per invoice. */
export const paymentCollected = payments.record;

/** billing.ts, `charge.refunded` or a lost dispute: entries on that document. */
export const paymentRefunded = payments.refund;
