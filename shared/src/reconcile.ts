// Delivery-note reconciliation (albarán ↔ factura) and spend by delivery
// date — moved from app/src/lib/domain.ts so the API's assistant
// (getFoodBeverageCost) reads purchases exactly as Pulse does: food cost
// over `seriesDocs`, the category breakdowns (beverage %) over
// `breakdownDocs` (docs/client-feedback-2026-11-plan.md §5). Pure: no
// I/O. Generic over the caller's own document shape (`ReconDoc`), which
// is returned as given; the app re-exports these from domain.ts.

import { foodSpend, isFoodInvoice, type SpendDoc, type SpendLine } from './spend.js'
import { convertQty, foldName, normalizeName, vendorKey } from './utils.js'
import type { Unit } from './vocab.js'

const DAY_MS = 86_400_000

export interface ReconLine extends SpendLine {
  name: string
  qty: number
  unit: Unit
  unitPrice: number
}
export interface ReconDoc extends SpendDoc {
  id: string
  vendorName: string | null
  reconHandled?: boolean
  reconInvoiceId?: string | null
  lineItems: readonly ReconLine[]
}
/** What valuing an unpriced note line needs from the pantry. */
export interface PricedIngredient {
  unit: Unit
  lastUnitPrice?: number | null
}
type LineOf<D extends ReconDoc> = D['lineItems'][number]

// ── Delivery-note reconciliation (albarán ↔ factura) ────────────────

export interface PriceDiff {
  name: string
  notePrice: number
  invoicePrice: number
}

export interface ReconciliationRow<D extends ReconDoc = ReconDoc> {
  note: D
  match: D | null
  status: 'matched' | 'price_mismatch' | 'unmatched'
  diffs: PriceDiff[]
  /** Unmatched only: the same-vendor factura that came closest, so Triage
   * can offer it as a one-tap link. `gapPct` is how far the note's value
   * sits from it (+ = the note is bigger), `overlap` the share of the
   * note's lines that also appear on it. */
  nearMiss?: { invoice: D; gapPct: number; overlap: number }
}

// A factura may consolidate deliveries from this far back…
const RECON_LOOKBACK_DAYS = 120
// …but never a delivery made after it (a few days of slack for the date
// a vendor prints vs the date the goods actually landed).
const RECON_LOOKAHEAD_DAYS = 3
// How far a value may sit from the factura that bills it, per unit of
// evidence: a printed line is exact (2%, the same band priceDiffs uses),
// a line valued at the pantry's last price is an estimate (15%), and a
// few units of slack absorb rounding and a deposit line.
const FIRM_BAND = 0.02
const SOFT_BAND = 0.15
const BAND_FLOOR = 5
// With most of a note's lines on the factura, the goods are evidently
// billed there: the value only has to stay plausible.
const OVERLAP_STRONG = 0.5
const OVERLAP_BAND = 0.25
// A summary factura line repeats the albarán's printed amount: only
// rounding may separate them.
const LISTED_BAND = 0.02

/** The vendor key notes and facturas pair on: vendorKey with accents
 * folded ("JORDÀ" and "JORDA" are one vendor, not "jord") and a trailing
 * founding year dropped ("Jaume Jordà 2018 SLU" is "Jaume Jordà"). Used
 * by reconciliation only (delivery notes here, bank movements in
 * bankMatch.ts) — stored contact keys and /vendors URLs stay on vendorKey. */
export function reconVendorKey(name: string): string {
  const tokens = vendorKey(foldName(name)).split(' ')
  if (tokens.length > 2 && /^(19|20)\d\d$/.test(tokens[tokens.length - 1])) tokens.pop()
  return tokens.join(' ')
}

/** Shared line items priced differently on note vs invoice (>2%). */
function priceDiffs(note: ReconDoc, invoice: ReconDoc): PriceDiff[] {
  const invPrices = new Map(
    invoice.lineItems.filter((l) => l.unitPrice > 0).map((l) => [normalizeName(l.name), l.unitPrice]),
  )
  const diffs: PriceDiff[] = []
  for (const line of note.lineItems) {
    if (line.unitPrice <= 0) continue
    const invPrice = invPrices.get(normalizeName(line.name))
    if (invPrice == null) continue
    if (Math.abs(invPrice - line.unitPrice) > Math.max(0.02, line.unitPrice * 0.02)) {
      diffs.push({ name: line.name, notePrice: line.unitPrice, invoicePrice: invPrice })
    }
  }
  return diffs
}

