import { createHmac } from "node:crypto";
import { defineSecret } from "firebase-functions/params";
import { getFirestore } from "firebase-admin/firestore";
import { bankNameForCode, last4Of, normalizeAccountNumber, periodCovered, previousMonth, todayIn, type Currency } from "@teremu/shared";
import { RequestError } from "../pipeline.js";
import type { BankAccountChoice, BankAccountDoc, MemberNoticesDoc } from "../models.js";

/**
 * Bank accounts (docs/bank-feeds.md §Data model). An account is owned by
 * exactly one location; its identity, when a file carries the full number,
 * is a keyed fingerprint — never the number, which is used once here and
 * dropped. A plain hash would not do: a Spanish account number is
 * guessable from bank and branch, so an unkeyed SHA-256 is brute-forceable.
 */

/** HMAC key for account fingerprints (Secret Manager, docs/security.md). */
export const BANK_ACCOUNT_KEY = defineSecret("BANK_ACCOUNT_KEY");
// The emulator and the suite run on a fixed development key (offline rule,
// like helpers/sealer.ts). Never change it: local fingerprints would stop
// recognising their accounts.
const DEV_KEY = "teremu-dev-bank-account-key";

function hmacKey(): string {
  const key = process.env.BANK_ACCOUNT_KEY;
  if (key) return key;
  const offline = process.env.FUNCTIONS_EMULATOR === "true" || Boolean(process.env.TEREMU_TEST_MOCKS);
  if (!offline) throw new Error("BANK_ACCOUNT_KEY not set");
  return DEV_KEY;
}

/** The account's fingerprint: HMAC-SHA256 of its normalized number (a CCC as its IBAN). */
export const fingerprintOf = (number: string): string => createHmac("sha256", hmacKey()).update(normalizeAccountNumber(number)).digest("hex");

const db = () => getFirestore();
export const accountsCol = (rid: string) => db().collection(`restaurants/${rid}/bankAccounts`);
const claimRef = (fingerprint: string) => db().doc(`bankAccountClaims/${fingerprint}`);

/** The wire shape: the fingerprint is never returned. */
export function accountView(id: string, doc: BankAccountDoc) {
  const { fingerprint: _fingerprint, ...rest } = doc;
  return { id, ...rest };
}

export async function listAccounts(rid: string) {
  const snap = await accountsCol(rid).orderBy("createdAt").get();
  return snap.docs.map((d) => accountView(d.id, d.data() as BankAccountDoc));
}

export interface AccountHints {
  /** Full number from the file — fingerprinted, then forgotten. */
  number?: string;
  bankCode?: string;
  last4?: string;
  bankName?: string;
  currency: Currency;
  country: string | null;
  /** PLAN_LIMITS.bankAccounts */
  limit: number;
}

/**
 * The account a statement goes to. A fingerprint already known in this
 * location wins (the next month's Norma 43 lands on its account by
 * itself); one claimed by another location is refused; otherwise the
 * owner's pick, or a new account within the plan's limit.
 */
