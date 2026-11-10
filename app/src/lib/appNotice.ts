/**
 * Which app notice is shown (docs/pos.md §The notice): at most ONE at a
 * time, the first active one in priority order, drawn in AppShell's slot.
 * Kept pure so the rules are unit-tested; `composables/useAppNotice.ts`
 * feeds it from the profile (GET /me decides who sees what, after each
 * person's own snooze/dismiss) and the route.
 *
 *   posPending     the POS review page's questions — they decide which dish
 *                  every sale lands on.
 *   bankStatement  "upload last month's statement" (docs/bank-feeds.md
 *                  §The monthly loop) — a monthly reminder for finance
 *                  editors; it waits while the POS notice is up and shows
 *                  once that one is answered or put off.
 *
 *   lowStock       "Se acaban X, Y" — ingredients about to run out
 *                  (lib/lowStock.ts). Computed in the browser from the
 *                  grocery list; "done" / "later" are kept in this browser,
 *                  not on the server. Last in priority: it never hides a
 *                  notice that needs an answer.
 *
 * Email invoices waiting (`emailWaiting`, Triage's paywall banner) can join
 * the same way: an id here, a rule below, its copy in useAppNotice.
 */
export const APP_NOTICES = ['posPending', 'bankStatement', 'lowStock'] as const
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

/**
 * The bank reminder shows when GET /me says last month's statement is due
 * for this member (null without finance:edit, after their "Recordarme en 3
 * días" / "Este mes no", and for feed-linked accounts), on any normal page.
 * Its action is the scanner, which is chromeless, so there is no page of
 * its own to step aside on.
 */
export const bankNoticeActive = (p: { due: boolean; chrome: boolean }): boolean => p.due && p.chrome

/** The low-stock banner: something is about to run out and the member can see the pantry. */
export const lowStockNoticeActive = (p: { count: number; chrome: boolean }): boolean => p.count > 0 && p.chrome
