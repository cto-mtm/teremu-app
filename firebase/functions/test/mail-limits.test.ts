import { beforeEach, describe, expect, it } from "vitest";
import { getFirestore } from "firebase-admin/firestore";
import { MAIL_DAILY_CAP_INVITES_PER_RECIPIENT, MAIL_DAILY_CAP_PER_USER, mailKeyHash } from "../src/mail";
import { MAX_FREE_LOCATIONS_PER_OWNER, PLAN_LIMITS } from "../src/plan";
import { emailKey } from "../src/tenancy";
import { clearFirestore, col, del, makeOwner, post, setPlan, uniqueId, type Owner } from "./helpers";

// No email ever leaves these tests: MAILER_URL is unset under the
// emulator, so sendMail() logs and skips (treated as accepted). Caps are
// reached by seeding the counters directly, never by sending N mails.

const db = () => getFirestore();
const today = () => new Date().toISOString().slice(0, 10);
const counter = (mailCount: number, mailDay = today()) => ({ mailDay, mailCount });

const PERMS = { scan: true, triage: "read", menu: "none", pantry: "none", finance: "none", vendors: "none" } as const;

const newOwner = (): Promise<Owner & { uid: string }> => {
  const uid = `owner-${uniqueId()}`;
  return makeOwner({ uid, email: `${uid}@example.com` }).then((o) => ({ ...o, uid }));
};

const inviteCounter = (email: string) => db().collection("mailRecipients").doc(`invite-${mailKeyHash(email)}`);

const invite = (owner: Owner, email: string) => post("/members", owner.token, { email, perms: PERMS }, owner.rid);
const mailed = async (rid: string, email: string) => (await col(rid, "inviteMail").doc(emailKey(email)).get()).exists;
const freshEmail = () => `invitee-${uniqueId()}@example.com`;

beforeEach(async () => {
  await clearFirestore();
});

// The invite is the mail the shared caps now guard (supplier orders are no
// longer sent by Teremu): a blocked send never fails the invite itself.
describe("email abuse caps", () => {
  it("sets the restaurant's daily cap by plan", async () => {
    const owner = await newOwner();
    await setPlan(owner.rid, "pro");
    await db().collection("restaurants").doc(owner.rid).set(counter(PLAN_LIMITS.pro.mailsPerDay), { merge: true });

    const blocked = freshEmail();
    expect((await invite(owner, blocked)).status).toBe(201);
    expect(await mailed(owner.rid, blocked)).toBe(false);

    await setPlan(owner.rid, "max");
    const ok = freshEmail();
    expect((await invite(owner, ok)).status).toBe(201);
    expect(await mailed(owner.rid, ok)).toBe(true);
  });

  it("caps a user across all their locations", async () => {
    const owner = await newOwner();
    await setPlan(owner.rid, "pro");
    await db().collection("users").doc(owner.uid).set(counter(MAIL_DAILY_CAP_PER_USER), { merge: true });

    const blocked = freshEmail();
    expect((await invite(owner, blocked)).status).toBe(201);
    expect(await mailed(owner.rid, blocked)).toBe(false);
  });

  it("resets counters on a new UTC day and never overruns them", async () => {
    const owner = await newOwner();
    await setPlan(owner.rid, "pro");
    await db().collection("users").doc(owner.uid).set(counter(999, "2000-01-01"), { merge: true });

    const email = freshEmail();
    expect((await invite(owner, email)).status).toBe(201);
    expect(await mailed(owner.rid, email)).toBe(true);
    const user = await db().collection("users").doc(owner.uid).get();
    expect(user.get("mailDay")).toBe(today());
    expect(user.get("mailCount")).toBe(1);
    expect((await inviteCounter(email).get()).get("mailCount")).toBe(1);
  });

  it("caps invite emails per address project-wide — the invite itself still saves", async () => {
    const owner = await newOwner();
    await setPlan(owner.rid, "pro");
    const flooded = `invitee-${uniqueId()}@example.com`;
    await inviteCounter(flooded).set(counter(MAIL_DAILY_CAP_INVITES_PER_RECIPIENT));

    expect((await post("/members", owner.token, { email: flooded, perms: PERMS })).status).toBe(201);
    expect((await db().collection("invites").doc(`${emailKey(flooded)}_${owner.rid}`).get()).exists).toBe(true);
    expect((await col(owner.rid, "inviteMail").doc(emailKey(flooded)).get()).exists).toBe(false); // not mailed

    const fresh = `invitee-${uniqueId()}@example.com`;
    expect((await post("/members", owner.token, { email: fresh, perms: PERMS })).status).toBe(201);
    expect((await col(owner.rid, "inviteMail").doc(emailKey(fresh)).get()).exists).toBe(true); // mailed
  });

  it("re-sends an invite at most hourly, even across cancel + re-invite", async () => {
    const owner = await newOwner();
    await setPlan(owner.rid, "pro");
    const email = `invitee-${uniqueId()}@example.com`;
    const mailRef = col(owner.rid, "inviteMail").doc(emailKey(email));

    expect((await post("/members", owner.token, { email, perms: PERMS })).status).toBe(201);
    const firstMailedAt = (await mailRef.get()).get("mailedAt");
    expect(typeof firstMailedAt).toBe("number");

    expect((await del(`/invites/${emailKey(email)}_${owner.rid}`, owner.token)).status).toBe(200);
    expect((await post("/members", owner.token, { email, perms: { ...PERMS, menu: "read" } })).status).toBe(201);

    expect((await mailRef.get()).get("mailedAt")).toBe(firstMailedAt); // no second email
    expect((await inviteCounter(email).get()).get("mailCount")).toBe(1); // no quota spent
    const invite = await db().collection("invites").doc(`${emailKey(email)}_${owner.rid}`).get();
    expect(invite.get("perms").menu).toBe("read"); // but the invite did update
  });

  it("caps free locations per owner; paid ones don't count", async () => {
    const owner = await newOwner(); // sign-up bootstrap = free location #1
    for (let i = 1; i < MAX_FREE_LOCATIONS_PER_OWNER; i++) {
      expect((await post("/restaurants", owner.token, { name: `Extra ${i}` })).status).toBe(201);
    }
    const blocked = await post("/restaurants", owner.token, { name: "One too many" });
    expect(blocked.status).toBe(402);
    expect(blocked.body.error).toBe("location_limit");

    await setPlan(owner.rid, "pro");
    expect((await post("/restaurants", owner.token, { name: "After upgrade" })).status).toBe(201);
  });
});
