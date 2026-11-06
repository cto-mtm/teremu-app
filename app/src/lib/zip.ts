// The ZIP reader moved to @teremu/shared (shared/src/zip.ts) so the bank
// statement parser's .xlsx reader can use it too (docs/bank-feeds.md).
export { decodeName, listZip, ZipError, type ZipEntry } from '@teremu/shared'
