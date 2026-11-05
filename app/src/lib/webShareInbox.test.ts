import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SHARE_TTL_MS, clearWebShares, listWebShares, loadWebShare } from './webShareInbox'

// The page side of the PWA share inbox against an in-memory Cache Storage
// shaped like what public/sw.js writes: `/__share-inbox/<ms>-<idx>-<name>`,
// name in X-File-Name, type in Content-Type.

const ORIGIN = 'https://app.test'
const abs = (u: string | Request): string => new URL(typeof u === 'string' ? u : u.url, ORIGIN).href

interface Stored {
  body: string
  headers: Record<string, string>
}

function fakeCaches() {
  const stores = new Map<string, Map<string, Stored>>()
  const open = vi.fn(async (name: string) => {
    let m = stores.get(name)
    if (!m) stores.set(name, (m = new Map()))
    const entries = m
    return {
      keys: async () => [...entries.keys()].map((k) => new Request(k)),
      match: async (req: string | Request) => {
        const v = entries.get(abs(req))
        return v ? new Response(v.body, { headers: v.headers }) : undefined
      },
      delete: async (req: string | Request) => entries.delete(abs(req)),
      put: async (req: string | Request, res: Response) => {
        const headers: Record<string, string> = {}
        res.headers.forEach((v, k) => (headers[k] = v))
        entries.set(abs(req), { body: await res.text(), headers })
      },
    }
  })
  return { stores, open, has: vi.fn(async (name: string) => stores.has(name)) }
}

let fc: ReturnType<typeof fakeCaches>

async function put(key: string, body: string, headers: Record<string, string>): Promise<void> {
  const cache = await fc.open('teremu-share-inbox')
  await cache.put(key, new Response(body, { headers }))
}

beforeEach(() => {
  fc = fakeCaches()
  vi.stubGlobal('caches', fc)
})
afterEach(() => vi.unstubAllGlobals())

describe('webShareInbox', () => {
  it('reads X-File-Name (spaces / accents round-trip) and Content-Type, in key order', async () => {
    const now = Date.now()
    const name = 'Factura café nº 12.pdf'
    await put(`/__share-inbox/${now}-001-${encodeURIComponent(name)}`, 'pdf', {
      'Content-Type': 'application/pdf',
      'X-File-Name': encodeURIComponent(name),
    })
    await put(`/__share-inbox/${now}-000-a.jpg`, 'img', { 'Content-Type': 'image/jpeg', 'X-File-Name': 'a.jpg' })

    const items = await listWebShares(now)
    expect(items.map((i) => [i.name, i.mimeType])).toEqual([
      ['a.jpg', 'image/jpeg'],
      [name, 'application/pdf'],
    ])

    const file = await loadWebShare(items[1])
    expect(file?.name).toBe(name)
    expect(file?.type).toBe('application/pdf')
    expect(await file?.text()).toBe('pdf')
  })

  it('falls back to the key path for the name when the header is missing', async () => {
    const now = Date.now()
    await put(`/__share-inbox/${now}-000-${encodeURIComponent('menú del día.jpg')}`, 'img', { 'Content-Type': 'image/jpeg' })
    const [item] = await listWebShares(now)
    expect(item.name).toBe('menú del día.jpg')
  })

  it('short-circuits on caches.has and never creates the cache', async () => {
    expect(await listWebShares()).toEqual([])
    await clearWebShares([`${ORIGIN}/__share-inbox/1-000-a.jpg`])
    expect(fc.has).toHaveBeenCalled()
    expect(fc.open).not.toHaveBeenCalled()
    expect(fc.stores.size).toBe(0)
  })

  it('is empty without Cache Storage at all', async () => {
    vi.unstubAllGlobals()
    vi.stubGlobal('caches', undefined)
    expect(await listWebShares()).toEqual([])
  })

  it('clears by the listed path (req.url)', async () => {
    const now = Date.now()
    await put(`/__share-inbox/${now}-000-a.jpg`, 'a', { 'Content-Type': 'image/jpeg', 'X-File-Name': 'a.jpg' })
    await put(`/__share-inbox/${now}-001-b.jpg`, 'b', { 'Content-Type': 'image/jpeg', 'X-File-Name': 'b.jpg' })
    const [a] = await listWebShares(now)
    expect(a.path).toBe(`${ORIGIN}/__share-inbox/${now}-000-a.jpg`)
    await clearWebShares([a.path])
    expect((await listWebShares(now)).map((i) => i.name)).toEqual(['b.jpg'])
  })

  it('drops and deletes entries older than 7 days', async () => {
    const now = Date.now()
    const old = now - SHARE_TTL_MS - 1
    await put(`/__share-inbox/${old}-000-old.jpg`, 'o', { 'Content-Type': 'image/jpeg', 'X-File-Name': 'old.jpg' })
    await put(`/__share-inbox/${now - 1000}-000-new.jpg`, 'n', { 'Content-Type': 'image/jpeg', 'X-File-Name': 'new.jpg' })
    expect((await listWebShares(now)).map((i) => i.name)).toEqual(['new.jpg'])
    expect([...fc.stores.get('teremu-share-inbox')!.keys()]).toEqual([`${ORIGIN}/__share-inbox/${now - 1000}-000-new.jpg`])
  })
})
