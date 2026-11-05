import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { fetchWindow, MAX_PAGES } from './windowFetch'

// fetchWindow's paging rules (docs/client-feedback-2026-11-plan.md #9),
// against a scripted API: every page is one call, so the calls ARE the
// Firestore reads the chart range tabs cost.
const apiFetch = vi.fn()
vi.mock('./api', () => ({ apiFetch: (...args: unknown[]) => apiFetch(...args) }))

type Doc = { id: string; createdAt: number }
const schema = z.array(z.object({ id: z.string(), createdAt: z.number() }))
const docs = (from: number, n: number): Doc[] => Array.from({ length: n }, (_, i) => ({ id: `d${from + i}`, createdAt: 1000 - (from + i) }))
const page = (items: Doc[], nextAfter: string | null) => ({ ok: true, data: { items, nextAfter } })

beforeEach(() => apiFetch.mockReset())

describe('fetchWindow', () => {
  it('follows nextAfter while a page is full, then stops on the last page', async () => {
    apiFetch.mockResolvedValueOnce(page(docs(0, 3), 'c1')).mockResolvedValueOnce(page(docs(3, 2), null))
    const res = await fetchWindow('/invoices', { days: 180 }, schema)
    expect(res).toEqual({ ok: true, data: [...docs(0, 3), ...docs(3, 2)], partial: false })
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(apiFetch.mock.calls[0][0]).toBe('/invoices?days=180&paged=1')
    expect(apiFetch.mock.calls[1][0]).toBe('/invoices?days=180&paged=1&after=c1')
  })

  it('one short page is one call', async () => {
    apiFetch.mockResolvedValueOnce(page(docs(0, 2), null))
    const res = await fetchWindow('/revenue', { days: 366 }, schema)
    expect(res.ok && res.data).toHaveLength(2)
    expect(apiFetch).toHaveBeenCalledTimes(1)
  })

  it('drops repeats by id', async () => {
    apiFetch.mockResolvedValueOnce(page(docs(0, 3), 'c1')).mockResolvedValueOnce(page(docs(2, 3), null))
    const res = await fetchWindow('/invoices', { days: 180 }, schema)
    expect(res.ok && res.data.map((d) => d.id)).toEqual(['d0', 'd1', 'd2', 'd3', 'd4'])
  })

  it('fails as a whole when a later page fails — never a silently short list', async () => {
    apiFetch.mockResolvedValueOnce(page(docs(0, 3), 'c1')).mockResolvedValueOnce({ ok: false, error: 'boom' })
    expect(await fetchWindow('/invoices', { days: 180 }, schema)).toEqual({ ok: false, error: 'boom' })
  })

  it('stops at the range boundary: no page past the oldest doc the caller needs', async () => {
    apiFetch.mockResolvedValueOnce(page(docs(0, 3), 'c1')).mockResolvedValueOnce(page(docs(3, 3), 'c2'))
    // createdAt 1000, 999, 998 | 997, 996, 995 — the range reaches 996.
    const res = await fetchWindow('/invoices', { days: 180, stop: (last: Doc) => last.createdAt < 996 }, schema)
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(res).toMatchObject({ ok: true, partial: false })
  })

  it('flags partial history when the page guard runs out first', async () => {
    let n = 0
    apiFetch.mockImplementation(async () => page(docs((n += 1) * 10, 2), `c${n}`))
    const res = await fetchWindow('/invoices', { days: 366 }, schema)
    expect(apiFetch).toHaveBeenCalledTimes(MAX_PAGES)
    expect(res).toMatchObject({ ok: true, partial: true })
    expect(res.ok && res.data).toHaveLength(MAX_PAGES * 2)
  })
})
