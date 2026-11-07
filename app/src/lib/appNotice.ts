/**
 * Which app notice is shown (docs/pos.md §The notice): at most ONE at a
 * time, the first active one in priority order. Kept pure so the rules are
 * unit-tested; `composables/useAppNotice.ts` feeds it from the profile
 * (GET /me decides who sees what, after each person's own snooze/dismiss)
 * and the route.
 *
 *   posPending     the POS review page's questions — they decide which dish
 *                  every sale lands on. App-wide, in AppShell's slot.
 *   bankStatement  "upload last month's statement" — still rendered on Pulse
 *                  (BankStatementBanner, docs/bank-feeds.md), so it only
 *                  competes there; it yields to the POS notice.
 *
 * Email invoices waiting (`emailWaiting`, Triage's paywall banner) can join
 * the same way: an id here, a rule below, its render site asking the winner.
 */
export const APP_NOTICES = ['posPending', 'bankStatement'] as const
export type AppNoticeId = (typeof APP_NOTICES)[number]

/** The notice that wins: the first active one in `APP_NOTICES` order. */
export function pickNotice(active: Partial<Record<AppNoticeId, boolean>>): AppNoticeId | null {
  return APP_NOTICES.find((id) => active[id]) ?? null
}

export interface PosPendingNotice {
  provider: string
  questions: number
  sections: number
}

/**
 * The POS notice shows when GET /me says something waits for this member
 * (it is null for members without integrations:edit AND menu:edit, and
 * after their "Más tarde"), on any normal page — not on a chromeless or
 * focused one (the scanner, sign-in, the restaurant setup), and not on the
 * review page it points to.
 */
export function posNoticeActive(p: {
  pending: PosPendingNotice | null | undefined
  chrome: boolean
  routeName: string | null
  routeProvider: string | null
}): boolean {
  if (!p.pending || !p.chrome) return false
  if (p.pending.questions + p.pending.sections <= 0) return false
  return !(p.routeName === 'pos-links' && p.routeProvider === p.pending.provider)
}

/** The bank banner competes only where it is rendered: on Pulse. */
export const bankNoticeActive = (p: { due: boolean; routeName: string | null }): boolean => p.due && p.routeName === 'pulse'
