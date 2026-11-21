import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import type { Request } from "firebase-functions/v2/https";
import {
  DEFAULT_RESTAURANT_NAME,
  memberDocSchema,
  newRestaurantSetupFields,
  normalizeName,
  OWNER_PERMS,
  type MemberDoc,
  type MembershipDoc,
  type PermLevel,
  type Perms,
} from "./models.js";
import { linkSignupFields, ownerAccepted } from "./partners/hooks.js";

/**
 * Multi-member, multi-location tenancy. Data lives under
 * restaurants/{rid}/…; a user's memberships are indexed at
 * users/{uid}/memberships/{rid} (one per restaurant they belong to —
 * see docs/multi-location-plan.md). Per request, the active location is:
 *
 *   1. `X-Restaurant-Id` header, if it names a restaurant the caller is
 *      actually a member of (validated against restaurants/{rid}/members/{uid}).
 *   2. Otherwise the caller's default membership — earliest by `addedAt`.
 *      A stale/missing header silently falls back here instead of erroring.
 *
 * Before that lookup runs, sign-in resolution ensures the caller has at
 * least one membership:
 *   - attach every pending invite for their email (one membership each;
 *     an owner invite makes them the owner of a restaurant opened for them)
 *   - bootstrap a solo restaurant, but ONLY if they end up with zero
 *     memberships and had zero pending invites (never give an
 *     invited-only user a stray extra restaurant)
 */

export interface Member {
  uid: string;
  rid: string;
  email: string;
  role: "owner" | "member";
  perms: Perms;
}

const emailKey = (email: string): string => normalizeName(email.toLowerCase());

/** Load a validated Member for a specific (uid, rid) pair, or null if
 * there is no membership doc there (removed, never invited, bad id…). */
async function loadMember(
  uid: string,
  email: string,
  rid: string,
): Promise<Member | null> {
  const db = getFirestore();
  const snap = await db.doc(`restaurants/${rid}/members/${uid}`).get();
  const parsed = memberDocSchema.safeParse(snap.data());
  if (!parsed.success) return null;
  return { uid, rid, email, role: parsed.data.role, perms: parsed.data.perms };
}

/** Attach every pending invite for this email: one members doc + one
 * memberships index entry per invite, then delete the invite. Idempotent
 * — an invite is consumed exactly once, so re-running finds nothing. */
/** Returns how many invites were attached (0 on the hot path).
 *
 * An OWNER invite (`role: "owner"`, written by the partner API for a
 * restaurant it opened with no owner — docs/partner-api.md) hands over a
 * whole restaurant, so it attaches only to a VERIFIED email; until then
 * it stays pending. A staff invite attaches as it always has. */
async function attachPendingInvites(uid: string, email: string, emailVerified: boolean): Promise<number> {
  const db = getFirestore();
  const invitesSnap = await db.collection("invites").where("emailKey", "==", emailKey(email)).get();
  const invites = invitesSnap.docs.filter((d) => d.get("role") !== "owner" || emailVerified);
  if (invites.length === 0) return 0;

  const batch = db.batch();
  for (const inviteDoc of invites) {
    const inviteRid = inviteDoc.get("restaurantId") as string;
    const role = inviteDoc.get("role") === "owner" ? "owner" : "member";
    const perms = role === "owner" ? OWNER_PERMS : (inviteDoc.get("perms") as Perms);
    const addedAt = Date.now();
    const member: MemberDoc = { email, role, perms, addedAt };
    const membership: MembershipDoc = { role, addedAt };
    batch.set(db.doc(`restaurants/${inviteRid}/members/${uid}`), member);
    batch.set(db.doc(`users/${uid}/memberships/${inviteRid}`), membership);
    if (role === "owner") {
      batch.update(db.doc(`restaurants/${inviteRid}`), { ownerUid: uid });
      ownerAccepted(batch, inviteRid, addedAt);
    }
    // Kept for existence/legacy default only — no longer used to resolve
    // the active location (that's the memberships index, below).
    batch.set(db.collection("users").doc(uid), { restaurantId: inviteRid }, { merge: true });
    batch.delete(inviteDoc.ref);
  }
  await batch.commit();
  return invites.length;
}

/** Bootstrap a fresh solo restaurant with this user as owner (free plan).
 * `signupSource` is the attribution slug the client captured from `?src=`
 * on its first landing (a marketing campaign id, a partner code); written
 * once here, never updated, and only ever counted (metrics-plan.md §6). */
async function bootstrapRestaurant(uid: string, email: string, signupSource?: string): Promise<void> {
  const db = getFirestore();
  const restRef = db.collection("restaurants").doc();
  const addedAt = Date.now();
  const member: MemberDoc = { email, role: "owner", perms: OWNER_PERMS, addedAt };
  const membership: MembershipDoc = { role: "owner", addedAt };
  const batch = db.batch();
  batch.set(restRef, {
    name: DEFAULT_RESTAURANT_NAME,
    createdAt: addedAt,
    ownerUid: uid,
    plan: "free",
    scanPeriod: null,
    scanCount: 0,
    // A partner's link (`p-<code>`) also puts the restaurant in the
    // partner API's accounts feed (docs/partner-api.md).
    ...(signupSource ? { signupSource, ...linkSignupFields(signupSource, email, addedAt) } : {}),
    ...newRestaurantSetupFields(),
  });
  batch.set(restRef.collection("members").doc(uid), member);
  batch.set(db.collection("users").doc(uid), { restaurantId: restRef.id }, { merge: true });
  batch.set(db.doc(`users/${uid}/memberships/${restRef.id}`), membership);
  await batch.commit();
}