/** Share of the note's named lines that also appear on the invoice. */
export function lineOverlap(note: ReconDoc, invoice: ReconDoc): number {
  const names = new Set(invoice.lineItems.map((l) => normalizeName(l.name)).filter(Boolean))
  const mine = note.lineItems.map((l) => normalizeName(l.name)).filter(Boolean)
  if (!mine.length || !names.size) return 0
  return mine.filter((n) => names.has(n)).length / mine.length
}

const noonMs = (date: string | null): number | null =>
  date ? new Date(date + 'T12:00:00').getTime() : null

/** A delivery note with its lines valued: printed prices as they are,
 * unpriced lines at the pantry's last price (unit-converted), the rest
 * left at 0 and counted. `firm` is the printed money, `soft` the
 * estimated money — the matcher trusts them differently. */
export interface ValuedNote<L extends ReconLine = ReconLine> {
  lineItems: L[]
  total: number
  firm: number
  soft: number
  unvalued: number
}

export function valueNote<D extends ReconDoc>(note: D, ingredientsById: ReadonlyMap<string, PricedIngredient>): ValuedNote<LineOf<D>> {
  let firm = 0
  let soft = 0
  let unvalued = 0
  const lineItems = note.lineItems.map((line): LineOf<D> => {
    if (line.total > 0) {
      firm += line.total
      return line
    }
    const ing = line.ingredientId ? ingredientsById.get(line.ingredientId) : undefined
    if (ing?.lastUnitPrice != null) {
      const qty = line.unit === ing.unit ? line.qty : convertQty(line.qty, line.unit, ing.unit)
      if (qty != null) {
        const total = +(qty * ing.lastUnitPrice).toFixed(2)
        soft += total
        return { ...line, total }
      }
    }
    unvalued += 1
    return line
  })
  const total = +(firm + soft).toFixed(2)
  // A note with no priced lines at all still has a printed total.
  return total > 0 || !note.total
    ? { lineItems, total, firm, soft, unvalued }
    : { lineItems, total: note.total, firm: 0, soft: note.total, unvalued }
}

/**
 * Pair each delivery note with the invoice that COVERS it. A factura
 * claims, oldest first, the same-vendor notes dated up to 120 days
 * before it (never after it: October's factura cannot cover November's
 * deliveries, however close the dates) whose value adds up to its own
 * food value within a band sized by how sure that value is — printed
 * lines are near-exact, lines valued at the pantry's last price are
 * estimates. Failing that, the notes whose lines mostly appear on the
 * factura are evidently billed there and are claimed on a loose band;
 * then the notes a summary factura lists line by line (a line of exactly
 * the albarán's printed amount); then a single note within band. Vendors
 * pair on reconVendorKey, so accents and a founding year in the name
 * do not split one supplier in two. A note nobody can value attaches to
 * the nearest factura the valued notes left unexplained. Facturas are
 * walked in date order and a claimed note is never offered to a later
 * one, so one factura cannot absorb a whole month of deliveries it did
 * not bill. Anything left is unmatched, with the closest factura kept
 * as a near miss for Triage, and stays visible until its factura (or a
 * manual resolution) arrives. The one exception to the evidence rule:
 * a vendor's only note in reach of its only unexplained factura pairs
 * with it anyway (a lone albarán and a lone factura from the same
 * vendor are the same purchase until someone says otherwise).
 *
 * A manual link (note.reconInvoiceId) overrides the matcher; notes
 * marked handled are excluded entirely, and so are notes diverted to an
 * expense — the expense ledger already carries that money, and only
 * food facturas are candidates. Price differences on shared line items
 * (>2%) surface as diffs — that's the billing-error catch.
 */
