import { createHash } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, type DocumentSnapshot, type WriteBatch } from "firebase-admin/firestore";
import { logger } from "firebase-functions/v2";
import { DEFAULT_LOCALE } from "@teremu/shared";
import { consumeMailQuota, mailKeyHash, ownerInviteEmail, sendMail } from "../mail.js";
import {
  newRestaurantSetupFields,
  OWNER_PERMS,
  paidPlanSchema,
  partnerBlockSchema,
  productAccountSchema,
  type PartnerBlock,
  type PartnerCreateAccount,
  type ProductAccount,
  type StoredAttribution,
} from "../models.js";
import { RequestError } from "../pipeline.js";
import type { Plan } from "../plan.js";
import { emailKey } from "../tenancy.js";

/**
 * Accounts as the partner hub sees them (docs/partner-api.md): opening a
 * restaurant for someone else, its owner invite, and the accounts feed.
 *
 * Stored on restaurants/{rid}: `attribution` (written here once, frozen)
 * and `partner` (what the feed reports and the restaurant does not
 * already hold; kept current by hooks.ts). The feed is every restaurant
 * with a `partner` block, by `partner.updatedAt`.
 */

/** What an unpaid link signup is reported on: the entry paid plan. Free is never reported. */
const ENTRY_PAID_PLAN = "pro";
/** A `signupSource` that is a partner's code (the hub's `?src=p-<code>` link). */
const PARTNER_SOURCE_PREFIX = "p-";
/** Rows per feed page (contract §5); the hub asks again from the last `updatedAt`. */
export const FEED_PAGE = 500;

const restaurants = () => getFirestore().collection("restaurants");
export const iso = (ms: number): string => new Date(ms).toISOString();
const isoOrNull = (ms: number | null): string | null => (ms === null ? null : iso(ms));
/** sha256 hex of the trimmed, lowercased email: all the hub ever gets of it. */
const emailHash = (email: string): string => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

const partnerOf = (snap: DocumentSnapshot): PartnerBlock | null => partnerBlockSchema.safeParse(snap.get("partner")).data ?? null;

function newPartnerBlock(over: Pick<PartnerBlock, "plan" | "ownerEmailHash" | "ownerAcceptedAt" | "updatedAt">): PartnerBlock {
  return { paidPlan: null, activatedAt: null, firstPaidAt: null, interval: null, periodEnd: null, canceledAt: null, ...over };
}

// ── Open an account for someone else ────────────────────────────────

/**
 * An owner invite nobody accepted in this long has lapsed (the hub's decision
 * 72, register row F16): opening an account must not reserve a customer who
 * never answered. A lapsed invite no longer counts as "email already exists",
 * and it is removed when someone opens an account for that email again.
 */
const OWNER_INVITE_LAPSE_MS = 14 * 24 * 60 * 60 * 1000;
const isOwnerInvite = (d: DocumentSnapshot): boolean => d.get("role") === "owner";
const hasLapsed = (d: DocumentSnapshot, now: number): boolean => (d.get("createdAt") as number) <= now - OWNER_INVITE_LAPSE_MS;

/**
 * "Email already exists": it belongs to someone who is a member of any
 * restaurant, or already has a pending owner invite that has not lapsed. A
 * pending STAFF invite does not count — that person is not a customer yet.
 */
async function emailExists(email: string): Promise<boolean> {
  const db = getFirestore();
  const [invites, user] = await Promise.all([
    db.collection("invites").where("emailKey", "==", emailKey(email)).get(),
    getAuth()
      .getUserByEmail(email)
      .catch((err: { code?: string }) => {
        if (err.code === "auth/user-not-found") return null;
        throw err;
      }),
  ]);
  const now = Date.now();
  const owners = invites.docs.filter(isOwnerInvite);
  if (owners.some((d) => !hasLapsed(d, now))) return true;
  // A restaurant that paid counts as accepted (decision 89): its invite never lapses,
  // so nobody can reopen the email and report that paying customer canceled.
  const rids = owners.flatMap((d) => {
    const rid = d.get("restaurantId") as string | undefined;
    return rid ? [restaurants().doc(rid)] : [];
  });
  if (rids.length > 0 && (await db.getAll(...rids)).some((snap) => partnerOf(snap)?.firstPaidAt)) return true;
  if (!user) return false;
  return !(await db.collection(`users/${user.uid}/memberships`).limit(1).get()).empty;
}

/**
 * A restaurant with no owner yet, on the free plan like any signup, with
 * the attribution frozen on it, plus the owner invite: an `invites`
 * document like a staff invite's with `role: "owner"`, which tenancy.ts
 * turns into ownership when that (verified) email signs in.
 */
