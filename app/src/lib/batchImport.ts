/**
 * Batch import ("Import your documents", docs/client-feedback-2026-11-plan.md
 * #14) — the client side that is not the page: which dropped files are
 * documents, ZIPs opened into their files, folders walked, the file
 * fingerprint, the upload pool, the row status and approve-all's rule.
 *
 * The upload itself is NOT here: every document goes through the
 * scanner's own path (stores/invoices.ts `uploadDocument`, POST /invoices),
 * with the batch id and the fingerprint as headers.
 *
 * Pure except where a browser API is the point (crypto.subtle, the
 * DataTransfer walk); unit-tested in Node (batchImport.test.ts).
 */
import { listZip } from './zip'
import type { Invoice } from './types'

/** Client concurrency: three documents in flight at once. */
export const IMPORT_CONCURRENCY = 3

const IMAGE_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
}

const extOf = (name: string): string => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''

/** The media type a file name implies — what a ZIP entry lacks. '' = none. */
export function typeFor(name: string): string {
  const ext = extOf(name)
  if (ext === 'pdf') return 'application/pdf'
  if (ext === 'zip') return 'application/zip'
  return IMAGE_EXT[ext] ?? ''
}

/** Archive and OS clutter, never a document: __MACOSX/, .DS_Store, ._foo, Thumbs.db. */
const isClutter = (path: string): boolean =>
  path.split('/').some((seg) => seg === '__MACOSX' || seg.startsWith('.')) || /(^|\/)(thumbs\.db|desktop\.ini)$/i.test(path)

export const isZip = (f: { name: string; type: string }): boolean =>
  f.type === 'application/zip' || f.type === 'application/x-zip-compressed' || extOf(f.name) === 'zip'

/** A photo or a PDF the scanner can read. */
export function isDocument(f: { name: string; type: string }): boolean {
  if (isClutter(f.name)) return false
  const type = f.type || typeFor(f.name)
  return type === 'application/pdf' || type.startsWith('image/')
}

/** How a file is named in the list: its path inside a folder or ZIP, when it has one. */
export const displayName = (f: File): string => (f.webkitRelativePath || f.name).replace(/^\/+/, '')

export interface Skipped {
  name: string
  reason: 'unsupported' | 'zip_unreadable' | 'encrypted' | 'too_large'
}

/** Larger than any invoice photo or PDF has reason to be: skipped, never read. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024

/**
 * One document to import: a picked file, or an entry of a ZIP — read only
 * when its turn to be sent comes (`read`), so a large archive is never
 * held in memory whole.
 */
export interface ImportSource {
  /** Shown in the list: a folder or ZIP path when it has one. */
  name: string
  type: string
  size: number
  /** Same file picked twice in one session = same key. */
  key: string
  read(): Promise<Blob>
}

const fromFile = (f: File, name: string): ImportSource => ({
  name,
  type: f.type || typeFor(name),
  size: f.size,
  key: `${name}:${f.size}:${f.lastModified}`,
  read: async () => f,
})

/**
 * Picked or dropped files → the documents to import: ZIPs opened (a ZIP
 * inside a ZIP too, one level), clutter dropped, anything that is neither
 * a photo nor a PDF — or is over MAX_FILE_BYTES — reported as skipped.
 */
export async function expandFiles(input: File[]): Promise<{ sources: ImportSource[]; skipped: Skipped[] }> {
  const sources: ImportSource[] = []
  const skipped: Skipped[] = []
  const openZip = async (zip: Blob, zipName: string, zipKey: string, depth: number): Promise<void> => {
    try {
      for (const entry of await listZip(zip)) {
        const path = `${zipName}/${entry.name}`
        if (isClutter(entry.name)) continue
        if (entry.encrypted) {
          skipped.push({ name: path, reason: 'encrypted' })
          continue
        }
        const type = typeFor(entry.name)
        if (type === 'application/zip' && depth < 1) {
          await openZip(await entry.read(), path, `${zipKey}/${entry.name}`, depth + 1)
          continue
        }
        if (!type || !isDocument({ name: entry.name, type })) {
          skipped.push({ name: path, reason: 'unsupported' })
          continue
        }
        if (entry.size > MAX_FILE_BYTES) {
          skipped.push({ name: path, reason: 'too_large' })
          continue
        }
        sources.push({ name: path, type, size: entry.size, key: `${zipKey}/${entry.name}`, read: () => entry.read() })
      }
    } catch {
      skipped.push({ name: zipName, reason: 'zip_unreadable' })
    }
  }
  for (const f of input) {
    const name = displayName(f)
    if (isClutter(name)) continue
    if (isZip(f)) {
      await openZip(f, name, `${name}:${f.size}:${f.lastModified}`, 0)
      continue
    }
    if (!isDocument({ name, type: f.type })) skipped.push({ name, reason: 'unsupported' })
    else if (f.size > MAX_FILE_BYTES) skipped.push({ name, reason: 'too_large' })
    else sources.push(fromFile(f, name))
  }
  return { sources, skipped }
}

