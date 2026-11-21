import { OAuth2Client } from "google-auth-library";

/**
 * Who may call the partner API (docs/partner-api.md; the mtmcya-mailer
 * pattern). Cloud Run IAM has already refused anyone without the invoker
 * role when this runs; this says WHICH caller it is and checks it against
 * the allow-list:
 *
 *   PARTNER_API_AUDIENCE  the function's own URL(s), comma-separated — a
 *                         v2 function answers on its cloudfunctions.net
 *                         URL and on its run.app URL, and the token's
 *                         `aud` is whichever the caller dialled
 *   PARTNER_API_CALLERS   service-account emails, comma-separated
 *
 * Both are plain env. With either unset the API answers 503: it fails
 * closed — google-auth-library skips the audience check on an empty
 * audience, and any Google-signed token would pass. In the emulator there
 * is no IAM and no Google token to check, so the check is skipped there
 * and nowhere else.
 */

export type CallerCheck =
  | { ok: true; caller: string }
  | { ok: false; status: 401; code: "unauthenticated" }
  | { ok: false; status: 403; code: "forbidden" }
  | { ok: false; status: 503; code: "not_configured" };

/** The claims this check reads from a verified Google ID token. */
export interface CallerClaims {
  iss?: string;
  email?: string;
  email_verified?: boolean;
}
/** Verifies signature, expiry and audience; throws when any fails. */
export type VerifyIdToken = (idToken: string, audience: string[]) => Promise<CallerClaims | undefined>;

const ACCEPTED_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

let oauthClient: OAuth2Client | undefined;
const googleVerify: VerifyIdToken = async (idToken, audience) =>
  (await (oauthClient ??= new OAuth2Client()).verifyIdToken({ idToken, audience })).getPayload();

const list = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** `env` and `verify` are parameters so the deny paths are tested without
 * a Google token (test/partners-auth.test.ts); callers pass neither. */
export async function checkCaller(
  authorization: string | undefined,
  env: Record<string, string | undefined> = process.env,
  verify: VerifyIdToken = googleVerify,
): Promise<CallerCheck> {
  if (env.FUNCTIONS_EMULATOR === "true") return { ok: true, caller: "emulator" };

  const audience = list(env.PARTNER_API_AUDIENCE);
  const callers = list(env.PARTNER_API_CALLERS).map((email) => email.toLowerCase());
  if (audience.length === 0 || callers.length === 0) return { ok: false, status: 503, code: "not_configured" };

  const unauthenticated = { ok: false, status: 401, code: "unauthenticated" } as const;
  const idToken = /^Bearer\s+(\S+)$/i.exec((authorization ?? "").trim())?.[1];
  if (!idToken) return unauthenticated;
  let claims: CallerClaims | undefined;
  try {
    claims = await verify(idToken, audience);
  } catch {
    return unauthenticated;
  }
  if (!claims?.email || claims.email_verified !== true || !ACCEPTED_ISSUERS.includes(claims.iss ?? "")) return unauthenticated;

  const caller = claims.email.toLowerCase();
  return callers.includes(caller) ? { ok: true, caller } : { ok: false, status: 403, code: "forbidden" };
}