export function reconcileDeliveryNotes<D extends ReconDoc>(
  invoices: readonly D[],
  ingredientsById: ReadonlyMap<string, PricedIngredient> = new Map(),
): ReconciliationRow<D>[] {
  const notes = invoices.filter(
    (i) =>
      i.docType === 'delivery_note' &&
      !i.reconHandled &&
      !i.expenseTag &&
      (i.status === 'approved' || i.status === 'needs_review'),
  )
  // Only facturas pair with an albarán: a credit memo is money back, not a bill (A8).
  const bills = invoices.filter((i) => isFoodInvoice(i) && i.docType !== 'credit_memo' && i.vendorName)

  const valued = new Map(notes.map((n) => [n.id, valueNote(n, ingredientsById)]))
  const value = (n: D) => valued.get(n.id)!.total
  const band = (set: D[], target: number): number =>
    Math.max(
      BAND_FLOOR,
      target * FIRM_BAND +
        set.reduce((s, n) => s + valued.get(n.id)!.firm * FIRM_BAND + valued.get(n.id)!.soft * SOFT_BAND, 0),
    )

  const matchOf = new Map<string, D>()
  const pool = new Map<string, D[]>() // vendor key → unclaimed notes
  for (const note of notes) {
    // Manual link wins over the heuristic.
    const linked = note.reconInvoiceId ? invoices.find((i) => i.id === note.reconInvoiceId) : undefined
    if (linked) {
      matchOf.set(note.id, linked)
      continue
    }
    if (!note.vendorName) continue
    const key = reconVendorKey(note.vendorName)
    pool.set(key, [...(pool.get(key) ?? []), note])
  }

  const byDate = (a: D, b: D) => (a.invoiceDate ?? '').localeCompare(b.invoiceDate ?? '')
  const dateGap = (a: D, billTime: number | null): number => {
    const t = noonMs(a.invoiceDate)
    return billTime == null || t == null ? 0 : Math.abs(t - billTime)
  }
  const coverable = (note: D, bill: D): boolean => {
    const billTime = noonMs(bill.invoiceDate)
    const noteTime = noonMs(note.invoiceDate)
    if (billTime == null || noteTime == null) return true
    const ahead = noteTime - billTime
    return ahead <= RECON_LOOKAHEAD_DAYS * DAY_MS && -ahead <= RECON_LOOKBACK_DAYS * DAY_MS
  }
  const sum = (set: D[]) => set.reduce((s, n) => s + value(n), 0)

  const sortedBills = [...bills].sort(byDate)
  for (const bill of sortedBills) {
    const key = reconVendorKey(bill.vendorName!)
    const unclaimed = pool.get(key)
    if (!unclaimed?.length) continue
    const billTime = noonMs(bill.invoiceDate)
    const inWindow = unclaimed.filter((n) => coverable(n, bill))
    if (!inWindow.length) continue

    const target = Math.abs(foodSpend(bill))
    const priced = inWindow.filter((n) => value(n) > 0).sort(byDate)
    let claimed: D[] = []

    // 1. Consolidated billing: the oldest notes that add up to the factura.
    for (const note of priced) {
      if (sum(claimed) + value(note) <= target + band([...claimed, note], target)) claimed.push(note)
    }
    if (Math.abs(sum(claimed) - target) > band(claimed, target)) {
      // 2. The goods themselves: notes whose lines mostly appear on the
      //    factura are billed there, however far the estimates drifted —
      //    as long as together they do not exceed what it bills.
      const evident = priced.filter((n) => lineOverlap(n, bill) >= OVERLAP_STRONG)
      const loose = Math.max(band(evident, target), target * OVERLAP_BAND)
      if (evident.length && sum(evident) <= target + loose) claimed = evident
      else {
        // 3. A summary factura lists each albarán it bills as one line of
        //    that albarán's amount: a note whose printed value is one of
        //    those lines is billed there, one note per line, even when
        //    the factura's other albaranes never reached Teremu.
        const lines = bill.lineItems.map((l) => l.total).filter((t) => t > 0)
        const listed = priced.filter((n) => {
          const { firm, soft } = valued.get(n.id)!
          const at = soft > 0 ? -1 : lines.findIndex((t) => Math.abs(t - firm) <= LISTED_BAND)
          if (at >= 0) lines.splice(at, 1)
          return at >= 0
        })
        // 4. A single note the factura bills on its own.
        const single = priced
          .filter((n) => Math.abs(value(n) - target) <= band([n], target))
          .sort((a, b) => Math.abs(value(a) - target) - Math.abs(value(b) - target))[0]
        claimed = listed.length ? listed : single ? [single] : []
      }
    }
    // 5. Notes nobody could value: nothing to compare, so they attach to
    //    a factura the valued notes do not already explain — nearest date
    //    first, one per factura once something else explains part of it.
    const covered = sum(claimed)
    if (target - covered > band(claimed, target) || target === 0) {
      const unvalued = inWindow
        .filter((n) => value(n) <= 0)
        .sort((a, b) => dateGap(a, billTime) - dateGap(b, billTime))
      claimed.push(...(claimed.length ? unvalued.slice(0, 1) : unvalued))
    }
    for (const note of claimed) matchOf.set(note.id, bill)
    pool.set(key, unclaimed.filter((n) => !matchOf.has(n.id)))
  }

  // 6. A vendor's lone leftover note and lone unexplained factura:
  //    nothing else accounts for either, so they belong together even
  //    when OCR read the money or the names apart — what a person
  //    would assume. Still never a delivery made after the factura, and
  //    only facturas the note can reach count as its alternatives.
  const explained = new Set([...matchOf.values()].map((b) => b.id))
  for (const [key, remaining] of pool) {
    if (remaining.length !== 1) continue
    const [note] = remaining
    const lone = sortedBills.filter((b) => reconVendorKey(b.vendorName!) === key && !explained.has(b.id) && coverable(note, b))
    if (lone.length === 1) matchOf.set(note.id, lone[0])
  }

  return notes.map((note) => {
    const match = matchOf.get(note.id) ?? null
    if (match) {
      const diffs = priceDiffs(note, match)
      return { note, match, status: diffs.length ? ('price_mismatch' as const) : ('matched' as const), diffs }
    }
    const row: ReconciliationRow<D> = { note, match: null, status: 'unmatched', diffs: [] }
    // The closest same-vendor factura in reach: most shared lines, then
    // the smallest value gap — the one a person would link by hand.
    const noteKey = note.vendorName ? reconVendorKey(note.vendorName) : ''
    const near = sortedBills
      .filter((b) => noteKey && reconVendorKey(b.vendorName!) === noteKey && coverable(note, b))
      .map((invoice) => {
        const target = Math.abs(foodSpend(invoice))
        const gapPct = target > 0 ? ((value(note) - target) / target) * 100 : 0
        return { invoice, gapPct, overlap: lineOverlap(note, invoice) }
      })
      .sort((a, b) => b.overlap - a.overlap || Math.abs(a.gapPct) - Math.abs(b.gapPct))[0]
    if (near) row.nearMiss = near
    return row
  })
}

