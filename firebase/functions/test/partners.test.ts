import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { productAccountSchema, type ProductAccount } from "../src/models";
import {
  api,
  clearAuth,
  clearFirestore,
  get,
  makeOwner,
  makeUserToken,
  partner,
  put,
  seedInvoice,
  setPlan,
  uniqueId,
} from "./helpers";

/**
 * The partner API over HTTP (docs/partner-api.md; the contract is
 * mtmcya-partners-app/docs/partner-api-contract.md §5): accounts, the
 * owner invite, checkout, the accounts feed. Payments are in
 * partners-payments.test.ts, the caller check in partners-auth.test.ts
 * (the emulator has no IAM, so every call here is let in).
 */

const db = () => getFirestore();
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const request = (over: Record<string, unknown> = {}) => ({
  plan: "pro",
  businessName: "Casa Lola",
  ownerName: "Lola Ficticia",
  ownerEmail: `lola-${uniqueId()}@example.com`,
  whatsapp: null,
  partnerId: "partner-1",
  managerId: "manager-1",
  source: "rep",
  ...over,
});

async function open(over: Record<string, unknown> = {}): Promise<{ account: ProductAccount; email: string }> {
  const body = request(over);
  const res = await partner("/partner/accounts", { method: "POST", body });
  expect(res.status).toBe(201);
  return { account: productAccountSchema.parse(res.body), email: body.ownerEmail as string };
}

const feed = async (since?: string): Promise<ProductAccount[]> => {
  const res = await partner<{ accounts: unknown[] }>(`/partner/accounts${since ? `?since=${encodeURIComponent(since)}` : ""}`);
  expect(res.status).toBe(200);
  return res.body.accounts.map((a) => productAccountSchema.parse(a));
};
const inFeed = async (accountId: string): Promise<ProductAccount | undefined> => (await feed()).find((a) => a.accountId === accountId);

/** The invited owner signs in: the first authed call attaches the invite. */
async function accept(email: string): Promise<{ token: string; uid: string; me: any }> {
  const uid = `owner-${uniqueId()}`;
  const token = await makeUserToken({ uid, email });
  const me = await get("/me", token);
  expect(me.status).toBe(200);
  return { token, uid, me: me.body };
}

beforeEach(async () => {
  await clearFirestore();
  await clearAuth();
});

