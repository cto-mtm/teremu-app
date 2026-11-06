/**
 * Bytes → text for statement files. Banks write UTF-8 (often with a BOM)
 * or a Windows code page: Norma 43 is Latin-1 by specification, Spanish
 * CSV / HTML ".xls" exports are usually Windows-1252 (a superset of
 * Latin-1 for every printable character). A file that is not valid UTF-8
 * is read as Windows-1252.
 */
export function decodeText(bytes: Uint8Array): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/** Integer minor units from a run of digits with two implied decimals. */
export const impliedCents = (digits: string): number => Number(digits.replace(/\D/g, "") || "0");

/** A decimal amount (12.3) → integer minor units (1230), rounding float noise away. */
export const toMinor = (amount: number): number => Math.round(amount * 100);
