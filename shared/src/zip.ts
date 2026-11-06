/**
 * A minimal ZIP reader for the batch import (docs/client-feedback-2026-11-plan.md
 * #14): an owner's "documents dump" often arrives as one .zip from the
 * gestoría or a Drive download. Also the container of an .xlsx bank
 * statement (bank/xlsx.ts, docs/bank-feeds.md) — hence in @teremu/shared.
 *
 * No dependency: the central directory is parsed here and deflated entries
 * go through the platform's own `DecompressionStream('deflate-raw')`
 * (Chrome/Edge 103+, Safari 16.4+, Firefox 113+, Node 18+). Only what a
 * document dump needs: stored (0) and deflate (8) entries, ZIP64 sizes and
 * offsets. Encrypted entries are listed as such and never read.
 *
 * Reads from a Blob by slices, so a large archive is never loaded whole —
 * only its central directory, then one entry at a time.
 *
 * Pure (no Vue, no DOM): unit-tested in Node (zip.test.ts).
 */

export class ZipError extends Error {}

export interface ZipEntry {
  /** Path inside the archive ("2025/marzo/factura-12.pdf"). */
  name: string;
  /** Uncompressed size in bytes. */
  size: number;
  /** Password-protected: listed, never read. */
  encrypted: boolean;
  /** The entry's bytes, decompressed. Rejects on an unsupported method. */
  read(): Promise<Blob>;
}

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;
/** EOCD (22 bytes) + the longest possible archive comment. */
const TAIL = 22 + 0xffff;

const bytesOf = async (blob: Blob, start: number, end: number): Promise<DataView> =>
  new DataView(await blob.slice(start, end).arrayBuffer());

const u64 = (v: DataView, at: number): number => Number(v.getBigUint64(at, true));

const utf8 = new TextDecoder('utf-8');

/** IBM code page 437, bytes 0x80–0xFF: the name encoding of a ZIP entry
 * without the UTF-8 flag (bit 11) — Windows' built-in "Send to → ZIP"
 * writes Spanish names this way ("Ã±" otherwise, for ñ). */
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

/** An entry name: UTF-8 when flagged (or plain ASCII), else CP437. */
export function decodeName(bytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag || bytes.every((b) => b < 0x80)) return utf8.decode(bytes);
  let out = '';
  for (const b of bytes) out += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  return out;
}

/** List an archive's file entries (directories left out), in archive order. */
export async function listZip(zip: Blob): Promise<ZipEntry[]> {
  const tailStart = Math.max(0, zip.size - TAIL);
  const tail = await bytesOf(zip, tailStart, zip.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i -= 1) {
    if (tail.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('not a zip archive');

  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);
  if (count === 0xffff || cdSize === MAX32 || cdOffset === MAX32) {
    // ZIP64: the locator sits right before the classic record.
    const locAt = tailStart + eocd - 20;
    const loc = await bytesOf(zip, locAt, locAt + 20);
    if (loc.getUint32(0, true) !== EOCD64_LOCATOR) throw new ZipError('zip64 locator missing');
    const recAt = u64(loc, 8);
    const rec = await bytesOf(zip, recAt, recAt + 56);
    if (rec.getUint32(0, true) !== EOCD64) throw new ZipError('zip64 record missing');
    count = u64(rec, 32);
    cdSize = u64(rec, 40);
    cdOffset = u64(rec, 48);
  }

  const cd = await bytesOf(zip, cdOffset, cdOffset + cdSize);
  const entries: ZipEntry[] = [];
  let at = 0;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > cd.byteLength || cd.getUint32(at, true) !== CENTRAL) throw new ZipError('corrupt central directory');
    const flags = cd.getUint16(at + 8, true);
    const method = cd.getUint16(at + 10, true);
    let compressed = cd.getUint32(at + 20, true);
    let size = cd.getUint32(at + 24, true);
    const nameLen = cd.getUint16(at + 28, true);
    const extraLen = cd.getUint16(at + 30, true);
    const commentLen = cd.getUint16(at + 32, true);
    let localOffset = cd.getUint32(at + 42, true);
    const name = decodeName(new Uint8Array(cd.buffer, cd.byteOffset + at + 46, nameLen), (flags & 0x0800) !== 0);
    // ZIP64 extra field (0x0001): the 64-bit values, in this order, for
    // exactly the fields that read 0xFFFFFFFF above.
    let x = at + 46 + nameLen;
    const extraEnd = x + extraLen;
    while (x + 4 <= extraEnd) {
      const id = cd.getUint16(x, true);
      const len = cd.getUint16(x + 2, true);
      if (id === 0x0001) {
        let p = x + 4;
        if (size === MAX32) {
          size = u64(cd, p);
          p += 8;
        }
        if (compressed === MAX32) {
          compressed = u64(cd, p);
          p += 8;
        }
        if (localOffset === MAX32) localOffset = u64(cd, p);
      }
      x += 4 + len;
    }
    at = extraEnd + commentLen;
    if (name.endsWith('/')) continue; // a directory

    const encrypted = (flags & 1) === 1;
    entries.push({
      name,
      size,
      encrypted,
      async read(): Promise<Blob> {
        if (encrypted) throw new ZipError('encrypted entry');
        const local = await bytesOf(zip, localOffset, localOffset + 30);
        if (local.getUint32(0, true) !== LOCAL) throw new ZipError('corrupt local header');
        const start = localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
        const raw = zip.slice(start, start + compressed);
        if (method === 0) return raw;
        if (method !== 8) throw new ZipError(`unsupported compression method ${method}`);
        const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Response(stream).blob();
      },
    });
  }
  return entries;
}
