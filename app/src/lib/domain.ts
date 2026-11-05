// Pure domain math — no I/O, no Vue. Everything the Pulse, Menu and
// Pantry pages derive client-side from the fetched collections.

import type { Category, ExpenseEntry, Ingredient, Invoice, MenuItem, RecipeLine, RevenueEntry, Unit, LineItem } from './types'
import { convertQty } from './units'
import { addDays, bucketIndex, docDay, type RangeWindow } from './range'
import {
  CATEGORY_GROUPS,
  categoryGroup,
  type CategoryGroup,
  expandUsage,
  foldName,
  IngredientIndex,
  ingredientKeys,
  isDish,
  nameSimilarity,
  netPrice,
  normalizeName,
  pairSubcategory,
  plateCost,
  prepLaborCost,
  qtyInStockUnit,
  subMultiplier,
  stockValue,
  SUBCATEGORIES,
} from '@teremu/shared'

export { foldName, ingredientKeys, normalizeName, vendorKey }

/** Milliseconds in one day — shared constant for all time math below. */
const DAY_MS = 86_400_000

/**
 * A FOOD invoice: approved, not diverted to a tagged expense, and not a
 * delivery note (the matching factura carries the money — counting both
 * would double everything). Every pantry / food-cost / vendor-spend
 * aggregation filters on this.
 */
export const isFoodInvoice = (inv: Invoice): boolean =>
  inv.status === 'approved' && !inv.expenseTag && inv.docType !== 'delivery_note'

/** +1 for a purchase, −1 for a credit memo: its amounts are stored as
 * positive magnitudes and every spend sum applies the sign here
 * (docs/us-market-readiness.md A8). */
export const invoiceSign = (inv: Pick<Invoice, 'docType'>): 1 | -1 => (inv.docType === 'credit_memo' ? -1 : 1)
/** A document's total as money in or out of the restaurant (null total = 0). */
export const signedTotal = (inv: Pick<Invoice, 'docType' | 'total'>): number => (inv.total ?? 0) * invoiceSign(inv)
/** A line's total with its document's sign. */
export const signedLineTotal = (inv: Pick<Invoice, 'docType'>, line: Pick<LineItem, 'total'>): number =>
  line.total * invoiceSign(inv)

// ── Delivery-note reconciliation (albarán ↔ factura) ────────────────

