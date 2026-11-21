import { describe, expect, it } from "vitest";
import { checkCaller, type VerifyIdToken } from "../src/partners/auth";

/**
 * The partner API's caller check (docs/partner-api.md). The emulator has
 * no IAM and no Google token, so the function skips the check there and
 * the HTTP suite (partners.test.ts) cannot reach these paths; they are
 * pinned here on the function itself, with the environment and the
 * token verification passed in.
 */
const HUB = "856021254395-compute@developer.gserviceaccount.com";
const AUDIENCE = "https://us-east1-teremu-app.cloudfunctions.net/partnerApi";
const env = { PARTNER_API_AUDIENCE: AUDIENCE, PARTNER_API_CALLERS: HUB };

/** A verifier that accepts one token and answers these claims. */
const verifies =
  (claims: Awaited<ReturnType<VerifyIdToken>>): VerifyIdToken =>
  async (idToken, audience) => {
    if (idToken !== "good-token") throw new Error("invalid token");
    expect(audience).toEqual([AUDIENCE]);
    return claims;
  };
const google = { iss: "https://accounts.google.com", email_verified: true };

describe("partner API caller check", () => {
  it("503 not_configured when the audience or the caller list is unset (fails closed)", async () => {
    const verify = verifies({ ...google, email: HUB });
    for (const broken of [{}, { PARTNER_API_AUDIENCE: AUDIENCE }, { PARTNER_API_CALLERS: HUB }, { PARTNER_API_AUDIENCE: " ", PARTNER_API_CALLERS: HUB }]) {
      expect(await checkCaller("Bearer good-token", broken, verify)).toEqual({ ok: false, status: 503, code: "not_configured" });
    }
  });

  it("401 unauthenticated without a bearer token, or with one that does not verify", async () => {
    const verify = verifies({ ...google, email: HUB });
    const denied = { ok: false, status: 401, code: "unauthenticated" };
    expect(await checkCaller(undefined, env, verify)).toEqual(denied);
    expect(await checkCaller("good-token", env, verify)).toEqual(denied);
    expect(await checkCaller("Bearer forged-token", env, verify)).toEqual(denied);
  });

  it("401 when the token is not Google's, or its email is missing or unverified", async () => {
    const denied = { ok: false, status: 401, code: "unauthenticated" };
    expect(await checkCaller("Bearer good-token", env, verifies({ ...google, iss: "https://evil.example", email: HUB }))).toEqual(denied);
    expect(await checkCaller("Bearer good-token", env, verifies({ ...google }))).toEqual(denied);
    expect(await checkCaller("Bearer good-token", env, verifies({ ...google, email: HUB, email_verified: false }))).toEqual(denied);
    expect(await checkCaller("Bearer good-token", env, verifies(undefined))).toEqual(denied);
  });

  it("403 forbidden for a verified Google caller that is not on the list", async () => {
    const verify = verifies({ ...google, email: "someone-else@developer.gserviceaccount.com" });
    expect(await checkCaller("Bearer good-token", env, verify)).toEqual({ ok: false, status: 403, code: "forbidden" });
  });

  it("lets a listed caller in, whatever the case of its email, among several", async () => {
    const verify = verifies({ ...google, email: HUB.toUpperCase() });
    const several = { ...env, PARTNER_API_CALLERS: `other@example.iam.gserviceaccount.com, ${HUB}` };
    expect(await checkCaller("Bearer good-token", several, verify)).toEqual({ ok: true, caller: HUB });
  });

  it("is skipped in the emulator only", async () => {
    const never: VerifyIdToken = async () => {
      throw new Error("must not be called");
    };
    expect(await checkCaller(undefined, { FUNCTIONS_EMULATOR: "true" }, never)).toEqual({ ok: true, caller: "emulator" });
    expect((await checkCaller(undefined, { FUNCTIONS_EMULATOR: "false" }, never)).ok).toBe(false);
  });
});