/** Invoices a note could plausibly link to by hand (same vendor first,
 * the matcher's near miss before all). */
export function reconciliationCandidates<D extends ReconDoc>(invoices: readonly D[], note: D, nearMissId?: string): D[] {
  const noteKey = note.vendorName ? reconVendorKey(note.vendorName) : ''
  return invoices
    .filter((i) => isFoodInvoice(i) && i.docType !== 'credit_memo' && i.id !== note.id)
    .sort((a, b) => {
      if (a.id === nearMissId) return -1
      if (b.id === nearMissId) return 1
      const aSame = a.vendorName && reconVendorKey(a.vendorName) === noteKey ? 0 : 1
      const bSame = b.vendorName && reconVendorKey(b.vendorName) === noteKey ? 0 : 1
      if (aSame !== bSame) return aSame - bSame
      return (b.invoiceDate ?? '').localeCompare(a.invoiceDate ?? '')
    })
    .slice(0, 20)
}

// ── Spend by delivery date (factura + albarán consolidation) ────────

export interface RealtimeSpend<D extends ReconDoc = ReconDoc> {
  /** WHEN: food spend by delivery date, for the time series only —
   * invoices with their covered notes swapped in (the factura keeps a
   * line-less remainder), plus the pending notes, all shaped as
   * invoices. A covered factura has lost its lines here, which is why
   * the breakdowns have their own set. */
  seriesDocs: D[]
  /** WHAT: the documents with their full lines, for Categories and Top
   * ingredients — every invoice as approved, plus the pending notes
   * (goods received that no factura itemizes yet). A covered note is
   * not here: its goods are the factura's lines — unless the factura
   * was approved without lines, in which case its notes stand in for
   * it. Dated as the documents are (a factura on its own date), so the
   * breakdowns' range is by billing date for billed goods and
   * by delivery date for pending ones. */
  breakdownDocs: D[]
  /** Value received but not yet billed — what the charts count that
   * the books do not yet. NET (foodSpend), the unit the series sums. */
  pendingTotal: number
  pendingCount: number
  /** Delivery date of the oldest note still awaiting its factura. */
  oldestPending: string | null
  /** Pending lines nobody could price (no line price, no pantry price). */
  unvaluedLines: number
}

/**
 * Food spend as the dashboard needs it: WHEN money was spent (by the
 * day the goods landed) and WHAT it bought (the lines as approved).
 * Facturas alone are the accounting truth, but a vendor on consolidated
 * billing delivers for weeks on albaranes before the factura lands, and
 * the factura then dates a month of deliveries to one day — so a weekly
 * chart on factura dates shows nothing for three weeks and a spike in
 * the fourth. The time series therefore (1) add every approved delivery
 * note no factura covers yet (reconciliation says unmatched, not marked
 * handled) and (2) keep a covered note at its own date, taking its value
 * off the factura that covers it — the factura keeps only what its
 * notes do not explain (a delivery it billed without a note, a fee).
 * Nothing is counted twice; the total is billed spend plus the pending
 * notes. The breakdowns keep every factura's lines whole and add only
 * the pending notes, so re-dating never loses an ingredient or a
 * category; a factura approved without lines itemizes nothing, so its
 * notes stand in for it there, exactly as in the series. Vendor pages
 * stay on facturas: "what did they bill me" is a monthly question, not
 * a weekly one.
 *
 * Notes are returned as invoice-shaped docs (docType flipped, lines
 * valued by `valueNote`: printed price, else the matched ingredient's
 * current price, else received-but-unvalued) so every existing
 * aggregate — bucketSeries, vendorSpendSeries, spendTree — consumes
 * them unchanged.
 */