export interface ReconciliationRow {
  note: Invoice
  match: Invoice | null
  status: 'matched' | 'price_mismatch' | 'unmatched'
  diffs: { name: string; notePrice: number; invoicePrice: number }[]
  /** Unmatched only: the same-vendor factura that came closest, so Triage
   * can offer it as a one-tap link. `gapPct` is how far the note's value
   * sits from it (+ = the note is bigger), `overlap` the share of the
   * note's lines that also appear on it. */
  nearMiss?: { invoice: Invoice; gapPct: number; overlap: number }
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
 * founding year dropped ("Jaume Jordà 2018 SLU" is "Jaume Jordà"). Local
 * to reconciliation — stored contact keys and /vendors URLs stay on
 * vendorKey. */
function reconVendorKey(name: string): string {
  const tokens = vendorKey(foldName(name)).split(' ')
  if (tokens.length > 2 && /^(19|20)\d\d$/.test(tokens[tokens.length - 1])) tokens.pop()
  return tokens.join(' ')
}

/** Shared line items priced differently on note vs invoice (>2%). */
function priceDiffs(note: Invoice, invoice: Invoice): ReconciliationRow['diffs'] {
  const invPrices = new Map(
    invoice.lineItems.filter((l) => l.unitPrice > 0).map((l) => [normalizeName(l.name), l.unitPrice]),
  )
  const diffs: ReconciliationRow['diffs'] = []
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
export function lineOverlap(note: Invoice, invoice: Invoice): number {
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
export interface ValuedNote {
  lineItems: LineItem[]
  total: number
  firm: number
  soft: number
  unvalued: number
}

export function valueNote(note: Invoice, ingredientsById: Map<string, Ingredient>): ValuedNote {
  let firm = 0
  let soft = 0
  let unvalued = 0
  const lineItems = note.lineItems.map((line) => {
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
export function reconcileDeliveryNotes(
  invoices: Invoice[],
  ingredientsById: Map<string, Ingredient> = new Map(),
): ReconciliationRow[] {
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
  const value = (n: Invoice) => valued.get(n.id)!.total
  const band = (set: Invoice[], target: number): number =>
    Math.max(
      BAND_FLOOR,
      target * FIRM_BAND +
        set.reduce((s, n) => s + valued.get(n.id)!.firm * FIRM_BAND + valued.get(n.id)!.soft * SOFT_BAND, 0),
    )

  const matchOf = new Map<string, Invoice>()
  const pool = new Map<string, Invoice[]>() // vendor key → unclaimed notes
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

  const byDate = (a: Invoice, b: Invoice) => (a.invoiceDate ?? '').localeCompare(b.invoiceDate ?? '')
  const dateGap = (a: Invoice, billTime: number | null): number => {
    const t = noonMs(a.invoiceDate)
    return billTime == null || t == null ? 0 : Math.abs(t - billTime)
  }
  const coverable = (note: Invoice, bill: Invoice): boolean => {
    const billTime = noonMs(bill.invoiceDate)
    const noteTime = noonMs(note.invoiceDate)
    if (billTime == null || noteTime == null) return true
    const ahead = noteTime - billTime
    return ahead <= RECON_LOOKAHEAD_DAYS * DAY_MS && -ahead <= RECON_LOOKBACK_DAYS * DAY_MS
  }
  const sum = (set: Invoice[]) => set.reduce((s, n) => s + value(n), 0)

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
    let claimed: Invoice[] = []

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
    const row: ReconciliationRow = { note, match: null, status: 'unmatched', diffs: [] }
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
export function reconciliationCandidates(invoices: Invoice[], note: Invoice, nearMissId?: string): Invoice[] {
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

export interface RealtimeSpend {
  /** WHEN: food spend by delivery date, for the time series only —
   * invoices with their covered notes swapped in (the factura keeps a
   * line-less remainder), plus the pending notes, all shaped as
   * invoices. A covered factura has lost its lines here, which is why
   * the breakdowns have their own set. */
  seriesDocs: Invoice[]
  /** WHAT: the documents with their full lines, for Categories and Top
   * ingredients — every invoice as approved, plus the pending notes
   * (goods received that no factura itemizes yet). A covered note is
   * not here: its goods are the factura's lines — unless the factura
   * was approved without lines, in which case its notes stand in for
   * it. Dated as the documents are (a factura on its own date), so the
   * breakdowns' range is by billing date for billed goods and
   * by delivery date for pending ones. */
  breakdownDocs: Invoice[]
  /** Value received but not yet billed — what the charts count that
   * the books do not yet. */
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
export function realtimeSpend(
  invoices: Invoice[],
  ingredientsById: Map<string, Ingredient>,
): RealtimeSpend {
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
  const noteDocs: { doc: Invoice; matchId: string | null }[] = []
  for (const { note, match } of rows) {
    const { lineItems, total, unvalued } = valueNote(note, ingredientsById)
    noteDocs.push({ doc: { ...note, docType: 'invoice', lineItems, total }, matchId: match?.id ?? null })
    if (match) {
      covered.set(match.id, (covered.get(match.id) ?? 0) + total)
    } else {
      pendingTotal += total
      pendingCount += 1
      unvaluedLines += unvalued
      if (note.invoiceDate && (!oldestPending || note.invoiceDate < oldestPending)) oldestPending = note.invoiceDate
    }
  }

  const seriesDocs: Invoice[] = []
  const breakdownDocs: Invoice[] = []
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
      const rest = { ...inv, lineItems: [], total: remainder, subtotal: null, discount: null }
      seriesDocs.push(rest)
      if (lineless.has(inv.id)) breakdownDocs.push(rest)
    }
  }
  for (const { doc, matchId } of noteDocs) {
    const k = matchId ? scale.get(matchId) : undefined
    const dated =
      k == null
        ? doc
        : {
            ...doc,
            lineItems: doc.lineItems.map((l) => ({ ...l, total: +(l.total * k).toFixed(2) })),
            total: +(doc.total! * k).toFixed(2),
            // The block scales with it, so its net share (netFactor) holds.
            ...(doc.subtotal != null ? { subtotal: +(doc.subtotal * k).toFixed(2) } : {}),
            ...(doc.discount != null ? { discount: +(doc.discount * k).toFixed(2) } : {}),
          }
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

/**
 * Plate costing lives in @teremu/shared (shared/src/cost.ts) so the API's
 * assistant quotes the same number this UI shows. Re-exported under the
 * historical name for the call sites below and in the pages.
 */
export { plateCost } from '@teremu/shared'
import { marginPct, NO_TAX, vendorKey, type TaxSetting } from '@teremu/shared'

/**
 * Margin over the NET menu price (docs/us-market-readiness.md A6): `tax`
 * is the restaurant's setting (`auth.tax` — the pack default or the
 * owner's override), so an IVA-inclusive Spanish price is netted and a
 * pre-tax US price is used as is. The formula itself is shared/src/cost.ts
 * `marginPct`, the same one the assistant quotes.
 */
export function actualMarginPct(
  item: MenuItem,
  ingredients: Map<string, Ingredient>,
  menuItems: Map<string, MenuItem> = new Map(),
  laborRatePerHour = 0,
  tax: TaxSetting = NO_TAX,
): { margin: number | null; cost: number; foodCost: number; laborCost: number; missing: boolean } {
  const costs = plateCost(item, ingredients, menuItems, laborRatePerHour)
  return { margin: marginPct(item.price, costs.cost, tax), ...costs }
}

/** % change between the last two known prices for an ingredient. */
export function priceChangePct(ing: Ingredient): number | null {
  if (ing.lastUnitPrice == null || ing.prevUnitPrice == null || ing.prevUnitPrice === 0)
    return null
  return ((ing.lastUnitPrice - ing.prevUnitPrice) / ing.prevUnitPrice) * 100
}

export interface SeriesPoint {
  start: string // YYYY-MM-DD: the bucket's first day (day / week / month — RangeWindow)
  expenses: number
  revenue: number
}

// Week start (docs/us-market-readiness.md B7): a US week runs Sunday to
// Saturday, most of the world's Monday to Sunday. The country pack says
// which (`countryProfile.weekStartsOn`); useRange() puts it in every
// RangeWindow (@teremu/shared weekStartOf), so every weekly bucket in the
// app starts on the same day.

/**
 * What a food invoice spent on FOOD: the sum of its lines, which is what
 * ingredientSpend and the vendor pages add up too. The printed `total`
 * also carries tax, delivery and deposits (docs/us-market-readiness.md
 * A7) — dividing that by net revenue overstated food cost % in every
 * market. A document with no priced lines falls back to its total.
 *
 * NET, always (docs/client-feedback-2026-11-plan.md #7): a document with a
 * printed totals block contributes its lines scaled to the printed
 * subtotal — a document discount spread pro rata, gross-printed ticket
 * lines brought to net (netFactor) — so it equals `subtotal` when the
 * reviewer kept every line and stays proportional when they removed one.
 * Pre-#7 documents (no block) are the line sum, unchanged.
 */
export function foodSpend(inv: Invoice): number {
  const lines = inv.lineItems.reduce((s, l) => s + (l.total > 0 ? l.total : 0), 0)
  if (lines > 0) return lines * netFactor(inv) * invoiceSign(inv)
  if (inv.subtotal != null && inv.subtotal > 0) return inv.subtotal * invoiceSign(inv)
  return signedTotal(inv)
}

/**
 * The share of a document's line amounts that is net of tax and
 * discount, from its printed totals block (unitless, so it holds in base
 * and in printed figures alike): subtotal ÷ (subtotal + discount) for net
 * lines, subtotal ÷ (total + discount) for lines printed gross. 1 when the
 * document carries no subtotal (pre-#7: the line sum, as before).
 */
export function netFactor(inv: Pick<Invoice, 'subtotal' | 'discount' | 'total' | 'linePricesIncludeTax'>): number {
  const subtotal = inv.subtotal
  if (subtotal == null || !(subtotal > 0)) return 1
  const discount = inv.discount && inv.discount > 0 ? inv.discount : 0
  const lines = inv.linePricesIncludeTax ? (inv.total ?? 0) + discount : subtotal + discount
  return lines > 0 ? Math.min(1, subtotal / lines) : 1
}

// Purchase tax in a period (the Pulse card) is summed ONCE, server-side,
// by @teremu/shared sumTaxesPaid behind GET /taxes (#7).

/**
 * Expenses vs revenue per bucket of the selected range (RangeWindow:
 * days for 4 weeks, weeks for 12 weeks and the quarter, months for the
 * year) — the Pulse chart and stat cards. `otherExpenses` (tagged,
 * non-food) are added into the expenses line; leave it empty for
 * food-only math (foodCostSeries does). Documents are placed on their
 * restaurant day (printed date, else creation day in the restaurant's
 * zone); anything outside the window is ignored.
 */
export function bucketSeries(
  win: RangeWindow,
  invoices: Invoice[],
  revenue: RevenueEntry[],
  otherExpenses: ExpenseEntry[] = [],
): SeriesPoint[] {
  const points: SeriesPoint[] = win.starts.map((start) => ({ start, expenses: 0, revenue: 0 }))
  for (const inv of invoices) {
    if (!isFoodInvoice(inv)) continue
    const i = bucketIndex(win, docDay(win, inv.invoiceDate, inv.createdAt))
    if (i >= 0) points[i].expenses += foodSpend(inv)
  }
  for (const r of revenue) {
    const i = bucketIndex(win, r.date)
    if (i >= 0) points[i].revenue += r.amount
  }
  for (const e of otherExpenses) {
    const i = bucketIndex(win, e.date)
    if (i >= 0) points[i].expenses += e.amount
  }
  return points
}

/** The whole range in one number (the Pulse stat cards). */
export function seriesTotals(points: SeriesPoint[]): { expenses: number; revenue: number } {
  return points.reduce((t, p) => ({ expenses: t.expenses + p.expenses, revenue: t.revenue + p.revenue }), {
    expenses: 0,
    revenue: 0,
  })
}

// ── Vendors & ingredient history (derived — no manual tagging) ──────

export interface VendorSummary {
  key: string // normalized name — used as the route param
  name: string
  invoiceCount: number // food invoices + tagged expense entries
  totalSpend: number
  lastDate: string | null
  /** Derived: ingredient categories this vendor supplies (food side). */
  categories: Category[]
  /** Derived: expense tags paid to this vendor (service side). */
  tags: string[]
}

/**
 * Vendor directory merged from BOTH sources: food vendors come from
 * approved invoices, service payees (photographer, hosting…) come from
 * expenses with a vendorName. Tags are derived, never hand-maintained.
 */
export function vendorSummaries(
  invoices: Invoice[],
  expenses: ExpenseEntry[] = [],
): VendorSummary[] {
  type Acc = Omit<VendorSummary, 'categories' | 'tags'> & {
    cats: Set<Category>
    tagSet: Set<string>
  }
  const map = new Map<string, Acc>()
  const acc = (key: string, name: string): Acc => {
    let v = map.get(key)
    if (!v) {
      v = { key, name, invoiceCount: 0, totalSpend: 0, lastDate: null, cats: new Set(), tagSet: new Set() }
      map.set(key, v)
    }
    return v
  }

  for (const inv of invoices) {
    if (!isFoodInvoice(inv) || !inv.vendorName) continue
    const key = vendorKey(inv.vendorName)
    if (!key) continue
    const v = acc(key, inv.vendorName)
    v.invoiceCount += 1
    v.totalSpend += foodSpend(inv)
    if (inv.invoiceDate && (!v.lastDate || inv.invoiceDate > v.lastDate)) v.lastDate = inv.invoiceDate
    for (const line of inv.lineItems) {
      if (line.category && line.category !== 'other') v.cats.add(line.category)
    }
  }

  for (const e of expenses) {
    if (!e.vendorName) continue
    const key = vendorKey(e.vendorName)
    if (!key) continue
    const v = acc(key, e.vendorName)
    v.invoiceCount += 1
    v.totalSpend += e.amount
    if (!v.lastDate || e.date > v.lastDate) v.lastDate = e.date
    v.tagSet.add(e.tag)
  }

  return [...map.values()]
    .map(({ cats, tagSet, ...v }) => ({
      ...v,
      categories: [...cats],
      tags: [...tagSet],
    }))
    .sort((a, b) => b.totalSpend - a.totalSpend)
}

/** One vendor's food invoices, newest first. */
export function vendorInvoicesFor(invoices: Invoice[], key: string): Invoice[] {
  return invoices
    .filter((i) => isFoodInvoice(i) && i.vendorName && vendorKey(i.vendorName) === key)
    .sort((a, b) => (b.invoiceDate ?? '').localeCompare(a.invoiceDate ?? ''))
}

/** Expense entries paid to one vendor (service side), newest first. */
export function vendorExpensesFor(expenses: ExpenseEntry[], key: string): ExpenseEntry[] {
  return expenses
    .filter((e) => e.vendorName && vendorKey(e.vendorName) === key)
    .sort((a, b) => b.date.localeCompare(a.date))
}

export interface SuppliedLine {
  /** Dedup key: resolved ingredient id, else the normalized line name. */
  key: string
  ingredientId: string | null
  name: string
  unit: Unit
  unitPrice: number
  date: string
}

/** Latest price paid to ONE vendor per ingredient, name-sorted.
 * Pass the vendor's invoices (see vendorInvoicesFor). */
export function vendorSuppliedLines(vendorInvoices: Invoice[]): SuppliedLine[] {
  const map = new Map<string, SuppliedLine>()
  for (const inv of vendorInvoices) {
    for (const line of inv.lineItems) {
      const key = line.ingredientId ?? foldName(line.name)
      const date = inv.invoiceDate ?? ''
      const existing = map.get(key)
      if (!existing || date > existing.date) {
        map.set(key, {
          key,
          ingredientId: line.ingredientId ?? null,
          name: line.name,
          unit: line.unit,
          unitPrice: line.unitPrice,
          date,
        })
      }
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export interface ReceiptLine {
  invoiceId: string
  date: string | null
  vendorName: string | null
  qty: number
  unit: Unit
  unitPrice: number
  total: number
}

// ── Ingredient identity (docs/architecture.md §Ingredient identity) ──

/** Name → the pantry ingredient approval would put it on, through the
 * same tiered lookup (shared/src/identity.ts). Build once per list. */
export function ingredientResolver(ingredients: Ingredient[]): (name: string) => Ingredient | null {
  const byId = new Map(ingredients.map((i) => [i.id, i]))
  const index = new IngredientIndex(ingredients.map((i) => [i.id, i] as const))
  return (name) => byId.get(index.resolve(name) ?? '') ?? null
}

/** Best non-archived candidates for an unmatched invoice line, by name
 * similarity against every key; same category first. */
export function suggestIngredients(
  name: string,
  category: Category | null | undefined,
  ingredients: Ingredient[],
  floor = 0.55,
  top = 3,
): { ingredient: Ingredient; score: number }[] {
  return ingredients
    .filter((i) => !i.archived)
    .map((i) => ({
      ingredient: i,
      score: Math.max(nameSimilarity(name, i.name), ...(i.aliases ?? []).map((a) => nameSimilarity(name, a))),
    }))
    .filter((s) => s.score >= floor)
    .sort((a, b) => {
      const ca = category && a.ingredient.category === category ? 0 : 1
      const cb = category && b.ingredient.category === category ? 0 : 1
      return ca - cb || b.score - a.score
    })
    .slice(0, top)
}

/** The recipe editor picker's "Sugerencias": live ingredients a dish
 * called `dishName` probably uses — a word of the name shares its first
 * four letters with a word of the ingredient ("Salmón con arroz" →
 * "Arroz bomba") — then the ones most recipes already use. Ids in
 * `exclude` (lines already on the recipe) are left out; at most `top`. */
export function recipeSuggestions(
  dishName: string,
  menuItems: MenuItem[],
  ingredients: Ingredient[],
  exclude: ReadonlySet<string> = new Set(),
  top = 6,
): Ingredient[] {
  const live = ingredients.filter((i) => !i.archived && !exclude.has(i.id))
  const stems = (s: string) => foldName(s).split(' ').filter((w) => w.length >= 4).map((w) => w.slice(0, 4))
  const dishStems = new Set(stems(dishName))
  const byName = dishStems.size ? live.filter((i) => stems(i.name).some((s) => dishStems.has(s))) : []

  const uses = new Map<string, number>()
  for (const m of menuItems) {
    if (!m.active) continue
    for (const id of new Set(m.recipe.map((r) => r.ingredientId).filter(Boolean))) uses.set(id!, (uses.get(id!) ?? 0) + 1)
  }
  const byUse = live
    .filter((i) => uses.has(i.id))
    .sort((a, b) => uses.get(b.id)! - uses.get(a.id)! || a.name.localeCompare(b.name))

  return [...new Map([...byName, ...byUse].map((i) => [i.id, i])).values()].slice(0, top)
}

/** Likely duplicate pairs in the pantry: live, same category, names at
 * least 0.8 alike (the listing importer's bar). Each pair once, closest
 * first; `a` sorts before `b` by name. */
export function possibleDuplicates(ingredients: Ingredient[]): { a: Ingredient; b: Ingredient; score: number }[] {
  const live = ingredients.filter((i) => !i.archived).sort((x, y) => x.name.localeCompare(y.name))
  const out: { a: Ingredient; b: Ingredient; score: number }[] = []
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!
      const b = live[j]!
      if (a.category !== b.category) continue
      const score = nameSimilarity(a.name, b.name)
      if (score >= 0.8) out.push({ a, b, score })
    }
  }
  return out.sort((x, y) => y.score - x.score)
}

/**
 * Every approved purchase of one ingredient, newest first. Matches by
 * the resolved ingredientId; falls back to name matching (nameKey, folded
 * name, aliases) for invoices approved before ids were stored.
 */
export function receiptsForIngredient(invoices: Invoice[], ing: Ingredient): ReceiptLine[] {
  const rows: ReceiptLine[] = []
  const keys = ingredientKeys(ing)
  for (const inv of invoices) {
    if (!isFoodInvoice(inv)) continue
    for (const line of inv.lineItems) {
      const match = line.ingredientId
        ? line.ingredientId === ing.id
        : normalizeName(line.name) === ing.nameKey || keys.includes(foldName(line.name))
      if (match) {
        rows.push({
          invoiceId: inv.id,
          date: inv.invoiceDate,
          vendorName: inv.vendorName,
          qty: line.qty * invoiceSign(inv),
          unit: line.unit,
          unitPrice: line.unitPrice,
          total: signedLineTotal(inv, line),
        })
      }
    }
  }
  return rows.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
}

/**
 * Ingredients no active recipe uses, so they never reach a plate cost —
 * the pantry flags them (docs/prep-recipes.md § Unused ingredients).
 * Cleaning supplies and anything the owner marked "not in recipes" are
 * left out. An ingredient inside a prep counts as used: the prep is a
 * recipe.
 */
export function unusedIngredients(ingredients: Ingredient[], menuItems: MenuItem[]): Ingredient[] {
  const used = new Set(menuItems.filter((m) => m.active).flatMap((m) => m.recipe.map((r) => r.ingredientId)))
  return ingredients.filter((i) => !used.has(i.id) && !i.notInRecipes && i.category !== 'cleaning')
}

/**
 * Active recipes (dishes and preps) with a line on this ingredient or
 * sub-recipe, one entry per line, in the line's own qty/unit. Direct use
 * only: an ingredient inside a prep is "used" by the prep, and the prep
 * shows its own users.
 */
export function recipesUsing(
  menuItems: MenuItem[],
  ref: { ingredientId: string } | { subItemId: string },
): { item: MenuItem; qty: number; unit?: Unit }[] {
  const hits = (r: RecipeLine) =>
    'ingredientId' in ref ? r.ingredientId === ref.ingredientId : r.subItemId === ref.subItemId
  return menuItems
    .filter((m) => m.active)
    .flatMap((m) => m.recipe.filter(hits).map((r) => ({ item: m, qty: r.qty, unit: r.unit })))
}

/** Ids of every active item that uses `id`, directly or through other
 * sub-recipes — offering one of them as a sub-recipe of `id` would make
 * a cycle (the recipe editor's picker leaves them out). */
export function recipeDependents(menuItems: MenuItem[], id: string): Set<string> {
  const seen = new Set<string>()
  const queue = [id]
  while (queue.length) {
    for (const { item } of recipesUsing(menuItems, { subItemId: queue.pop()! })) {
      if (seen.has(item.id) || item.id === id) continue
      seen.add(item.id)
      queue.push(item.id)
    }
  }
  return seen
}

// ── Production planning (events / catering) ─────────────────────────

export interface PlanRow {
  ingredient: Ingredient
  required: number // stock units
  stock: number
  toBuy: number
}

/**
 * "I'm producing 40 salmon and 60 risotto": expand the recipes, compare
 * required quantities against theoretical stock, and say what to buy.
 */
export function productionPlan(
  selections: { menuItemId: string; qty: number }[],
  menuItems: MenuItem[],
  ingredients: Map<string, Ingredient>,
): PlanRow[] {
  const menuMap = new Map(menuItems.map((m) => [m.id, m]))
  const raw = expandUsage(selections, menuMap)
  const rows: PlanRow[] = []
  for (const [ingredientId, entries] of raw) {
    const ing = ingredients.get(ingredientId)
    if (!ing) continue
    // An unconvertible line counts as nothing here (its dish already reads as incomplete — A9).
    const required = entries.reduce((s, e) => s + (qtyInStockUnit(e, ing) ?? 0), 0)
    const stock = Math.max(0, ing.theoreticalQty)
    rows.push({
      ingredient: ing,
      required: +required.toFixed(2),
      stock: +stock.toFixed(1),
      toBuy: +Math.max(0, required - stock).toFixed(1),
    })
  }
  return rows.sort((a, b) => b.toBuy - a.toBuy)
}

// ── Dashboard visualizations ────────────────────────────────────────

export type Quadrant = 'star' | 'plowhorse' | 'puzzle' | 'dog'

export interface MenuEngineeringPoint {
  item: MenuItem
  units: number // total units sold (from revenue entries)
  margin: number // actual margin %
  quadrant: Quadrant
}

/**
 * The classic menu-engineering matrix: popularity (units sold) vs
 * margin %, split by the averages into stars / plowhorses (popular,
 * thin) / puzzles (profitable, slow) / dogs.
 */
export function menuEngineering(
  menuItems: MenuItem[],
  revenue: RevenueEntry[],
  ingredients: Map<string, Ingredient>,
  laborRatePerHour = 0,
  tax: TaxSetting = NO_TAX,
): { points: MenuEngineeringPoint[]; avgUnits: number; avgMargin: number } {
  const units = new Map<string, number>()
  for (const r of revenue) {
    for (const s of r.itemsSold) units.set(s.menuItemId, (units.get(s.menuItemId) ?? 0) + s.qty)
  }
  const menuMap = new Map(menuItems.map((m) => [m.id, m]))
  const raw = menuItems
    .filter((m) => m.active && isDish(m)) // preps are never sold
    .map((m) => ({
      item: m,
      units: units.get(m.id) ?? 0,
      margin: actualMarginPct(m, ingredients, menuMap, laborRatePerHour, tax).margin ?? 0,
    }))
  if (raw.length === 0) return { points: [], avgUnits: 0, avgMargin: 0 }
  const avgUnits = raw.reduce((s, p) => s + p.units, 0) / raw.length
  const avgMargin = raw.reduce((s, p) => s + p.margin, 0) / raw.length
  const points = raw.map((p) => ({
    ...p,
    quadrant: (p.units >= avgUnits
      ? p.margin >= avgMargin
        ? 'star'
        : 'plowhorse'
      : p.margin >= avgMargin
        ? 'puzzle'
        : 'dog') as Quadrant,
  }))
  return { points, avgUnits, avgMargin }
}

/**
 * Unit-price history for one ingredient, oldest first, normalized to
 * $/stock-unit — a vendor billing in lb and another in kg must land on
 * one comparable line. Incompatible units (case, box) are skipped.
 */
export function priceHistory(invoices: Invoice[], ing: Ingredient): { date: string; unitPrice: number }[] {
  const rows: { date: string; unitPrice: number }[] = []
  for (const r of receiptsForIngredient(invoices, ing)) {
    if (!r.date) continue
    const ratio = r.unit === ing.unit ? 1 : convertQty(1, r.unit, ing.unit)
    if (ratio == null || ratio === 0) continue
    rows.push({ date: r.date, unitPrice: +(r.unitPrice / ratio).toFixed(4) })
  }
  return rows.reverse()
}

export interface VendorBucketSpend {
  start: string
  total: number
  segments: { key: string; name: string; amount: number }[]
}

/**
 * Spend stacked by vendor (top 4 + "other") per bucket of the range, on
 * the same food value as bucketSeries (`foodSpend`: the lines, not the
 * printed total with tax and delivery) so the bars add up to the
 * expenses line whichever document set is passed in. The top 4 are the
 * top of THIS range.
 */
export function vendorSpendSeries(
  win: RangeWindow,
  invoices: Invoice[],
): {
  buckets: VendorBucketSpend[]
  vendors: { key: string; name: string }[]
} {
  const inRange: { i: number; key: string; spend: number }[] = []
  const totals = new Map<string, { name: string; total: number }>()
  for (const inv of invoices) {
    if (!isFoodInvoice(inv) || !inv.vendorName) continue
    const i = bucketIndex(win, docDay(win, inv.invoiceDate, inv.createdAt))
    if (i < 0) continue
    const key = vendorKey(inv.vendorName)
    const spend = foodSpend(inv)
    inRange.push({ i, key, spend })
    const v = totals.get(key) ?? { name: inv.vendorName, total: 0 }
    v.total += spend
    totals.set(key, v)
  }
  const top = [...totals.entries()].sort((a, b) => b[1].total - a[1].total).slice(0, 4)
  const topKeys = new Set(top.map(([k]) => k))
  const vendors = top.map(([key, v]) => ({ key, name: v.name }))
  if (totals.size > top.length) vendors.push({ key: 'other', name: 'other' })

  const buckets: VendorBucketSpend[] = win.starts.map((start) => ({
    start,
    total: 0,
    segments: vendors.map((v) => ({ ...v, amount: 0 })),
  }))
  for (const { i, key, spend } of inRange) {
    const b = buckets[i]
    const seg = b.segments.find((s) => s.key === (topKeys.has(key) ? key : 'other'))
    if (seg) {
      seg.amount += spend
      b.total += spend
    }
  }
  return { buckets, vendors }
}

/**
 * Food-cost % per bucket: purchases ÷ revenue (null when no revenue).
 * Weekly and monthly buckets are their own ratio. A DAY is not: goods
 * land on delivery days and sales every day, so a per-day ratio swings
 * from 0 % to 300 % and reads as noise. Each day on the 4-week range is
 * the trailing 7 days ending that day (the six days before the window
 * included), a rolling week the owner can still read day by day.
 */
export function foodCostSeries(win: RangeWindow, invoices: Invoice[], revenue: RevenueEntry[]) {
  const ratio = (expenses: number, rev: number) => (rev > 0 ? (expenses / rev) * 100 : null)
  if (win.bucket !== 'day') {
    return bucketSeries(win, invoices, revenue).map((p) => ({ start: p.start, pct: ratio(p.expenses, p.revenue) }))
  }
  const LEAD = 6
  const from = addDays(win.from, -LEAD)
  const lead = Array.from({ length: LEAD }, (_, i) => addDays(from, i))
  const days = bucketSeries({ ...win, from, starts: [...lead, ...win.starts] }, invoices, revenue)
  return win.starts.map((start, i) => {
    const week = days.slice(i, i + LEAD + 1)
    return {
      start,
      pct: ratio(
        week.reduce((s, p) => s + p.expenses, 0),
        week.reduce((s, p) => s + p.revenue, 0),
      ),
    }
  })
}

// ── Food vs beverage (docs/client-feedback-2026-11-plan.md #12) ─────

/**
 * The category a purchase line counts under: the pantry ingredient's
 * CURRENT category when the line is linked (a correction re-buckets past
 * spend), else OCR's guess on the line, else `other`. The one rule the
 * spend drilldown and the Beverage % card share.
 */
export function lineCategory(line: Pick<LineItem, 'ingredientId' | 'category'>, ingredientsById: Map<string, Ingredient>): Category {
  const ing = line.ingredientId ? ingredientsById.get(line.ingredientId) : undefined
  return ing?.category ?? line.category ?? 'other'
}

/**
 * The ONE walk over purchase lines the category breakdowns share (the
 * spend drilldown, the Beverage % card): every positive line of every
 * food invoice whose restaurant day falls in `win`, with its signed NET
 * amount (credit memos negative, netFactor applied — #7) and its category
 * (`lineCategory`). `onDoc` sees each counted document once.
 */
export function eachSpendLine(
  win: RangeWindow,
  invoices: Invoice[],
  ingredientsById: Map<string, Ingredient>,
  onLine: (line: LineItem, amount: number, category: Category, inv: Invoice) => void,
  onDoc?: (inv: Invoice) => void,
): void {
  for (const inv of invoices) {
    if (!isFoodInvoice(inv)) continue
    if (bucketIndex(win, docDay(win, inv.invoiceDate, inv.createdAt)) < 0) continue
    onDoc?.(inv)
    const net = netFactor(inv)
    for (const line of inv.lineItems) {
      if (line.total <= 0) continue
      onLine(line, signedLineTotal(inv, line) * net, lineCategory(line, ingredientsById), inv)
    }
  }
}

/**
 * NET spend on drinks (beverage + alcohol, `categoryGroup`) over `win`:
 * the same walk the spend drilldown sums (eachSpendLine), so the card
 * equals the drilldown's Beverage slice. Pass the breakdown set
 * (`realtimeSpend().breakdownDocs` — full lines); a lineless document
 * has no category and counts in no group. Each CATEGORY is clamped at
 * 0 before summing, exactly as the drilldown drops a non-positive slice:
 * a period whose credit memos outweigh its wine purchases shows no wine
 * spend, never a negative one, and the card still equals the slice.
 */
export function beverageSpend(win: RangeWindow, invoices: Invoice[], ingredientsById: Map<string, Ingredient>): number {
  const byCategory = new Map<Category, number>()
  eachSpendLine(win, invoices, ingredientsById, (_line, amount, category) => {
    if (categoryGroup(category) === 'beverage') byCategory.set(category, (byCategory.get(category) ?? 0) + amount)
  })
  return [...byCategory.values()].reduce((s, v) => s + Math.max(0, v), 0)
}

/**
 * Drinks sales over `win`, or null when no dish is tagged as a drink.
 * The tag is server-owned (`menuItems.beverage`, set from the POS drinks
 * categories — docs/pos.md §Categories); revenue lines name dishes
 * (`itemsSold[].menuItemId`). A POS entry carries each dish's real net
 * sales (`itemsNet`, the projector) and that is used; a manual or older
 * POS entry has units only, so each drink is ESTIMATED at its NET menu
 * price (the restaurant's tax setting, like every margin). A tagged menu
 * with no drinks sold in the range is 0, not null.
 */
export function drinksRevenue(
  win: RangeWindow,
  revenue: RevenueEntry[],
  menuItems: MenuItem[],
  tax: TaxSetting = NO_TAX,
): number | null {
  const drinks = new Map(menuItems.filter((m) => m.beverage === true).map((m) => [m.id, m]))
  if (drinks.size === 0) return null
  let total = 0
  for (const r of revenue) {
    if (bucketIndex(win, r.date) < 0) continue
    if (r.itemsNet) {
      for (const [id, amount] of Object.entries(r.itemsNet)) if (drinks.has(id)) total += amount
      continue
    }
    for (const s of r.itemsSold) {
      const m = drinks.get(s.menuItemId)
      if (m && s.qty > 0) total += s.qty * netPrice(m.price, tax)
    }
  }
  return Math.max(0, total)
}

export interface BeverageCost {
  /** Beverage spend ÷ the revenue below, as a percent; null without revenue. */
  pct: number | null
  /** `drinks`: dishes carry the POS drinks tag, so the ratio is over drinks
   * sales; `total`: no tag yet, so it is over ALL revenue (the card says so). */
  basis: 'drinks' | 'total'
  spend: number
  revenue: number
}

/**
 * The Pulse Beverage % card over the selected range: net drinks spend ÷
 * drinks revenue when the menu is drinks-tagged, else ÷ `totalRevenue`
 * (the range's revenue, which the page already has from seriesTotals).
 * Food cost % is untouched by this (decision 5: it still includes drinks).
 */
export function beverageCost(
  win: RangeWindow,
  breakdownDocs: Invoice[],
  revenue: RevenueEntry[],
  totalRevenue: number,
  ingredientsById: Map<string, Ingredient>,
  menuItems: MenuItem[],
  tax: TaxSetting = NO_TAX,
): BeverageCost {
  const spend = beverageSpend(win, breakdownDocs, ingredientsById)
  const drinks = drinksRevenue(win, revenue, menuItems, tax)
  const rev = drinks ?? totalRevenue
  return {
    pct: rev > 0 ? (spend / rev) * 100 : null,
    basis: drinks == null ? 'total' : 'drinks',
    spend,
    revenue: rev,
  }
}

/** Top ingredients by total spend across approved invoices (Pareto),
 * within `win` when given. */
export function ingredientSpend(
  invoices: Invoice[],
  limit = 10,
  win?: RangeWindow,
): { ingredientId: string | null; name: string; total: number }[] {
  const map = new Map<string, { ingredientId: string | null; name: string; total: number }>()
  for (const inv of invoices) {
    if (!isFoodInvoice(inv)) continue
    // Pulse passes the selected range so the Pareto agrees with the charts.
    if (win && bucketIndex(win, docDay(win, inv.invoiceDate, inv.createdAt)) < 0) continue
    for (const line of inv.lineItems) {
      const key = line.ingredientId ?? foldName(line.name)
      const row = map.get(key) ?? { ingredientId: line.ingredientId ?? null, name: line.name, total: 0 }
      // Net of tax and discount (#7), like every spend figure.
      row.total += signedLineTotal(inv, line) * netFactor(inv)
      map.set(key, row)
    }
  }
  return [...map.values()].sort((a, b) => b.total - a.total).slice(0, limit)
}

/** Money currently sitting in the walk-in: Σ qty × last price. */
export function pantryValue(ingredients: Ingredient[]): number {
  return ingredients.reduce((s, i) => s + stockValue(i.theoreticalQty, i.lastUnitPrice), 0)
}

// ── Detail-page charts ──────────────────────────────────────────────

// Detail-page charts: one number per bucket of the selected range.

/** Units of one dish sold per bucket, for the dish detail bars. */
export function unitsSoldSeries(win: RangeWindow, revenue: RevenueEntry[], menuItemId: string): number[] {
  const out = win.starts.map(() => 0)
  for (const r of revenue) {
    const i = bucketIndex(win, r.date)
    if (i < 0) continue
    for (const s of r.itemsSold) if (s.menuItemId === menuItemId) out[i] += s.qty
  }
  return out
}

/** One vendor's spend per bucket for the vendor detail bars — the same
 * food value the dashboard stacks (`foodSpend`). */
export function vendorSpendTotals(win: RangeWindow, invoices: Invoice[], key: string): number[] {
  const out = win.starts.map(() => 0)
  for (const inv of invoices) {
    if (!isFoodInvoice(inv) || !inv.vendorName) continue
    if (vendorKey(inv.vendorName) !== key) continue
    const i = bucketIndex(win, docDay(win, inv.invoiceDate, inv.createdAt))
    if (i >= 0) out[i] += foodSpend(inv)
  }
  return out
}

/** Purchased quantity per bucket, in the ingredient's stock unit. */
export function ingredientQtySeries(win: RangeWindow, invoices: Invoice[], ing: Ingredient): number[] {
  const out = win.starts.map(() => 0)
  for (const r of receiptsForIngredient(invoices, ing)) {
    const i = bucketIndex(win, r.date)
    if (i < 0) continue
    const converted = r.unit === ing.unit ? r.qty : convertQty(r.qty, r.unit, ing.unit)
    if (converted != null) out[i] += converted
  }
  return out
}

export interface BreakdownRow {
  ingredient?: Ingredient
  sub?: MenuItem // sub-recipe component
  labor?: boolean // the dish's own prep time (qty = minutes)
  qty: number
  unit?: Unit
  cost: number
  share: number
}

/** Each recipe component's share of the plate cost, largest first.
 * With a labor rate set, the dish's own prep time appears as one more
 * row (sub-recipes already include theirs in their cost). */
export function costBreakdown(
  item: MenuItem,
  ingredients: Map<string, Ingredient>,
  menuItems: Map<string, MenuItem> = new Map(),
  laborRatePerHour = 0,
): BreakdownRow[] {
  const rows = item.recipe
    .map((line): Omit<BreakdownRow, 'share'> | null => {
      if (line.subItemId) {
        const sub = menuItems.get(line.subItemId)
        const mult = sub ? subMultiplier(line, sub) : null
        if (!sub || mult == null || sub.id === item.id) return null
        const subCost = plateCost(sub, ingredients, menuItems, laborRatePerHour, new Set([item.id, sub.id])).cost
        // unit set = an amount of the prep's yield; none = batches/portions
        return { sub, qty: line.qty, unit: line.unit, cost: subCost * mult }
      }
      const ing = line.ingredientId ? ingredients.get(line.ingredientId) : undefined
      if (!ing) return null
      return {
        ingredient: ing,
        qty: line.qty,
        unit: line.unit ?? ing.unit, // display in the authored unit
        // null = the units do not convert: shown as a zero-cost row; plateCost marks the dish incomplete (A9).
        cost: (ing.lastUnitPrice ?? 0) * (qtyInStockUnit(line, ing) ?? 0),
      }
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
  const labor = prepLaborCost(item, laborRatePerHour)
  if (labor > 0) rows.push({ labor: true, qty: item.prepMinutes ?? 0, cost: labor })
  const total = rows.reduce((s, r) => s + r.cost, 0) || 1
  return rows
    .map((r) => ({ ...r, share: r.cost / total }))
    .sort((a, b) => b.cost - a.cost)
}

// ── Spend drill-down (Dashboard → Categories tab) ───────────────────

export type SpendNodeKind =
  | 'root'
  | 'group' // food / beverage / supplies (categoryGroup, #12) — key '__<group>'
  | 'tag' // one expense tag (staff, rent, marketing…)
  | 'category' // food category (meat, produce…)
  | 'subcategory' // second taxonomy level (beef, fruit…)
  | 'uncategorized' // lines/entries with no finer classification
  | 'ingredient' // leaf: one purchased product
  | 'vendor' // leaf: one payee under an expense tag

export interface SpendNode {
  /** Stable key within its parent (category id, tagKey, nameKey…). */
  key: string
  kind: SpendNodeKind
  /** User-data label (tag/vendor/ingredient). Null → localize from kind+key. */
  label: string | null
  total: number
  children: SpendNode[]
  /** Ingredient leaves resolved to a pantry item — enables deep links. */
  ingredientId?: string | null
}

/** A Food / Beverage / Supplies node: `group` is always set on it. */
export interface SpendGroupNode extends SpendNode {
  kind: 'group'
  group: CategoryGroup
}

export const isGroupNode = (n: SpendNode): n is SpendGroupNode => n.kind === 'group'

const node = (
  key: string,
  kind: SpendNodeKind,
  label: string | null,
  total: number,
  children: SpendNode[] = [],
): SpendNode => ({ key, kind, label, total, children })

const byTotalDesc = (nodes: SpendNode[]): SpendNode[] =>
  nodes.filter((n) => n.total > 0).sort((a, b) => b.total - a.total)

/**
 * The full spend hierarchy over the selected range, aggregated at read
 * time from collections the dashboard already holds — zero extra reads
 * or writes, and never stale:
 *
 *   root ─ group ─ category ─ subcategory ─ ingredient
 *        ├ tag ─ vendor
 *        └ uncategorized (lineless documents' amounts)
 *
 * The first level is the owner's buckets (#12): Food, Beverage and
 * Supplies (`categoryGroup`) for purchases, beside each expense tag.
 *
 * Classification joins each line to its pantry ingredient when resolved:
 * the chef's CURRENT category wins over OCR's frozen guess, so a
 * correction re-buckets past spend retroactively. A null ingredient
 * subcategory means "unclassified" (not "cleared"), so the line's own
 * OCR guess still fills in — same semantics as the approval backfill.
 */
export function spendTree(
  win: RangeWindow,
  invoices: Invoice[],
  expenses: ExpenseEntry[],
  ingredientsById: Map<string, Ingredient>,
): SpendNode {
  const inWindow = (day: string | null) => day != null && day >= win.from && day <= win.to

  interface IngAcc { label: string; total: number; ingredientId: string | null }
  // Subcategory buckets keyed by sub ('' = unclassified within the category).
  const cats = new Map<Category, Map<string, Map<string, IngAcc>>>()
  let foodTotal = 0
  let linesTotal = 0

  // Net, the same figure the food-cost chart counts (foodSpend, #7): a
  // printed gross total would surface its tax as an "uncategorized" slice.
  eachSpendLine(
    win,
    invoices,
    ingredientsById,
    (line, amount, cat) => {
      const ing = line.ingredientId ? ingredientsById.get(line.ingredientId) : undefined
      const sub = pairSubcategory(cat, ing?.subcategory ?? line.subcategory) ?? ''
      const ingKey = line.ingredientId ?? foldName(line.name)

      let subs = cats.get(cat)
      if (!subs) cats.set(cat, (subs = new Map()))
      let ings = subs.get(sub)
      if (!ings) subs.set(sub, (ings = new Map()))
      const acc = ings.get(ingKey) ?? {
        label: ing?.name ?? line.name,
        total: 0,
        ingredientId: line.ingredientId ?? null,
      }
      acc.total += amount
      ings.set(ingKey, acc)
      linesTotal += amount
    },
    (inv) => {
      foodTotal += foodSpend(inv)
    },
  )

  const ingredientNodes = (ings: Map<string, IngAcc>): SpendNode[] =>
    byTotalDesc(
      [...ings.entries()].map(([key, i]) => ({
        ...node(key, 'ingredient', i.label, i.total),
        ingredientId: i.ingredientId,
      })),
    )

  const categoryNodes = [...cats.entries()].map(([cat, subs]) => {
    // Categories without a sub-vocabulary ("other") drill straight to
    // ingredients (every line lands in the '' bucket there); the rest
    // group by subcategory, with an explicit bucket for lines nobody
    // has classified yet.
    const children =
      SUBCATEGORIES[cat].length === 0
        ? ingredientNodes(subs.get('') ?? new Map())
        : byTotalDesc(
            [...subs.entries()].map(([sub, ings]) => {
              const kids = ingredientNodes(ings)
              const total = kids.reduce((s, k) => s + k.total, 0)
              return sub === ''
                ? node('__uncat', 'uncategorized', null, total, kids)
                : node(sub, 'subcategory', null, total, kids)
            }),
          )
    const total = children.reduce((s, c) => s + c.total, 0)
    return node(cat, 'category', null, total, children)
  })

  // Both sums are net (foodSpend, #7), so they agree for every document
  // with lines; a lineless document's amount (no lines, so no category
  // and no group) surfaces honestly as one root slice, ranked with the
  // rest. Each group's total is Σ children BY CONSTRUCTION so slice
  // shares always sum to 100%.
  const leftover = foodTotal - linesTotal > 0.5 ? foodTotal - linesTotal : 0
  // Keys '__food' / '__beverage' / '__supplies' (not normalizable
  // strings) so no user expense tag — e.g. one literally named "Food" —
  // can collide with them among root children.
  // A non-positive category (credit memos > purchases) is dropped by
  // byTotalDesc, so a group never goes negative (beverageSpend agrees).
  const groupNodes = CATEGORY_GROUPS.map((group): SpendGroupNode => {
    const kids = byTotalDesc(categoryNodes.filter((c) => categoryGroup(c.key as Category) === group))
    return { ...node(`__${group}`, 'group', null, kids.reduce((s, c) => s + c.total, 0), kids), kind: 'group', group }
  })

  const tags = new Map<string, { label: string; total: number; vendors: Map<string, { label: string | null; total: number }> }>()
  for (const e of expenses) {
    if (!inWindow(e.date)) continue
    let tag = tags.get(e.tagKey)
    if (!tag) tags.set(e.tagKey, (tag = { label: e.tag, total: 0, vendors: new Map() }))
    tag.total += e.amount
    const vKey = e.vendorName ? vendorKey(e.vendorName) : ''
    const v = tag.vendors.get(vKey) ?? { label: e.vendorName ?? null, total: 0 }
    v.total += e.amount
    tag.vendors.set(vKey, v)
  }
  const tagNodes = [...tags.entries()].map(([key, tag]) =>
    node(
      key,
      'tag',
      tag.label,
      tag.total,
      byTotalDesc(
        [...tag.vendors.entries()].map(([vKey, v]) =>
          vKey === ''
            ? node('__uncat', 'uncategorized', null, v.total)
            : node(vKey, 'vendor', v.label, v.total),
        ),
      ),
    ),
  )

  const children = byTotalDesc([
    ...groupNodes,
    ...tagNodes,
    ...(leftover > 0 ? [node('__uncat', 'uncategorized', null, leftover)] : []),
  ])
  return node('root', 'root', null, children.reduce((s, c) => s + c.total, 0), children)
}

// ── Grocery list ────────────────────────────────────────────────────

export interface GroceryRow {
  ingredient: Ingredient
  usagePerDay: number
  daysLeft: number // Infinity when there's stock but no usage data
  suggestedQty: number
}

/**
 * "Generate grocery list": theoretical stock vs the usage rate implied
 * by dishes sold in the last `usageWindow` days. Suggests enough of
 * each ingredient to cover `coverDays` of service. A reference list to
 * walk into negotiations with — not a purchase order.
 */
export function groceryList(
  ingredients: Ingredient[],
  menuItems: MenuItem[],
  revenue: RevenueEntry[],
  coverDays = 7,
  usageWindow = 14,
): GroceryRow[] {
  const cutoff = new Date(Date.now() - usageWindow * DAY_MS).toISOString().slice(0, 10)
  // Accumulate raw usage entries (sub-recipes expand); converted
  // per-ingredient below — recipe lines may be authored in a different
  // compatible unit than the stock.
  const menuMap = new Map(menuItems.map((m) => [m.id, m]))
  const used = new Map<string, { qty: number; unit?: Unit }[]>()
  for (const r of revenue) {
    if (r.date < cutoff) continue
    for (const [ingredientId, entries] of expandUsage(r.itemsSold, menuMap)) {
      used.set(ingredientId, [...(used.get(ingredientId) ?? []), ...entries])
    }
  }

  const rows: GroceryRow[] = []
  for (const ing of ingredients) {
    const totalUsed = (used.get(ing.id) ?? []).reduce(
      (s, e) => s + (qtyInStockUnit(e, ing) ?? 0),
      0,
    )
    const usagePerDay = totalUsed / usageWindow
    const stock = Math.max(0, ing.theoreticalQty)
    const daysLeft = usagePerDay > 0 ? stock / usagePerDay : Infinity
    // Needs buying if it won't cover the window — or it's flat out.
    if (usagePerDay > 0 && daysLeft < coverDays) {
      rows.push({
        ingredient: ing,
        usagePerDay,
        daysLeft,
        suggestedQty: Math.max(0.5, +(usagePerDay * coverDays - stock).toFixed(1)),
      })
    } else if (usagePerDay === 0 && ing.theoreticalQty <= 0 && ing.lastUnitPrice != null) {
      // Out of stock with no sales signal — surface it, let the chef decide.
      rows.push({ ingredient: ing, usagePerDay: 0, daysLeft: 0, suggestedQty: 0 })
    }
  }
  return rows.sort((a, b) => a.daysLeft - b.daysLeft)
}
