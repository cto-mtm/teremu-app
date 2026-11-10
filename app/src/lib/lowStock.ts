import type { GroceryRow } from './domain'

/**
 * The "running low" banner (AppShell's notice slot). Frontend only: it is
 * the grocery list's own rows (theoretical stock ÷ usage from sales), so
 * nothing is stored on the server. What the owner did with it is kept per
 * restaurant in this browser (`lowStockKey`):
 *
 *   done        "Ya lo pedí" — those ingredients stay quiet until they stop
 *               being low (stock came in) and run low again.
 *   snoozedOn   "Más tarde" — the whole banner stays away for that day.
 *
 * Pure, so the rules are unit-tested.
 */

/** An ingredient is banner-worthy at fewer than this many days of stock.
 *  The grocery sheet itself lists everything under a week; the banner only
 *  speaks up for what is about to run out. */
export const LOW_STOCK_DAYS = 3

export interface LowStockState {
  done: string[]
  snoozedOn: string | null
}

export const EMPTY_LOW_STOCK: LowStockState = { done: [], snoozedOn: null }

export const lowStockKey = (restaurantId: string): string => `teremu-lowstock:${restaurantId}`

/** Rows that can trigger the banner: real usage, and under `LOW_STOCK_DAYS`.
 *  An ingredient with no sales signal is not a reminder, only a list row. */
export function lowRows(rows: GroceryRow[], withinDays = LOW_STOCK_DAYS): GroceryRow[] {
  return rows.filter((r) => r.usagePerDay > 0 && r.daysLeft < withinDays)
}

/** What the banner shows right now: low rows not marked done, and nothing at all on a snoozed day. */
export function bannerRows(rows: GroceryRow[], state: LowStockState, today: string): GroceryRow[] {
  if (state.snoozedOn === today) return []
  const done = new Set(state.done)
  return lowRows(rows).filter((r) => !done.has(r.ingredient.id))
}

/** "Ya lo pedí": every ingredient in the banner is marked done. */
export function markDone(state: LowStockState, shown: GroceryRow[]): LowStockState {
  return { ...state, done: [...new Set([...state.done, ...shown.map((r) => r.ingredient.id)])] }
}

/** "Más tarde": hidden for the rest of `today`. */
export function snooze(state: LowStockState, today: string): LowStockState {
  return { ...state, snoozedOn: today }
}

/** Forget "done" for ingredients that are no longer low, so the next time they run out they are heard again. */
export function pruneDone(state: LowStockState, rows: GroceryRow[]): LowStockState {
  const low = new Set(lowRows(rows).map((r) => r.ingredient.id))
  const done = state.done.filter((id) => low.has(id))
  return done.length === state.done.length ? state : { ...state, done }
}

/** The local calendar day, YYYY-MM-DD (the owner's day, not UTC's). */
export function localDay(now: Date = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${m}-${d}`
}

/** A stored value that is not the expected shape is the empty state. */
export function parseLowStock(raw: string | null): LowStockState {
  if (!raw) return EMPTY_LOW_STOCK
  try {
    const v = JSON.parse(raw) as Partial<LowStockState>
    return {
      done: Array.isArray(v.done) ? v.done.filter((x): x is string => typeof x === 'string') : [],
      snoozedOn: typeof v.snoozedOn === 'string' ? v.snoozedOn : null,
    }
  } catch {
    return EMPTY_LOW_STOCK
  }
}
