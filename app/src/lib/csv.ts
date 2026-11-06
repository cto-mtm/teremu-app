/**
 * Sales-CSV parsing (PulsePage import: `date,amount` per line). Pure, so
 * it stays importable in Node/tests like domain.ts.
 *
 * Real exports come in two dialects: "2026-05-01,1234.56" (US) and
 * "2026-05-01;1.234,56" (Spain/EU — semicolon, comma decimals, dot
 * thousands). The delimiter is detected once per file and quoted fields
 * are honored, so a comma decimal never splits a column.
 */

import { DECIMAL_POINT_CURRENCIES, type DateOrder, type Delimiter } from '@teremu/shared'

// The generic primitives (quoted-field split, amount and date reading) live
// in @teremu/shared (shared/src/csv.ts): the bank statement parser reads
// exports by the same rules.
export { parseAmount, parseDate, splitCsvLine, type DateOrder, type Delimiter } from '@teremu/shared'

/** Semicolon or tab if the file uses them anywhere, else comma. */
export function detectDelimiter(text: string): Delimiter {
  if (text.includes(';')) return ';'
  if (text.includes('\t')) return '\t'
  return ','
}

/** The date order a UI language implies ("en" → 5/1/2026 → MDY) — the
 * fallback when the restaurant has no country profile yet. */
export function dateOrderFor(locale: string): DateOrder {
  const order = new Intl.DateTimeFormat(locale).formatToParts(new Date(2000, 10, 22)).map((p) => p.type)
  return order.indexOf('month') < order.indexOf('day') ? 'MDY' : 'DMY'
}

/** The decimal mark of a UI language ("es" → ",", "en" → ".") — for what a person types. */
export function decimalMarkFor(locale: string): ',' | '.' {
  const part = new Intl.NumberFormat(locale).formatToParts(1.1).find((p) => p.type === 'decimal')
  return part?.value === ',' ? ',' : '.'
}

/** The decimal mark a currency's documents use ("USD" → ".", "EUR" → ",") —
 * for exports and paper, which follow the money, not the reader. */
export function decimalMarkForCurrency(currency: string | null | undefined): ',' | '.' {
  return currency && (DECIMAL_POINT_CURRENCIES as ReadonlySet<string>).has(currency) ? '.' : ','
}

/**
 * The amount column of a split line. A comma-delimited file with an
 * unquoted comma decimal ("2026-05-01,1234,56") arrives as three fields;
 * a lone 1–2 digit tail can only be cents, so it is rejoined.
 */
export function amountField(fields: string[], delimiter: Delimiter): string {
  if (delimiter === ',' && fields.length === 3 && /^\d{1,2}$/.test(fields[2])) {
    return `${fields[1]},${fields[2]}`
  }
  return fields[1] ?? ''
}