export async function resolveAccount(rid: string, uid: string, choice: BankAccountChoice, hints: AccountHints): Promise<{ id: string; doc: BankAccountDoc }> {
  const fingerprint = hints.number ? fingerprintOf(hints.number) : null;
  if (fingerprint) {
    const known = await accountsCol(rid).where("fingerprint", "==", fingerprint).limit(1).get();
    const hit = known.docs[0];
    if (hit) {
      if ("id" in choice && choice.id !== hit.id) throw new RequestError("account_mismatch", 409);
      return { id: hit.id, doc: hit.data() as BankAccountDoc };
    }
  }

  if ("id" in choice) {
    const ref = accountsCol(rid).doc(choice.id);
    const snap = await ref.get();
    if (!snap.exists) throw new RequestError("account_not_found", 404);
    const doc = snap.data() as BankAccountDoc;
    if (fingerprint && doc.fingerprint && doc.fingerprint !== fingerprint) throw new RequestError("account_mismatch", 409);
    if (fingerprint && !doc.fingerprint) {
      // The account learns its identity the first time a file carries the number.
      await db().runTransaction(async (tx) => {
        const claim = await tx.get(claimRef(fingerprint));
        if (claim.exists && claim.get("rid") !== rid) throw new RequestError("account_claimed", 409);
        tx.set(claimRef(fingerprint), { rid, ownerUid: uid, createdAt: Date.now() });
        tx.update(ref, { fingerprint });
      });
      doc.fingerprint = fingerprint;
    }
    return { id: ref.id, doc };
  }

  const active = await accountsCol(rid).where("status", "==", "active").count().get();
  if (active.data().count >= hints.limit) throw new RequestError("bank_account_limit", 402);
  const bankName = hints.bankName ?? bankNameForCode(hints.bankCode) ?? null;
  const last4 = choice.new.last4?.toUpperCase() ?? hints.last4 ?? (hints.number ? last4Of(hints.number) : null);
  const doc: BankAccountDoc = {
    label: choice.new.label ?? ([bankName, last4 ? `••${last4}` : null].filter(Boolean).join(" ") || "••••"),
    bankName,
    bankCode: hints.bankCode ?? null,
    last4,
    kind: choice.new.kind ?? "checking",
    currency: hints.currency,
    country: hints.country,
    fingerprint,
    mappings: {},
    coveredFrom: null,
    coveredThrough: null,
    status: "active",
    createdAt: Date.now(),
    createdBy: uid,
  };
  const ref = accountsCol(rid).doc();
  await db().runTransaction(async (tx) => {
    if (fingerprint) {
      const claim = await tx.get(claimRef(fingerprint));
      // One account, one owning location: the same debit stored in two
      // restaurants would be reconciled twice (§Multi-location).
      if (claim.exists && claim.get("rid") !== rid) throw new RequestError("account_claimed", 409);
      tx.set(claimRef(fingerprint), { rid, ownerUid: uid, createdAt: Date.now() });
    }
    tx.set(ref, doc);
  });
  return { id: ref.id, doc };
}

/** Release every claim a deleted location held (DELETE /restaurants/:rid). */
export async function releaseBankClaims(rid: string): Promise<void> {
  const claims = await db().collection("bankAccountClaims").where("rid", "==", rid).get();
  const batch = db().batch();
  claims.docs.forEach((d) => batch.delete(d.ref));
  if (!claims.empty) await batch.commit();
}

// ── The monthly banner (§The monthly loop, step 1) ──────────────────

const noticesRef = (rid: string, uid: string) => db().doc(`restaurants/${rid}/memberNotices/${uid}`);

/**
 * `GET /me`'s `bankStatementDue`: last month, and the active accounts whose
 * statements don't cover it yet — after this person's snooze / dismiss.
 * Null before any account exists (discovery is the empty state, never a nag).
 */
export async function statementDue(rid: string, uid: string, timezone: string | null): Promise<{ period: string; accounts: { id: string; label: string }[] } | null> {
  const today = todayIn(timezone);
  const period = previousMonth(today);
  const [accounts, notices] = await Promise.all([accountsCol(rid).where("status", "==", "active").get(), noticesRef(rid, uid).get()]);
  const due = accounts.docs
    .map((d) => ({ id: d.id, doc: d.data() as BankAccountDoc }))
    .filter((a) => !periodCovered(a.doc.coveredThrough, period))
    .map((a) => ({ id: a.id, label: a.doc.label }));
  if (due.length === 0) return null;
  const notice = (notices.data() as MemberNoticesDoc | undefined)?.bankStatement;
  if (notice?.period === period && (notice.dismissed || (notice.snoozedUntil && notice.snoozedUntil > today))) return null;
  return { period, accounts: due };
}

/** "Remind me in 3 days" / "Not this month", per person and month. */
export async function setStatementNotice(rid: string, uid: string, timezone: string | null, period: string, action: "snooze" | "dismiss"): Promise<void> {
  const until = todayIn(timezone, Date.now() + 3 * 86_400_000);
  const bankStatement = action === "dismiss" ? { period, dismissed: true } : { period, snoozedUntil: until };
  // Replaces this notice only (an older month's state goes with it).
  await noticesRef(rid, uid).set({ bankStatement }, { mergeFields: ["bankStatement"] });
}
