import { z, type ZodType } from 'zod'
import { apiFetch } from './api'

/** A runaway guard: 20 pages of the API's 500 is 10,000 documents. */
export const MAX_PAGES = 20

export type WindowResult<T> = { ok: true; data: T[]; partial: boolean } | { ok: false; error: string }

/**
 * GET a windowed list (`/invoices`, `/revenue`, `/expenses`) for the last
 * `days` days, newest first, following the server's `nextAfter` cursor
 * (the page size lives only in api.ts). It stops at the last page, or as
 * soon as the last document received is past what the caller needs
 * (`stop`) — the chart range tabs (docs/client-feedback-2026-11-plan.md
 * #9) page only as far as the selected range reaches. Running out of
 * pages before either says so (`partial`), never a silently short list.
 * Repeats are dropped by id.
 */
export async function fetchWindow<T extends { id: string }>(
  path: string,
  opts: { days: number; stop?: (last: T) => boolean },
  schema: ZodType<T[]>,
): Promise<WindowResult<T>> {
  const pageSchema = z.object({ items: schema, nextAfter: z.string().nullable().catch(null) })
  const out: T[] = []
  const seen = new Set<string>()
  let after: string | null = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const q: string = `${path}?days=${opts.days}&paged=1` + (after ? `&after=${encodeURIComponent(after)}` : '')
    const res = await apiFetch<{ items: T[]; nextAfter: string | null }>(q, undefined, pageSchema as ZodType<{ items: T[]; nextAfter: string | null }>)
    if (!res.ok) return res
    for (const doc of res.data.items) {
      if (seen.has(doc.id)) continue
      seen.add(doc.id)
      out.push(doc)
    }
    const last = res.data.items[res.data.items.length - 1]
    if (!res.data.nextAfter || !last || opts.stop?.(last)) return { ok: true, data: out, partial: false }
    after = res.data.nextAfter
  }
  return { ok: true, data: out, partial: true }
}