/** Minimal shapes of the drag-and-drop entry API (FileSystemEntry), as used. */
interface DropEntry {
  isFile: boolean
  isDirectory: boolean
  fullPath: string
  file?: (ok: (f: File) => void, fail: (e: unknown) => void) => void
  createReader?: () => { readEntries: (ok: (e: DropEntry[]) => void, fail: (e: unknown) => void) => void }
}

async function walk(entry: DropEntry, out: File[]): Promise<void> {
  if (entry.isFile && entry.file) {
    const f = await new Promise<File>((ok, fail) => entry.file!(ok, fail))
    const path = entry.fullPath.replace(/^\/+/, '')
    // Keep the folder path as the name, like a folder pick's webkitRelativePath.
    out.push(path && path !== f.name ? new File([f], path, { type: f.type, lastModified: f.lastModified }) : f)
    return
  }
  if (entry.isDirectory && entry.createReader) {
    const reader = entry.createReader()
    // readEntries answers in chunks (100 in Chrome) until it returns none.
    for (;;) {
      const chunk = await new Promise<DropEntry[]>((ok, fail) => reader.readEntries(ok, fail))
      if (!chunk.length) break
      for (const child of chunk) await walk(child, out)
    }
  }
}

/** Files from a drop — folders walked recursively where the browser allows it. */
export async function droppedFiles(dt: DataTransfer): Promise<File[]> {
  const items = Array.from(dt.items ?? [])
  const entries = items
    .map((i) => (i.kind === 'file' ? ((i as DataTransferItem & { webkitGetAsEntry?: () => DropEntry | null }).webkitGetAsEntry?.() ?? null) : null))
  if (!entries.length || entries.some((e) => !e)) return Array.from(dt.files)
  const out: File[] = []
  for (const e of entries) await walk(e!, out)
  return out
}

/**
 * The original file's fingerprint (firebase/functions/src/dedupe.ts):
 * SHA-256, lower-case hex, of the bytes as picked — before compression
 * or PDF rendering. Null where the browser offers no Web Crypto (an
 * insecure origin): the server then dedupes on the uploaded pages alone.
 */
export async function fileHash(blob: Blob): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  try {
    const digest = new Uint8Array(await subtle.digest('SHA-256', await blob.arrayBuffer()))
    return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

/** Run `task` over `items`, at most `limit` at a time, in order of start.
 * A task that throws never stops the others (it reports its own failure). */
export async function pool<T>(items: T[], limit: number, task: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next
      next += 1
      try {
        await task(items[i], i)
      } catch (err) {
        console.warn('[import] task failed', err)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

/** A row of the import list. `queued` = waiting its turn on this device. */
export type RowStatus = 'queued' | 'uploading' | 'reading' | 'done' | 'duplicate' | 'failed' | 'deferred'

/** A batch document's server status → its row status. */
export function rowStatus(status: Invoice['status']): RowStatus {
  switch (status) {
    case 'processing':
      return 'reading'
    case 'deferred':
      return 'deferred'
    case 'failed':
      return 'failed'
    default:
      return 'done' // needs_review, approved, discarded: read
  }
}

/** Every row has come to rest — nothing left to send or read. */
export const settled = (statuses: RowStatus[]): boolean =>
  statuses.every((s) => s !== 'queued' && s !== 'uploading' && s !== 'reading')

/**
 * Approve-all's rule (Triage, batch filter): a batch document approves
 * untouched only when there is nothing for a person to look at — read,
 * no warning, lines with a name, a vendor and a date, and in the
 * restaurant's own currency (a foreign one needs its rate confirmed).
 */
export function approvableAsIs(inv: Invoice, base: string): boolean {
  return (
    inv.status === 'needs_review' &&
    // A payslip (#16) is reviewed one by one: its figures, never as read.
    inv.docType !== 'payslip' &&
    (inv.warnings ?? []).length === 0 &&
    inv.lineItems.length > 0 &&
    inv.lineItems.every((l) => l.name.trim() && !l.flagged) &&
    Boolean(inv.vendorName?.trim()) &&
    Boolean(inv.invoiceDate) &&
    (!inv.currency || inv.currency === base)
  )
}
