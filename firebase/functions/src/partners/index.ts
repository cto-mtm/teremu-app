import { onRequest } from "firebase-functions/v2/https";
import { STRIPE_SECRET_KEY } from "../billing.js";
import { REGION } from "../region.js";
import { handle } from "./routes.js";

/**
 * The partner API (docs/partner-api.md): how the MTM partner hub opens
 * restaurants for customers, sends checkout links and reads attributed
 * accounts and payments, server to server. A function of its own, apart
 * from the public `api`, because it is PRIVATE: invoker = the hub's runtime account only
 * leaves Cloud Run IAM refusing everyone until the hub's service account
 * is granted the invoker role, and auth.ts then checks which caller it
 * is. No CORS: no browser ever calls it. STRIPE_SECRET_KEY is for the
 * checkout link.
 */
export const partnerApi = onRequest(
  { region: REGION, invoker: ["856021254395-compute@developer.gserviceaccount.com"], cors: false, maxInstances: 5, secrets: [STRIPE_SECRET_KEY] },
  handle,
);
