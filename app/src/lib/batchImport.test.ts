import { describe, expect, it } from 'vitest'
import { approvableAsIs, expandFiles, fileHash, isDocument, pool, rowStatus, settled, typeFor } from './batchImport'
import type { Invoice } from './types'

// Batch import (#14): what counts as a document, ZIPs opened into files,
// the fingerprint, the upload pool and approve-all's rule.

const enc = new TextEncoder()

/** A one-entry-per-file stored ZIP (method 0), enough for expandFiles. */
function storedZip(entries: { name: string; data: string }[]): Blob {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const e of entries) {
    const name = enc.encode(e.name)
    const data = enc.encode(e.data)
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint32(18, data.length, true)
    local.setUint32(22, data.length, true)
    local.setUint16(26, name.length, true)
    parts.push(new Uint8Array(local.buffer), name, data)
    const cd = new DataView(new ArrayBuffer(46))
    cd.setUint32(0, 0x02014b50, true)
    cd.setUint32(20, data.length, true)
    cd.setUint32(24, data.length, true)
    cd.setUint16(28, name.length, true)
    cd.setUint32(42, offset, true)
    central.push(new Uint8Array(cd.buffer), name)
    offset += 30 + name.length + data.length
  }
  const eocd = new DataView(new ArrayBuffer(22))
  eocd.setUint32(0, 0x06054b50, true)
  eocd.setUint16(8, entries.length, true)
  eocd.setUint16(10, entries.length, true)
  eocd.setUint32(12, central.reduce((n, p) => n + p.length, 0), true)
  eocd.setUint32(16, offset, true)
  return new Blob([...parts, ...central, new Uint8Array(eocd.buffer)] as BlobPart[])
}

describe('isDocument / typeFor', () => {
  it('takes photos and PDFs, by type or by extension, and drops clutter', () => {
    expect(isDocument({ name: 'a.jpg', type: 'image/jpeg' })).toBe(true)
    expect(isDocument({ name: 'IMG_1.HEIC', type: '' })).toBe(true)
    expect(isDocument({ name: 'factura.PDF', type: '' })).toBe(true)
    expect(isDocument({ name: 'notas.txt', type: 'text/plain' })).toBe(false)
    expect(isDocument({ name: '__MACOSX/._a.jpg', type: 'image/jpeg' })).toBe(false)
    expect(isDocument({ name: 'carpeta/.DS_Store', type: '' })).toBe(false)
    expect(typeFor('x.webp')).toBe('image/webp')
    expect(typeFor('x.docx')).toBe('')
  })
})

describe('expandFiles', () => {
  it('opens a ZIP into its documents and reports what it skips', async () => {
    const zip = new File(
      [storedZip([
        { name: '2025/factura-1.pdf', data: '%PDF-1' },
        { name: '2025/ticket.jpg', data: 'jpeg' },
        { name: '2025/notas.docx', data: 'doc' },
        { name: '__MACOSX/2025/._ticket.jpg', data: 'junk' },
      ])],
      'docs.zip',
      { type: 'application/zip' },
    )
    const photo = new File(['p'], 'suelta.jpg', { type: 'image/jpeg' })
    const { sources, skipped } = await expandFiles([zip, photo, new File(['x'], 'hoja.xlsx')])
    expect(sources.map((f) => [f.name, f.type])).toEqual([
      ['docs.zip/2025/factura-1.pdf', 'application/pdf'],
      ['docs.zip/2025/ticket.jpg', 'image/jpeg'],
      ['suelta.jpg', 'image/jpeg'],
    ])
    // ZIP entries are read only when asked (at send time).
    expect(await (await sources[0].read()).text()).toBe('%PDF-1')
    expect(await sources[2].read()).toBe(photo)
    expect(skipped).toEqual([
      { name: 'docs.zip/2025/notas.docx', reason: 'unsupported' },
      { name: 'hoja.xlsx', reason: 'unsupported' },
    ])
  })

  it('reports a broken ZIP instead of throwing', async () => {
    const { sources, skipped } = await expandFiles([new File(['nope'], 'roto.zip')])
    expect(sources).toEqual([])
    expect(skipped).toEqual([{ name: 'roto.zip', reason: 'zip_unreadable' }])
  })
})

describe('pool, when a task throws', () => {
  it('keeps going with the others', async () => {
    const done: number[] = []
    await pool([1, 2, 3], 2, async (n) => {
      if (n === 1) throw new Error('boom')
      done.push(n)
    })
    expect(done.sort()).toEqual([2, 3])
  })
})

describe('fileHash', () => {
  it('is the lower-case hex SHA-256 the server computes', async () => {
    // sha256("abc")
    expect(await fileHash(new Blob(['abc']))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})

describe('pool', () => {
  it('never runs more than the limit at once and runs everything', async () => {
    let running = 0
    let peak = 0
    const done: number[] = []
    await pool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, 5 * (n % 3)))
      running -= 1
      done.push(n)
    })
    expect(peak).toBe(3)
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
})

describe('row status', () => {
  it('maps a document to its row and knows when the list has settled', () => {
    expect(rowStatus('processing')).toBe('reading')
    expect(rowStatus('needs_review')).toBe('done')
    expect(rowStatus('deferred')).toBe('deferred')
    expect(rowStatus('failed')).toBe('failed')
    expect(settled(['done', 'duplicate', 'failed', 'deferred'])).toBe(true)
    expect(settled(['done', 'reading'])).toBe(false)
    expect(settled(['queued'])).toBe(false)
  })
})

describe('approvableAsIs', () => {
  const inv = (over: Partial<Invoice> = {}): Invoice =>
    ({
      id: 'i1',
      status: 'needs_review',
      docType: 'invoice',
      vendorName: 'Frescos',
      invoiceDate: '2026-10-01',
      imagePath: 'x',
      source: 'scan',
      extraction: 'vision',
      lineItems: [{ name: 'Tomate', qty: 1, unit: 'kg', unitPrice: 2, total: 2 }],
      total: 2,
      warnings: [],
      error: null,
      createdAt: 1,
      approvedAt: null,
      ...over,
    }) as Invoice

  it('approves only what has nothing to look at', () => {
    expect(approvableAsIs(inv(), 'EUR')).toBe(true)
    expect(approvableAsIs(inv({ warnings: ['possible_duplicate'] }), 'EUR')).toBe(false)
    expect(approvableAsIs(inv({ status: 'processing' }), 'EUR')).toBe(false)
    expect(approvableAsIs(inv({ vendorName: null }), 'EUR')).toBe(false)
    expect(approvableAsIs(inv({ invoiceDate: null }), 'EUR')).toBe(false)
    expect(approvableAsIs(inv({ lineItems: [] }), 'EUR')).toBe(false)
    expect(approvableAsIs(inv({ lineItems: [{ name: 'X', qty: 1, unit: 'kg', unitPrice: 2, total: 2, flagged: true }] }), 'EUR')).toBe(false)
    expect(approvableAsIs(inv({ currency: 'USD' }), 'EUR')).toBe(false)
    expect(approvableAsIs(inv({ currency: 'EUR' }), 'EUR')).toBe(true)
  })
})