describe("POST /partner/accounts", () => {
  it("opens a free restaurant with no owner, the attribution frozen on it and an owner invite", async () => {
    const { account } = await open({ ownerEmail: "  Lola.Owner@Example.com ", plan: "max" });
    expect(account).toMatchObject({
      product: "teremu",
      businessName: "Casa Lola",
      ownerEmailHash: sha256("lola.owner@example.com"),
      plan: "max", // the plan it was opened for; the restaurant itself is on Free
      interval: null,
      ownerAcceptedAt: null,
      activatedAt: null,
      firstPaidAt: null,
      periodEnd: null,
      canceledAt: null,
      attribution: { source: "rep", partnerId: "partner-1", managerId: "manager-1", partnerCode: null, campaign: null },
    });
    expect(account.attribution.attributedAt).toBe(account.createdAt);
    // Ids, the business name and billing only: the email never comes back.
    expect(JSON.stringify(account).toLowerCase()).not.toContain("lola.owner");

    const rest = await db().doc(`restaurants/${account.accountId}`).get();
    expect(rest.get("plan")).toBe("free");
    expect(rest.get("ownerUid")).toBeNull();
    expect((await rest.ref.collection("members").get()).size).toBe(0);
    const invites = await db().collection("invites").where("restaurantId", "==", account.accountId).get();
    expect(invites.docs.map((d) => [d.get("role"), d.get("email")])).toEqual([["owner", "Lola.Owner@Example.com"]]);
  });

  it("accepts the seller's `country` and does not apply it: the restaurant gets its own at the owner's first sign-in", async () => {
    for (const country of ["VE", null]) {
      const { account } = await open({ country });
      const rest = await db().doc(`restaurants/${account.accountId}`).get();
      expect(rest.get("country")).toBeUndefined();
      expect(rest.get("currency")).toBeUndefined();
    }
  });

  it("400 invalid on a malformed body, in the error envelope", async () => {
    for (const body of [undefined, {}, request({ ownerEmail: "not-an-email" }), request({ source: "billboard" }), request({ businessName: " " })]) {
      const res = await partner("/partner/accounts", { method: "POST", body });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: expect.any(String), code: "invalid" });
    }
  });

  it("422 unsupported for a plan Teremu does not sell — Free included", async () => {
    for (const plan of ["free", "clinicaPlus"]) {
      const res = await partner("/partner/accounts", { method: "POST", body: request({ plan }) });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("unsupported");
    }
    expect((await db().collection("restaurants").get()).size).toBe(0);
  });

  it("409 email_exists when the email already belongs to a member of a restaurant", async () => {
    const email = `chef-${uniqueId()}@example.com`;
    await makeOwner({ uid: `chef-${uniqueId()}`, email });
    const res = await partner("/partner/accounts", { method: "POST", body: request({ ownerEmail: email.toUpperCase() }) });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ error: expect.any(String), code: "email_exists" });
  });

  it("409 email_exists when the email has a pending owner invite (a retry after a lost response)", async () => {
    const { email } = await open();
    const again = await partner("/partner/accounts", { method: "POST", body: request({ ownerEmail: email }) });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("email_exists");
    expect((await db().collection("restaurants").get()).size).toBe(1);
  });

  it("an owner invite nobody accepted in 14 days has lapsed: the email can be opened again, and the old invite is gone", async () => {
    const { email, account } = await open();
    const invites = () => db().collection("invites").where("email", "==", email).get();
    const [first] = (await invites()).docs;
    await first.ref.update({ createdAt: Date.now() - 13 * 24 * 60 * 60 * 1000 });
    expect((await partner("/partner/accounts", { method: "POST", body: request({ ownerEmail: email }) })).status).toBe(409);

    await first.ref.update({ createdAt: Date.now() - 15 * 24 * 60 * 60 * 1000 });
    const again = await partner("/partner/accounts", { method: "POST", body: request({ ownerEmail: email, partnerId: "partner-2" }) });
    expect(again.status).toBe(201);
    const left = (await invites()).docs;
    expect(left).toHaveLength(1);
    expect(left[0].get("restaurantId")).toBe(again.body.accountId);
    expect(left[0].get("restaurantId")).not.toBe(account.accountId);
  });

  it("the restaurant of a lapsed invite that is replaced lapses too: canceled, with updatedAt moved", async () => {
    const { email, account } = await open();
    const [first] = (await db().collection("invites").where("email", "==", email).get()).docs;
    await first.ref.update({ createdAt: Date.now() - 15 * 24 * 60 * 60 * 1000 });
    await pause(5);
    const again = await partner("/partner/accounts", { method: "POST", body: request({ ownerEmail: email, partnerId: "partner-2" }) });
    expect(again.status).toBe(201);

    const old = (await inFeed(account.accountId))!;
    expect(old.ownerAcceptedAt).toBeNull();
    expect(old.canceledAt).not.toBeNull();
    expect(Date.parse(old.updatedAt)).toBeGreaterThan(Date.parse(account.updatedAt));
    expect(old.canceledAt).toBe(old.updatedAt);
    expect(old.attribution.partnerId).toBe("partner-1");
    // The new account is untouched, and the old one is in the feed from the new cursor on.
    expect((await inFeed(again.body.accountId))!.canceledAt).toBeNull();
    expect((await feed(old.updatedAt)).map((a) => a.accountId)).toContain(account.accountId);
  });

  it("a restaurant that paid without its owner signing in never lapses: the email stays taken, nothing is canceled", async () => {
    const { email, account } = await open();
    const [first] = (await db().collection("invites").where("email", "==", email).get()).docs;
    await db().doc(`restaurants/${account.accountId}`).update({ "partner.firstPaidAt": Date.now() });
    await first.ref.update({ createdAt: Date.now() - 15 * 24 * 60 * 60 * 1000 });
    expect((await partner("/partner/accounts", { method: "POST", body: request({ ownerEmail: email, partnerId: "partner-2" }) })).status).toBe(409);
    expect((await inFeed(account.accountId))!.canceledAt).toBeNull();
    expect((await db().collection("invites").where("email", "==", email).get()).size).toBe(1);
  });

  it("does not count someone who only has a sign-in, or a pending staff invite", async () => {
    const email = `new-${uniqueId()}@example.com`;
    await makeUserToken({ uid: `new-${uniqueId()}`, email }); // an Auth user who never opened the app
    const host = await makeOwner({ uid: `host-${uniqueId()}`, email: `host-${uniqueId()}@example.com` });
    await setPlan(host.rid, "pro");
    const invited = await api("/members", { method: "POST", token: host.token, body: { email, perms: { scan: true, triage: "read", menu: "none", pantry: "none", finance: "none", vendors: "none", integrations: "none" } } });
    expect(invited.status).toBe(201);
    await open({ ownerEmail: email });
  });
});

