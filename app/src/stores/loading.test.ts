import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

// The stores' load bookkeeping — `loaded` (empty states wait for it) and
// the one-document read (refreshOne) — with the network mocked out.
const api = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  fetchWindow: vi.fn(),
}))
vi.mock('../lib/api', () => ({
  apiFetch: api.apiFetch,
  apiUpload: vi.fn(),
  fetchBlobUrl: vi.fn(),
  writeEpoch: () => 0,
}))
vi.mock('../lib/windowFetch', () => ({ fetchWindow: api.fetchWindow }))
vi.mock('../lib/compress', () => ({ compressReceipt: vi.fn() }))
// analytics -> firebase touches `window` at import; these tests run in Node.
vi.mock('../lib/analytics', () => ({ track: vi.fn(), identify: vi.fn() }))

const { useInvoicesStore } = await import('./invoices')
const { useKitchenStore } = await import('./kitchen')

const doc = (id: string) => ({ id, status: 'approved', lineItems: [], total: 10, createdAt: 1, warnings: [] })

beforeEach(() => {
  setActivePinia(createPinia())
  api.apiFetch.mockReset()
  api.fetchWindow.mockReset()
  api.fetchWindow.mockResolvedValue({ ok: true, data: [], partial: false })
  api.apiFetch.mockResolvedValue({ ok: true, data: [] })
})

describe('loaded', () => {
  it('kitchen: false until a load completes, false again after reset()', async () => {
    const kitchen = useKitchenStore()
    expect(kitchen.loaded).toBe(false)
    await kitchen.refresh()
    expect(kitchen.loaded).toBe(true)
    kitchen.reset()
    expect(kitchen.loaded).toBe(false)
  })

  it('invoices: set by a load (even a failed one), cleared by reset()', async () => {
    const store = useInvoicesStore()
    api.fetchWindow.mockResolvedValueOnce({ ok: false, error: 'offline' })
    await store.refresh()
    expect(store.loaded).toBe(true)
    store.reset()
    expect(store.loaded).toBe(false)
  })
})

describe('invoices.refreshOne', () => {
  it('keeps a document outside the list in byId across a list refresh', async () => {
    const store = useInvoicesStore()
    api.apiFetch.mockResolvedValueOnce({ ok: true, data: doc('old') })
    expect(await store.refreshOne('old')).toBe('ok')
    expect(store.byId.has('old')).toBe(true)
    expect(store.invoices).toHaveLength(0) // never in the list's own views
    await store.refresh()
    expect(store.byId.has('old')).toBe(true)
  })

  it('tells not-found (404) from a failure worth retrying', async () => {
    const store = useInvoicesStore()
    api.apiFetch.mockResolvedValueOnce({ ok: false, error: '"invoice not found"', status: 404 })
    expect(await store.refreshOne('gone')).toBe('not_found')
    api.apiFetch.mockResolvedValueOnce({ ok: false, error: 'Failed to fetch' })
    expect(await store.refreshOne('gone')).toBe('error')
    api.apiFetch.mockResolvedValueOnce({ ok: false, error: 'HTTP 500', status: 500 })
    expect(await store.refreshOne('gone')).toBe('error')
  })

  it('drops a read that a location switch overtook', async () => {
    const store = useInvoicesStore()
    let answer!: (v: unknown) => void
    api.apiFetch.mockReturnValueOnce(new Promise((r) => (answer = r)))
    const pending = store.refreshOne('x')
    store.reset()
    answer({ ok: true, data: doc('x') })
    expect(await pending).toBe('error')
    expect(store.byId.has('x')).toBe(false)
  })
})