export function realtimeSpend<D extends ReconDoc>(
  invoices: readonly D[],
  ingredientsById: ReadonlyMap<string, PricedIngredient>,
): RealtimeSpend<D> {
  const rows = reconcileDeliveryNotes(invoices, ingredientsById).filter((r) => r.note.status === 'approved')
  // The reconciled notes carry their own goods in `noteDocs` below
  // (at delivery date, valued). Skip them in the invoice loop so a
  // covered or pending note is never counted twice.
  const noteIds = new Set(rows.map((r) => r.note.id))

  let pendingTotal = 0
  let pendingCount = 0
  let oldestPending: string | null = null
  let unvaluedLines = 0
  const covered = new Map<string, number>() // factura id → value its notes explain
  const noteDocs: { doc: D; matchId: string | null }[] = []
  for (const { note, match } of rows) {
    const { lineItems, total, unvalued } = valueNote(note, ingredientsById)
    const doc = { ...note, docType: 'invoice', lineItems, total } as D
    noteDocs.push({ doc, matchId: match?.id ?? null })
    // What the series will count for this note: its NET food spend (#7 —
    // the note's own printed block brings gross-printed or discounted
    // lines to net), the same unit as `billed` below. Using the raw line
    // sum here left a gross-printed albarán's VAT out of the factura's
    // remainder and in pendingTotal, so the series stopped adding up to
    // billed + pending.
    const spend = Math.abs(foodSpend(doc))
    if (match) {
      covered.set(match.id, (covered.get(match.id) ?? 0) + spend)
    } else {
      pendingTotal += spend
      pendingCount += 1
      unvaluedLines += unvalued
      if (note.invoiceDate && (!oldestPending || note.invoiceDate < oldestPending)) oldestPending = note.invoiceDate
    }
  }

  const seriesDocs: D[] = []
  const breakdownDocs: D[] = []
  // Notes that together say MORE than their factura (estimates drift
  // up, the overlap rule tolerates it) are scaled down to it: the
  // factura is the accounting truth, so the series total stays billed.
  const scale = new Map<string, number>()
  // Covered facturas with nothing to itemize: their notes carry the
  // goods in the breakdowns too.
  const lineless = new Set<string>()
  for (const inv of invoices) {
    if (noteIds.has(inv.id)) continue
    const byNotes = covered.get(inv.id)
    if (byNotes == null) {
      seriesDocs.push(inv)
      breakdownDocs.push(inv)
      continue
    }
    if (inv.lineItems.length) breakdownDocs.push(inv)
    else lineless.add(inv.id)
    const billed = Math.abs(foodSpend(inv))
    if (byNotes > billed) {
      scale.set(inv.id, billed / byNotes)
      continue
    }
    // The factura keeps only what its notes do not explain. Its lines go
    // with the notes (which carry the same goods, now at delivery date).
    const remainder = +(billed - byNotes).toFixed(2)
    if (remainder > 0) {
      // remainder is already net (foodSpend): no block to re-apply.
      const rest = { ...inv, lineItems: [], total: remainder, subtotal: null, discount: null } as D
      seriesDocs.push(rest)
      if (lineless.has(inv.id)) breakdownDocs.push(rest)
    }
  }
  for (const { doc, matchId } of noteDocs) {
    const k = matchId ? scale.get(matchId) : undefined
    const dated =
      k == null
        ? doc
        : ({
            ...doc,
            lineItems: doc.lineItems.map((l) => ({ ...l, total: +(l.total * k).toFixed(2) })),
            total: +(doc.total! * k).toFixed(2),
            // The block scales with it, so its net share (netFactor) holds.
            ...(doc.subtotal != null ? { subtotal: +(doc.subtotal * k).toFixed(2) } : {}),
            ...(doc.discount != null ? { discount: +(doc.discount * k).toFixed(2) } : {}),
          } as D)
    seriesDocs.push(dated)
    if (!matchId || lineless.has(matchId)) breakdownDocs.push(dated)
  }
  return {
    seriesDocs,
    breakdownDocs,
    pendingTotal: +pendingTotal.toFixed(2),
    pendingCount,
    oldestPending,
    unvaluedLines,
  }
}