describe("the owner invite", () => {
  it("makes the invited person the owner on sign-in, of that restaurant only, and stamps ownerAcceptedAt", async () => {
    const { account, email } = await open();
    await pause(5);
    const { uid, me } = await accept(email);

    expect(me).toMatchObject({ restaurantId: account.accountId, role: "owner" });
    expect(me.locations.map((l: { rid: string; name: string }) => [l.rid, l.name])).toEqual([[account.accountId, "Casa Lola"]]);
    expect((await db().doc(`restaurants/${account.accountId}`).get()).get("ownerUid")).toBe(uid);
    expect((await db().collection("invites").where("restaurantId", "==", account.accountId).get()).size).toBe(0);

    const after = (await inFeed(account.accountId))!;
    expect(after.ownerAcceptedAt).not.toBeNull();
    expect(after.updatedAt > account.updatedAt).toBe(true);
    expect(after.attribution).toEqual(account.attribution);
  });

  it("stays pending for an unverified email: a restaurant is not handed to an address nobody proved", async () => {
    const { account, email } = await open();
    const token = await makeUserToken({ uid: `squatter-${uniqueId()}`, email, emailVerified: false });
    const me = await get("/me", token);
    expect(me.status).toBe(200);
    expect(me.body.restaurantId).not.toBe(account.accountId);
    expect((await db().doc(`restaurants/${account.accountId}`).get()).get("ownerUid")).toBeNull();
    expect((await inFeed(account.accountId))!.ownerAcceptedAt).toBeNull();
  });

  it("POST /partner/accounts/:id/invite answers 204 while pending and after acceptance", async () => {
    const { account, email } = await open();
    const pending = await partner(`/partner/accounts/${account.accountId}/invite`, { method: "POST" });
    expect(pending.status).toBe(204);
    expect(pending.body).toBeUndefined();
    await accept(email);
    expect((await partner(`/partner/accounts/${account.accountId}/invite`, { method: "POST" })).status).toBe(204);
  });

  it("404 not_found for an unknown account, and for a restaurant the partner API did not open", async () => {
    const own = await makeOwner({ uid: `solo-${uniqueId()}`, email: `solo-${uniqueId()}@example.com` });
    for (const id of ["nope", own.rid]) {
      const res = await partner(`/partner/accounts/${id}/invite`, { method: "POST" });
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: expect.any(String), code: "not_found" });
    }
  });
});

