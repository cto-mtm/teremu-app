/**
 * Tax ids — the CIF / NIF a Spanish factura prints next to each party,
 * a US vendor's EIN, a Venezuelan RIF (docs/client-feedback-2026-11-plan.md
 * items 4 and 8). Country-agnostic on purpose: what a well-formed id looks
 * like is the country pack's `taxIdPattern` (firebase/functions/src/
 * countries/), shipped to the app as data on `countryProfile`. Used by the
 * OCR backstop (is this the restaurant's own id?), approval (first wins,
 * a different one is a conflict) and the vendor page.
 */

/** Longest tax id we store; anything longer is not one. */
export const TAX_ID_MAX = 32;

/** The comparable form: upper case, letters and digits only ("b-12.345.678" → "B12345678"). */
export function normalizeTaxId(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

/**
 * The same id, ignoring punctuation, case and a leading two-letter VAT
 * country prefix: Stripe and EU VAT forms write "ESB12345678" for the
 * "B-12345678" printed on a factura. Ids shorter than 5 characters never
 * match — too short to identify anyone.
 */
export function sameTaxId(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = normalizeTaxId(a);
  const y = normalizeTaxId(b);
  if (x.length < 5 || y.length < 5) return false;
  if (x === y) return true;
  const [long, short] = x.length > y.length ? [x, y] : [y, x];
  return long.length === short.length + 2 && /^[A-Z]{2}$/.test(long.slice(0, 2)) && long.endsWith(short);
}

/**
 * Light format check: does the id match the pack's pattern (a regex source
 * over the normalized form)? Only ever drives a "looks wrong" hint — a
 * value that fails is still stored and shown. No pattern (a market without
 * a pack) or an empty value is never flagged.
 */
export function taxIdLooksValid(value: string | null | undefined, pattern: string | null | undefined): boolean {
  const v = normalizeTaxId(value);
  if (!pattern || !v) return true;
  try {
    return new RegExp(pattern).test(v);
  } catch {
    return true;
  }
}

/**
 * A tax id as a model reported it, cleaned: trimmed, inner whitespace
 * collapsed; null when it cannot be one (no digit, too short, too long).
 * Model output only — what a person types is kept as typed.
 */
export function taxIdFromModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\s+/g, " ");
  const n = normalizeTaxId(trimmed);
  if (trimmed.length > TAX_ID_MAX || n.length < 5 || !/\d/.test(n)) return null;
  return trimmed;
}