export async function createAccount(body: PartnerCreateAccount): Promise<ProductAccount> {
  const plan = paidPlanSchema.safeParse(body.plan);
  if (!plan.success) throw new RequestError("unsupported", 422);
  if (await emailExists(body.ownerEmail)) throw new RequestError("email_exists", 409);

  const db = getFirestore();
  const now = Date.now();
  const restRef = restaurants().doc();
  const key = emailKey(body.ownerEmail);
  const attribution: StoredAttribution = {
    source: body.source,
    partnerId: body.partnerId,
    managerId: body.managerId,
    partnerCode: null,
    campaign: null,
    attributedAt: now,
  };
  const batch = db.batch();
  // Whatever owner invite this email still has is a lapsed one (emailExists refused the others): it must not attach later.
  // Its restaurant, never accepted, lapses with it (the hub's decision 89): the feed reports it
  // canceled now, and `updatedAt` moves so the hub reads the change.
  const stale = (await db.collection("invites").where("emailKey", "==", key).get()).docs.filter(isOwnerInvite);
  const lapsedRestaurants = await Promise.all(
    stale.map((d) => d.get("restaurantId") as string | undefined).flatMap((rid) => (rid ? [restaurants().doc(rid).get()] : [])),
  );
  for (const d of stale) batch.delete(d.ref);
  for (const snap of lapsedRestaurants) {
    const old = partnerOf(snap);
    if (!old || old.ownerAcceptedAt !== null || old.firstPaidAt !== null || snap.get("ownerUid") || old.canceledAt !== null) continue;
    batch.update(snap.ref, { "partner.canceledAt": now, "partner.updatedAt": now });
  }
  batch.set(restRef, {
    name: body.businessName,
    createdAt: now,
    ownerUid: null,
    plan: "free",
    scanPeriod: null,
    scanCount: 0,
    ...newRestaurantSetupFields(),
    attribution,
    partner: newPartnerBlock({ plan: plan.data, ownerEmailHash: emailHash(body.ownerEmail), ownerAcceptedAt: null, updatedAt: now }),
  });
  batch.set(db.collection("invites").doc(`${key}_${restRef.id}`), {
    emailKey: key,
    restaurantId: restRef.id,
    email: body.ownerEmail,
    role: "owner",
    perms: OWNER_PERMS,
    createdAt: now,
  });
  await batch.commit();
  await sendOwnerInvite(restRef.id, body.ownerEmail, body.businessName, now);
  return toAccount(await restRef.get())!;
}

/**
 * Teremu's own email to the owner. Best-effort like a staff invite: the
 * invite exists either way, and a skipped or failed mail is only logged
 * (resend is the remedy). The daily caps in mail.ts apply — per
 * restaurant and per recipient — so a retry loop cannot flood an inbox.
 * Written in the default language: nobody has chosen one yet.
 */
async function sendOwnerInvite(rid: string, email: string, restaurantName: string, at: number): Promise<void> {
  const quota = await consumeMailQuota(rid, null, email, "owner-invite");
  if (!quota.ok) {
    logger.warn("owner invite mail skipped: daily mail cap", { rid, limit: quota.limit });
    return;
  }
  await sendMail({
    ...ownerInviteEmail({ locale: DEFAULT_LOCALE, toEmail: email, restaurantName }),
    to: email,
    kind: "owner-invite",
    idempotencyKey: `owner-invite-${mailKeyHash(rid, email)}-${at}`,
  });
}

/** A restaurant the partner API may act on: one it opened, or a link signup. */
export async function loadAccount(rid: string): Promise<DocumentSnapshot> {
  const snap = await restaurants().doc(rid).get();
  if (!partnerOf(snap)) throw new RequestError("not_found", 404);
  return snap;
}

/** The owner invite again. Nothing to do once the owner has accepted. */
export async function resendInvite(rid: string): Promise<void> {
  const snap = await loadAccount(rid);
  if (snap.get("ownerUid")) return;
  const invites = await getFirestore().collection("invites").where("restaurantId", "==", rid).get();
  const invite = invites.docs.find((d) => d.get("role") === "owner");
  if (!invite) throw new RequestError("not_found", 404);
  await sendOwnerInvite(rid, invite.get("email") as string, snap.get("name") as string, Date.now());
}

/** Who pays for the restaurant: its owner, or whoever it was opened for. */
export async function ownerEmail(snap: DocumentSnapshot): Promise<string | undefined> {
  const db = getFirestore();
  const ownerUid = snap.get("ownerUid") as string | null | undefined;
  if (ownerUid) return (await db.doc(`restaurants/${snap.id}/members/${ownerUid}`).get()).get("email") as string | undefined;
  const invites = await db.collection("invites").where("restaurantId", "==", snap.id).get();
  return invites.docs.find((d) => d.get("role") === "owner")?.get("email") as string | undefined;
}

// ── The accounts feed ───────────────────────────────────────────────

