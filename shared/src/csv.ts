/**
 * Delimited-text, amount and date primitives shared by every importer that
 * reads a spreadsheet export: the Pulse sales CSV (app/src/lib/csv.ts,
 * which re-exports these) and the bank statement CSV / Excel parser
 * (bank/csv.ts, docs/bank-feeds.md). Pure, no I/O.
 */

export type Delimiter = "," | ";" | "\t";

/** One line into fields; "a,b" inside double quotes stays one field. */
export function splitCsvLine(line: string, delimiter: Delimiter): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        field += '"'; // "" inside quotes is a literal quote
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (ch === delimiter && !quoted) {
      fields.push(field.trim());
      field = "";
    } else {
      field += ch;
    }
  }
  fields.push(field.trim());
  return fields;
}

/**
 * "1.234,56" / "1,234.56" / "1234,56 €" / "$1,234" → a number, or NaN.
 * With both separators present the LAST one is the decimal mark. With
 * only one kind: repeated = grouping ("1.234.567"); single and NOT
 * followed by exactly 3 digits = decimal ("1234,5"). What's left —
 * "1,234" / "1.234" — is genuinely ambiguous, and is read in the given
 * convention (`decimal`): for an export, the money's convention
 * (`decimalMarkForCurrency` in the app); for something a person types,
 * the UI language (`decimalMarkFor`).
 */
export function parseAmount(raw: string, decimal: "," | "."): number {
  const s = raw.replace(/[^\d.,-]/g, ""); // currency symbols, spaces, NBSP
  if (!/\d/.test(s)) return NaN;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  let mark: "," | "." | null;
  if (lastDot >= 0 && lastComma >= 0) mark = lastDot > lastComma ? "." : ",";
  else if (lastDot < 0 && lastComma < 0) mark = null;
  else {
    const sep = lastDot >= 0 ? "." : ",";
    const parts = s.split(sep);
    // Grouping always comes in threes, so a single separator followed by
    // anything but exactly 3 digits is a decimal mark in any language.
    if (parts.length > 2) mark = null;
    else if (parts[1].length !== 3) mark = sep;
    else mark = sep === decimal ? sep : null;
  }
  if (mark === null) return Number(s.replace(/[.,]/g, ""));
  const grouping = mark === "," ? /\./g : /,/g;
  return Number(s.replace(grouping, "").replace(",", "."));
}

/** How numeric dates are written: day first (Spain, most of the world) or
 * month first (the US). The restaurant's country pack says which
 * (`countryProfile.dateOrder`, docs/us-market-readiness.md B2); without a
 * profile, the app's `dateOrderFor(locale)` guesses from the UI language. */
export type DateOrder = "DMY" | "MDY";

/**
 * A date → "YYYY-MM-DD", or null. ISO always works; otherwise the given
 * order decides — "01/05/2026" is 1 May for a Spanish restaurant and
 * January 5 for a US one, exactly as that export wrote it — the COUNTRY's
 * convention, not the UI language's: a Spanish-speaking owner in Texas
 * exports MM/DD. Separators / - . and two-digit years (→ 20xx).
 */
export function parseDate(raw: string, order: DateOrder): string | null {
  const s = raw.trim();
  let y: number, m: number, d: number;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  } else {
    const parts = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
    if (!parts) return null;
    const [a, b] = [Number(parts[1]), Number(parts[2])];
    [d, m] = order === "MDY" ? [b, a] : [a, b];
    y = parts[3].length === 2 ? 2000 + Number(parts[3]) : Number(parts[3]);
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  // Rejects 31/02 and month 13 instead of silently rolling over.
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}
