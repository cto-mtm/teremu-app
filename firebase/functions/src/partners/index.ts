import { onRequest } from "firebase-functions/v2/https";
import { STRIPE_SECRET_KEY } from "../billing.js";
import { REGION } from "../region.js";
import { handle } from "./routes.js";

/**
 * The partner API (docs/partner-api.md): how the MTM partner hub opens
 * restaurants for customers, sends checkout links and reads attributed
 * accounts and payments, server to server. A function of its own, apart
 * from the public `api`, because it is PRIVATE: its only invoker is the hub's
 * runtime account (the same one PARTNER_API_CALLERS lists: change both together),
 * so Cloud Run IAM refuses everyone else and a deploy writes the binding itself;
 * auth.ts then checks which caller it is. No CORS: no browser ever calls it. STRIPE_SECRET_KEY is for the
 * checkout link.
 */
export const partnerApi = onRequest(
  { region: REGION, invoker: ["856021254395-compute@developer.gserviceaccount.com"], cors: false, maxInstances: 5, secrets: [STRIPE_SECRET_KEY] },
  handle,
);