/** restaurants/{rid} → the wire shape; null for a restaurant not in the feed. */
function toAccount(snap: DocumentSnapshot): ProductAccount | null {
  const partner = partnerOf(snap);
  if (!partner) return null;
  const createdAt = snap.get("createdAt") as number;
  // Opened by a partner: the frozen block. Otherwise a link signup, whose
  // attribution is its `signupSource` and the day it signed up.
  const attribution: StoredAttribution = (snap.get("attribution") as StoredAttribution | undefined) ?? {
    source: "link",
    partnerId: null,
    managerId: null,
    partnerCode: String(snap.get("signupSource") ?? "").slice(PARTNER_SOURCE_PREFIX.length),
    campaign: null,
    attributedAt: createdAt,
  };
  return productAccountSchema.parse({
    product: "teremu",
    accountId: snap.id,
    businessName: snap.get("name"),
    ownerEmailHash: partner.ownerEmailHash,
    plan: partner.paidPlan ?? partner.plan ?? ENTRY_PAID_PLAN,
    interval: partner.interval,
    createdAt: iso(createdAt),
    ownerAcceptedAt: isoOrNull(partner.ownerAcceptedAt),
    activatedAt: isoOrNull(partner.activatedAt),
    firstPaidAt: isoOrNull(partner.firstPaidAt),
    periodEnd: isoOrNull(partner.periodEnd),
    canceledAt: isoOrNull(partner.canceledAt),
    attribution: { ...attribution, attributedAt: iso(attribution.attributedAt) },
    updatedAt: iso(partner.updatedAt),
  } satisfies ProductAccount);
}

/** Accounts changed at or after `since` (epoch ms), oldest change first. */
export async function listAccounts(since: number): Promise<ProductAccount[]> {
  const snap = await restaurants().where("partner.updatedAt", ">=", since).orderBy("partner.updatedAt", "asc").limit(FEED_PAGE).get();
  return snap.docs.flatMap((d) => toAccount(d) ?? []);
}

// ── What hooks.ts calls ─────────────────────────────────────────────

export function linkSignupFields(signupSource: string, ownerEmailAddress: string, at: number): { partner?: PartnerBlock } {
  if (!signupSource.startsWith(PARTNER_SOURCE_PREFIX) || signupSource.length === PARTNER_SOURCE_PREFIX.length) return {};
  // Signed up alone: the owner is there from the first moment.
  return { partner: newPartnerBlock({ plan: null, ownerEmailHash: emailHash(ownerEmailAddress), ownerAcceptedAt: at, updatedAt: at }) };
}

/** Only ever called for an owner invite, which only this module writes — on a restaurant that has the block. */
export function stampOwnerAccepted(batch: WriteBatch, rid: string, at: number): void {
  batch.update(restaurants().doc(rid), { "partner.ownerAcceptedAt": at, "partner.updatedAt": at });
}

/** Read, and write only when `change` returns something: a no-op for a
 * restaurant outside the feed, and no `updatedAt` bump when nothing moved. */
async function update(rid: string, change: (partner: PartnerBlock, now: number) => Partial<PartnerBlock> | null): Promise<void> {
  const db = getFirestore();
  const ref = restaurants().doc(rid);
  await db.runTransaction(async (tx) => {
    const partner = partnerOf(await tx.get(ref));
    const now = Date.now();
    const patch = partner && change(partner, now);
    if (!patch) return;
    tx.update(ref, Object.fromEntries(Object.entries({ ...patch, updatedAt: now }).map(([k, v]) => [`partner.${k}`, v])));
  });
}

export const stampActivated = (rid: string): Promise<void> =>
  update(rid, (partner, now) => (partner.activatedAt ? null : { activatedAt: now }));

/** A reported field that lives on the restaurant itself (its name) changed. */
export const touch = (rid: string): Promise<void> => update(rid, () => ({}));

/**
 * A subscription event. Before the first payment there is nothing to
 * report. After it: the plan and interval the subscription is on now (the
 * owner may switch in Stripe's portal), and the cancellation — at once
 * (the plan fell to free: the paid period ends now) or set for the end of
 * the period, or withdrawn. The period itself moves only with payments
 * and refunds (payments.ts).
 */
export const applyBilling = (rid: string, billing: { plan: Plan; interval: "month" | "year"; canceledAt: number | null }): Promise<void> =>
  update(rid, (partner, now) => {
    if (!partner.firstPaidAt) return null;
    const next: Partial<PartnerBlock> =
      billing.plan === "free"
        ? { canceledAt: partner.canceledAt ?? billing.canceledAt, periodEnd: Math.min(partner.periodEnd ?? now, now) }
        : { paidPlan: billing.plan, interval: billing.interval, canceledAt: billing.canceledAt };
    const changed = (Object.keys(next) as (keyof PartnerBlock)[]).some((k) => next[k] !== partner[k]);
    return changed ? next : null;
  });