describe("POST /partner/accounts/:id/checkout", () => {
  it("answers a checkout URL for an account the caller does not own", async () => {
    const { account } = await open();
    for (const [plan, interval] of [["pro", "month"], ["max", "year"]]) {
      const res = await partner(`/partner/accounts/${account.accountId}/checkout`, { method: "POST", body: { plan, interval } });
      expect(res.status).toBe(200);
      expect(res.body.url).toMatch(/^https?:\/\//);
    }
  });

  it("422 unsupported for a plan or an interval Teremu does not sell", async () => {
    const { account } = await open();
    for (const body of [{ plan: "free", interval: "month" }, { plan: "pro", interval: "event" }]) {
      const res = await partner(`/partner/accounts/${account.accountId}/checkout`, { method: "POST", body });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe("unsupported");
    }
  });

  it("400 invalid without a body, 404 not_found for an account outside the feed", async () => {
    const { account } = await open();
    expect((await partner(`/partner/accounts/${account.accountId}/checkout`, { method: "POST", body: {} })).body.code).toBe("invalid");
    const own = await makeOwner({ uid: `solo-${uniqueId()}`, email: `solo-${uniqueId()}@example.com` });
    for (const id of ["nope", own.rid]) {
      const res = await partner(`/partner/accounts/${id}/checkout`, { method: "POST", body: { plan: "pro", interval: "month" } });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("not_found");
    }
  });

  it("409 conflict once the restaurant has a paid plan (Checkout only starts a subscription)", async () => {
    const { account } = await open();
    await setPlan(account.accountId, "pro");
    const res = await partner(`/partner/accounts/${account.accountId}/checkout`, { method: "POST", body: { plan: "max", interval: "month" } });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("conflict");
  });
});

describe("GET /partner/accounts", () => {
  it("reports accounts changed since the cursor, inclusive, oldest change first", async () => {
    const a = (await open()).account;
    await pause(5);
    const b = (await open({ businessName: "Bar Segundo" })).account;

    expect((await feed()).map((x) => x.accountId)).toEqual([a.accountId, b.accountId]);
    expect((await feed(a.updatedAt)).map((x) => x.accountId)).toEqual([a.accountId, b.accountId]);
    expect((await feed(b.updatedAt)).map((x) => x.accountId)).toEqual([b.accountId]);
    expect(await feed(new Date(Date.parse(b.updatedAt) + 1).toISOString())).toEqual([]);
  });

  it("400 invalid for a cursor that is not a date", async () => {
    const res = await partner("/partner/accounts?since=yesterday");
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid");
  });

  it("caps a page at 500; asking again from the last updatedAt reaches the rest", async () => {
    const partnerBlock = (updatedAt: number) => ({
      plan: "pro", paidPlan: null, ownerEmailHash: sha256(`o${updatedAt}@example.com`), ownerAcceptedAt: null,
      activatedAt: null, firstPaidAt: null, interval: null, periodEnd: null, canceledAt: null, updatedAt,
    });
    const base = Date.UTC(2026, 0, 1);
    for (let start = 0; start < 501; start += 250) {
      const batch = db().batch();
      for (let i = start; i < Math.min(start + 250, 501); i++) {
        batch.set(db().collection("restaurants").doc(`bulk-${String(i).padStart(3, "0")}`), {
          name: `Bulk ${i}`, createdAt: base, ownerUid: null, plan: "free", scanPeriod: null, scanCount: 0,
          attribution: { source: "rep", partnerId: "p", managerId: null, partnerCode: null, campaign: null, attributedAt: base },
          partner: partnerBlock(base + i),
        });
      }
      await batch.commit();
    }
    const first = await feed();
    expect(first).toHaveLength(500);
    expect(first[0].accountId).toBe("bulk-000");
    const rest = await feed(first[499].updatedAt);
    expect(rest.map((x) => x.accountId)).toEqual(["bulk-499", "bulk-500"]);
  });

  it("includes a signup from a partner's link as source `link`, on the entry paid plan", async () => {
    const email = `walkin-${uniqueId()}@example.com`;
    const token = await makeUserToken({ uid: `walkin-${uniqueId()}`, email });
    const me = await api("/me", { token, headers: { "X-Signup-Source": "p-CHEF10" } });
    expect(me.status).toBe(200);

    const account = (await inFeed(me.body.restaurantId))!;
    expect(account).toMatchObject({
      ownerEmailHash: sha256(email),
      plan: "pro",
      interval: null,
      firstPaidAt: null,
      attribution: { source: "link", partnerId: null, managerId: null, partnerCode: "chef10", campaign: null },
    });
    expect(account.ownerAcceptedAt).toBe(account.createdAt);
    expect(account.attribution.attributedAt).toBe(account.createdAt);
  });

  it("credits only a new user's first restaurant: a second location, or a later partner link, carries no attribution", async () => {
    const email = `walkin-${uniqueId()}@example.com`;
    const token = await makeUserToken({ uid: `walkin-${uniqueId()}`, email });
    const me = await api("/me", { token, headers: { "X-Signup-Source": "p-chef10" } });
    expect(me.status).toBe(200);
    // The same user again, now with another partner's link: not a new customer.
    expect((await api("/me", { token, headers: { "X-Signup-Source": "p-other" } })).status).toBe(200);
    const second = await api<{ rid: string }>("/restaurants", { token, method: "POST", headers: { "X-Signup-Source": "p-other" }, body: { name: "Segundo local" } });
    expect(second.status).toBe(201);

    expect((await feed()).map((a) => a.accountId)).toEqual([me.body.restaurantId]);
    const snap = await db().doc(`restaurants/${second.body.rid}`).get();
    expect(snap.get("signupSource")).toBeUndefined();
    expect(snap.get("partner")).toBeUndefined();
    expect(snap.get("attribution")).toBeUndefined();
    expect((await db().doc(`restaurants/${me.body.restaurantId}`).get()).get("signupSource")).toBe("p-chef10");
  });

  it("leaves out every other restaurant: a direct signup, a marketing source", async () => {
    await makeOwner({ uid: `direct-${uniqueId()}`, email: `direct-${uniqueId()}@example.com` });
    const token = await makeUserToken({ uid: `ad-${uniqueId()}`, email: `ad-${uniqueId()}@example.com` });
    expect((await api("/me", { token, headers: { "X-Signup-Source": "instagram:bio" } })).status).toBe(200);
    expect(await feed()).toEqual([]);
  });

  it("stamps activatedAt once, at the first approved document", async () => {
    const { account, email } = await open();
    const { token } = await accept(email);
    expect((await inFeed(account.accountId))!.activatedAt).toBeNull();

    const line = { name: "Harina ficticia", qty: 2, unit: "kg", unitPrice: 5, total: 10 };
    const approve = async () => {
      const doc = await seedInvoice(account.accountId, { vendorName: "Molinos Ficticios", lineItems: [line], total: 10 });
      const body = { vendorName: "Molinos Ficticios", invoiceDate: new Date().toISOString().slice(0, 10), lineItems: [line] };
      expect((await put(`/invoices/${doc.id}/approve`, token, body)).status).toBe(200);
    };
    await approve();
    const first = (await inFeed(account.accountId))!;
    expect(first.activatedAt).not.toBeNull();

    await pause(5);
    await approve();
    const second = (await inFeed(account.accountId))!;
    expect(second.activatedAt).toBe(first.activatedAt);
    expect(second.updatedAt).toBe(first.updatedAt);
  });

  it("moves updatedAt when the business is renamed", async () => {
    const { account, email } = await open();
    const { token } = await accept(email);
    const before = (await inFeed(account.accountId))!;
    await pause(5);
    expect((await put(`/restaurants/${account.accountId}`, token, { name: "Casa Lola Centro" })).status).toBe(200);
    const after = (await inFeed(account.accountId))!;
    expect(after.businessName).toBe("Casa Lola Centro");
    expect(after.updatedAt > before.updatedAt).toBe(true);
  });
});

describe("what Teremu does not have", () => {
  it("422 unsupported on the manual rail: report, confirm, reject", async () => {
    const report = { accountId: "x", plan: "pro", interval: "month", amountCents: 3900, method: "zelle", reference: "r", receiptPath: "p", reportedBy: "partner-1" };
    for (const [path, body] of [["/partner/payments", report], ["/partner/payments/pay_1/confirm", undefined], ["/partner/payments/pay_1/reject", undefined]] as const) {
      const res = await partner(path, { method: "POST", body });
      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: expect.any(String), code: "unsupported" });
    }
  });

  it("404 not_found off the contract's paths", async () => {
    for (const [method, path] of [["GET", "/"], ["GET", "/accounts"], ["GET", "/partner/accounts/x"], ["POST", "/partner/accounts/x/delete"], ["POST", "/partner/payments/x/refund"]] as const) {
      const res = await partner(path, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body.code).toBe("not_found");
    }
  });
});
