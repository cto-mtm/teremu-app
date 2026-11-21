import type { Request } from "firebase-functions/v2/https";
import { logger } from "firebase-functions/v2";
import type { Response } from "express";
import { ZodError } from "zod";
import { setSecurityHeaders } from "../helpers/securityHeaders.js";
import { partnerCheckoutSchema, partnerCreateAccountSchema } from "../models.js";
import { RequestError } from "../pipeline.js";
import { createAccount, listAccounts, resendInvite } from "./accounts.js";
import { checkCaller } from "./auth.js";
import { checkoutUrl } from "./checkout.js";
import { listPayments } from "./payments.js";

/**
 * The seven routes of the partner API (contract §5, docs/partner-api.md),
 * in the hand-rolled style of api.ts: parse, call, answer. Every non-2xx
 * is `{ error, code }`; the modules below throw `RequestError(code,
 * status)` with one of these codes.
 */
const ERRORS = {
  invalid: "The request is not valid.",
  unauthenticated: "A Google ID token for this API is required.",
  forbidden: "This caller may not use the partner API.",
  not_found: "No such route, account or payment.",
  email_exists: "That email already has a Teremu account.",
  conflict: "The account already has a paid subscription.",
  unsupported: "Teremu does not sell that plan or interval, and has no manual payments.",
  not_configured: "The partner API is not configured.",
  internal: "Something went wrong.",
} as const;
type ErrorCode = keyof typeof ERRORS;

const json = (res: Response, status: number, body: unknown) => res.status(status).json(body);
const fail = (res: Response, status: number, code: ErrorCode) => json(res, status, { error: ERRORS[code], code });

/** `?since=<iso>` as epoch ms; absent = from the beginning. */
function since(req: Request): number {
  const raw = req.query.since;
  if (raw === undefined) return 0;
  const ms = typeof raw === "string" ? Date.parse(raw) : NaN;
  if (Number.isNaN(ms)) throw new RequestError("invalid", 400);
  return ms;
}

async function route(req: Request, res: Response): Promise<unknown> {
  // e.g. "/partner/accounts/abc123/invite" -> ["partner", "accounts", "abc123", "invite"]
  const seg = req.path.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  const [root, head, id, action] = seg;
  const m = req.method;
  const collection = root === "partner" && seg.length === 2;
  const item = root === "partner" && seg.length === 4;

  if (head === "accounts") {
    if (m === "POST" && collection) return json(res, 201, await createAccount(partnerCreateAccountSchema.parse(req.body)));
    if (m === "GET" && collection) return json(res, 200, { accounts: await listAccounts(since(req)) });
    if (m === "POST" && item && action === "invite") {
      await resendInvite(id);
      return res.status(204).end();
    }
    if (m === "POST" && item && action === "checkout") {
      const { plan, interval } = partnerCheckoutSchema.parse(req.body);
      return json(res, 200, { url: await checkoutUrl(id, plan, interval) });
    }
  }

  if (head === "payments") {
    if (m === "GET" && collection) return json(res, 200, { payments: await listPayments(since(req)) });
    // The manual rail (report, confirm, reject): Teremu sells by card only.
    if (m === "POST" && (collection || (item && (action === "confirm" || action === "reject")))) {
      throw new RequestError("unsupported", 422);
    }
  }

  throw new RequestError("not_found", 404);
}

/** The `partnerApi` function's handler: the caller check, then the route. */
export async function handle(req: Request, res: Response): Promise<void> {
  setSecurityHeaders(res);
  const caller = await checkCaller(req.headers.authorization);
  if (!caller.ok) {
    fail(res, caller.status, caller.code);
    return;
  }
  try {
    await route(req, res);
  } catch (err) {
    if (err instanceof ZodError) {
      fail(res, 400, "invalid");
    } else if (err instanceof RequestError && err.code in ERRORS) {
      fail(res, err.status, err.code as ErrorCode);
    } else {
      logger.error("Unhandled partner API error", err);
      fail(res, 500, "internal");
    }
  }
}
