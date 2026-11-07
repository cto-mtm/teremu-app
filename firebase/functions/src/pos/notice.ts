import { businessDayIn, posNoticeHidden, type PosPending } from "@teremu/shared";
import { POS_PROVIDERS, type MemberNoticesDoc, type PosProvider } from "../models.js";
import { pendingFor } from "./catalog.js";
import { dayContext } from "./orders.js";
import { db, integrationRef, type IntegrationDoc } from "./store.js";

/**
 * The app-wide "productos por confirmar" notice (docs/pos.md §The notice):
 * what the POS review page asks the owner — the questions and the asked
 * section pairings — for members who can answer them (`integrations:edit`
 * AND `menu:edit`, checked by the caller), after their own "Más tarde".
 * One read per provider (the stored count, `pendingFor`) and one of the
 * member's notices.
 */
export type PosNotice = { provider: PosProvider } & PosPending;

const noticesRef = (rid: string, uid: string) => db().doc(`restaurants/${rid}/memberNotices/${uid}`);

/** "Más tarde" lasts until the next business day of the POS (its zone and
 * cutoff, like the sales it reports). */
const businessToday = async (rid: string, integ: IntegrationDoc): Promise<string> => {
  const ctx = await dayContext(rid, integ);
  return businessDayIn(Date.now(), ctx.timeZone, ctx.cutoff);
};

/** `GET /me`'s `posPending`: the first connected POS with something to
 * answer that this member has not put off for today; null otherwise. */
export async function posNoticeFor(rid: string, uid: string): Promise<PosNotice | null> {
  const [integs, notices] = await Promise.all([
    Promise.all(POS_PROVIDERS.map(async (provider) => ({ provider, integ: (await integrationRef(rid, provider).get()).data() as IntegrationDoc | undefined }))),
    noticesRef(rid, uid).get(),
  ]);
  const dismissed = (notices.data() as MemberNoticesDoc | undefined)?.posPending;
  for (const { provider, integ } of integs) {
    const pending = await pendingFor(rid, provider, integ);
    if (!integ || !pending || pending.questions + pending.sections === 0) continue;
    if (dismissed?.provider === provider && posNoticeHidden(dismissed, await businessToday(rid, integ), pending)) continue;
    return { provider, ...pending };
  }
  return null;
}

/** "Más tarde": hide it for this member until the next business day — with
 * the counts they saw, so more waiting than that shows it again at once. */
export async function dismissPosNotice(rid: string, uid: string, seen: PosNotice): Promise<void> {
  const integ = (await integrationRef(rid, seen.provider).get()).data() as IntegrationDoc | undefined;
  if (integ?.status !== "active") return; // nothing connected: nothing to put off
  const posPending = { provider: seen.provider, day: await businessToday(rid, integ), questions: seen.questions, sections: seen.sections };
  await noticesRef(rid, uid).set({ posPending }, { mergeFields: ["posPending"] });
}