/** Ensure the caller has at least one membership: attach any pending
 * invites, and bootstrap a solo restaurant only for truly new users
 * (zero memberships AND zero invites attached just now). */
async function ensureMemberships(uid: string, email: string, emailVerified: boolean, signupSource?: string): Promise<void> {
  const db = getFirestore();
  // Both reads in one round trip — this runs on EVERY request. Bootstrap
  // only a caller with no membership who wasn't just invited somewhere.
  const [attached, memberships] = await Promise.all([
    attachPendingInvites(uid, email, emailVerified),
    db.collection(`users/${uid}/memberships`).limit(1).get(),
  ]);
  if (memberships.empty && attached === 0) {
    await bootstrapRestaurant(uid, email, signupSource);
  }
}

/** The caller's default active location: earliest membership by
 * `addedAt`. Assumes ensureMemberships has already run (so at least one
 * membership exists). */
async function defaultMember(uid: string, email: string): Promise<Member> {
  const db = getFirestore();
  const snap = await db
    .collection(`users/${uid}/memberships`)
    .orderBy("addedAt", "asc")
    .limit(1)
    .get();
  const rid = snap.docs[0]?.id;
  if (!rid) {
    // Should be unreachable — ensureMemberships guarantees at least one
    // membership — but fail loudly rather than silently pick a bad rid.
    throw new Error(`no membership found for uid=${uid} after ensureMemberships`);
  }
  const member = await loadMember(uid, email, rid);
  if (!member) {
    throw new Error(`memberships/${rid} indexed for uid=${uid} but restaurants/${rid}/members/${uid} is missing`);
  }
  return member;
}

/**
 * Resolve the caller's active membership. `requestedRid` is the
 * (unvalidated) `X-Restaurant-Id` header value — validated against
 * actual membership here; a missing or stale value falls back to the
 * default location rather than erroring.
 */
export async function resolveMember(
  uid: string,
  email: string,
  requestedRid?: string,
  signupSource?: string,
  /** The token says the email is verified: required to accept an owner invite. */
  emailVerified = false,
): Promise<Member> {
  // The requested location's member doc loads alongside the sign-in
  // bookkeeping: for an existing member (every request after the first)
  // that is one round trip instead of three.
  const [, member] = await Promise.all([
    ensureMemberships(uid, email, emailVerified, signupSource),
    requestedRid ? loadMember(uid, email, requestedRid) : Promise.resolve(null),
  ]);
  if (member) return member;
  if (requestedRid) {
    // The parallel read can predate an invite this very request attached;
    // re-read once (miss path only) before falling back.
    const retried = await loadMember(uid, email, requestedRid);
    if (retried) return retried;
    // Missing header membership (stale localStorage rid, removed from
    // that location, typo'd id…) — fall through to the default.
  }

  return defaultMember(uid, email);
}

const headerRid = (req: Request): string | undefined => {
  const value = req.headers["x-restaurant-id"];
  const rid = Array.isArray(value) ? value[0] : value;
  return typeof rid === "string" && rid.length > 0 ? rid : undefined;
};

/** Attribution slugs: a campaign id, a partner code, `instagram:bio`…
 * Lower-case, short, no spaces; anything else is dropped, never rejected. */
const SIGNUP_SOURCE_RE = /^[a-z0-9][a-z0-9:._-]{0,63}$/;

/** The `X-Signup-Source` header the client sends on its first `/me` after
 * landing with `?src=`; only used when that call bootstraps a restaurant. */
const headerSignupSource = (req: Request): string | undefined => {
  const value = req.headers["x-signup-source"];
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== "string") return undefined;
  const slug = raw.trim().toLowerCase();
  return SIGNUP_SOURCE_RE.test(slug) ? slug : undefined;
};

/**
 * Verify the bearer token and resolve the caller's active membership.
 * null = not authenticated (no token, or one that doesn't verify) → 401.
 * A failure AFTER the token verified (Firestore unavailable mid-lookup)
 * is not the caller's fault: it throws, so the router logs it and
 * answers 500 instead of a 401 that looks like a bad sign-in.
 */
export async function requireMember(req: Request): Promise<Member | null> {
  const header = req.headers.authorization ?? "";
  const match = header.match(/^Bearer (.+)$/);
  if (!match) return null;
  let decoded;
  try {
    decoded = await getAuth().verifyIdToken(match[1]);
  } catch {
    return null;
  }
  const email = decoded.email ?? `${decoded.uid}@no-email.local`;
  return resolveMember(decoded.uid, email, headerRid(req), headerSignupSource(req), decoded.email_verified === true);
}

const RANK: Record<PermLevel, number> = { none: 0, read: 1, edit: 2 };

/** Permission check — owners bypass everything. */
export function can(
  member: Member,
  area: keyof Perms,
  level: PermLevel = "read",
): boolean {
  if (member.role === "owner") return true;
  if (area === "scan") return member.perms.scan;
  const held = member.perms[area] as PermLevel;
  return RANK[held] >= RANK[level];
}

export { emailKey };
