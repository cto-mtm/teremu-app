import { describe, expect, it } from 'vitest'
import { decodeName, listZip, ZipError } from './zip.js'

// The batch import's ZIP reader (#14). Archives are built here byte by
// byte — stored and deflated entries, a directory, an encrypted entry and
// a ZIP64 one — with the platform's own CompressionStream. The reader
// ignores CRCs, so they are written as 0.

interface Spec {
  name: string
  data?: Uint8Array
  method?: 0 | 8
  encrypted?: boolean
  zip64?: boolean
  /** Sets the UTF-8 name flag (bit 11); unset = CP437 for non-ASCII bytes. */
  utf8?: boolean
}

const enc = new TextEncoder()

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

async function makeZip(specs: Spec[], comment = ''): Promise<Blob> {
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const s of specs) {
    const name = enc.encode(s.name)
    const data = s.data ?? new Uint8Array()
    const body = s.method === 8 ? await deflate(data) : data
    const local = new DataView(new ArrayBuffer(30))
    local.setUint32(0, 0x04034b50, true)
    local.setUint16(6, (s.encrypted ? 1 : 0) | (s.utf8 ? 0x0800 : 0), true)
    local.setUint16(8, s.method ?? 0, true)
    local.setUint32(18, body.length, true)
    local.setUint32(22, data.length, true)
    local.setUint16(26, name.length, true)
    parts.push(new Uint8Array(local.buffer), name, body)

    // ZIP64: sizes and offset move into the 0x0001 extra field.
    const extra = new DataView(new ArrayBuffer(s.zip64 ? 28 : 0))
    if (s.zip64) {
      extra.setUint16(0, 0x0001, true)
      extra.setUint16(2, 24, true)
      extra.setBigUint64(4, BigInt(data.length), true)
      extra.setBigUint64(12, BigInt(body.length), true)
      extra.setBigUint64(20, BigInt(offset), true)
    }
    const cd = new DataView(new ArrayBuffer(46))
    cd.setUint32(0, 0x02014b50, true)
    cd.setUint16(8, (s.encrypted ? 1 : 0) | (s.utf8 ? 0x0800 : 0), true)
    cd.setUint16(10, s.method ?? 0, true)
    cd.setUint32(20, s.zip64 ? 0xffffffff : body.length, true)
    cd.setUint32(24, s.zip64 ? 0xffffffff : data.length, true)
    cd.setUint16(28, name.length, true)
    cd.setUint16(30, extra.byteLength, true)
    cd.setUint32(42, s.zip64 ? 0xffffffff : offset, true)
    central.push(new Uint8Array(cd.buffer), name, new Uint8Array(extra.buffer))
    offset += 30 + name.length + body.length
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0)
  const commentBytes = enc.encode(comment)
  const eocd = new DataView(new ArrayBuffer(22))
  eocd.setUint32(0, 0x06054b50, true)
  eocd.setUint16(8, specs.length, true)
  eocd.setUint16(10, specs.length, true)
  eocd.setUint32(12, cdSize, true)
  eocd.setUint32(16, offset, true)
  eocd.setUint16(20, commentBytes.length, true)
  return new Blob([...parts, ...central, new Uint8Array(eocd.buffer), commentBytes] as BlobPart[])
}

const text = async (b: Blob) => new TextDecoder().decode(await b.arrayBuffer())

describe('listZip', () => {
  it('lists files (not directories) and reads stored and deflated entries', async () => {
    const big = 'Factura FV-2026-0812 · '.repeat(400)
    const zip = await makeZip(
      [
        { name: '2025/' },
        { name: '2025/marzo/factura-12.pdf', data: enc.encode('%PDF stored'), method: 0 },
        { name: '2025/marzo/ticket.jpg', data: enc.encode(big), method: 8 },
        { name: 'año/nóminas.txt', data: enc.encode('ñ'), method: 8, utf8: true },
      ],
      'archive comment',
    )
    const entries = await listZip(zip)
    expect(entries.map((e) => e.name)).toEqual(['2025/marzo/factura-12.pdf', '2025/marzo/ticket.jpg', 'año/nóminas.txt'])
    expect(entries[1].size).toBe(enc.encode(big).length)
    expect(await text(await entries[0].read())).toBe('%PDF stored')
    expect(await text(await entries[1].read())).toBe(big)
    expect(await text(await entries[2].read())).toBe('ñ')
  })

  it('lists an encrypted entry but never reads it', async () => {
    const [entry] = await listZip(await makeZip([{ name: 'secret.pdf', data: enc.encode('x'), encrypted: true }]))
    expect(entry.encrypted).toBe(true)
    await expect(entry.read()).rejects.toBeInstanceOf(ZipError)
  })

  it('reads ZIP64 sizes and offsets from the extra field', async () => {
    const zip = await makeZip([
      { name: 'a.jpg', data: enc.encode('first'), method: 8 },
      { name: 'b.jpg', data: enc.encode('second'), method: 8, zip64: true },
    ])
    const entries = await listZip(zip)
    expect(entries[1].size).toBe(6)
    expect(await text(await entries[1].read())).toBe('second')
  })

  it('decodes names without the UTF-8 flag as CP437 (Windows "Send to → ZIP")', () => {
    expect(decodeName(new Uint8Array([0x61, 0xa4, 0x6f, 0x2f, 0x6e, 0xa2, 0x6d]), false)).toBe('año/nóm')
    expect(decodeName(enc.encode('año'), true)).toBe('año')
    expect(decodeName(enc.encode('plain.pdf'), false)).toBe('plain.pdf')
  })

  it('rejects something that is not a zip', async () => {
    await expect(listZip(new Blob(['%PDF-1.4 not a zip']))).rejects.toBeInstanceOf(ZipError)
  })
})
