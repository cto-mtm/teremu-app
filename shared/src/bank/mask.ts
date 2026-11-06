import { DESCRIPTION_MAX } from "./types.js";

/**
 * Minimum data, applied in the parser before anything leaves the device
 * (docs/bank-feeds.md §Privacy): IBANs and card / account numbers in a
 * description are masked to their last 4, payroll movements keep no
 * person's name, text is collapsed and capped. The server runs the same
 * functions again on what it receives.
 */

const BULLETS = "••••";

// An IBAN: country, check digits, then 4-character groups (spaces optional)
// that each carry a digit — so the word after it ("… 1332 PAGO") is not eaten.
const IBAN = /\b([A-Z]{2}\d{2})((?: ?(?=[A-Z]{0,3}\d)[A-Z0-9]{4}){2,7}(?: ?(?=[A-Z]{0,2}\d)[A-Z0-9]{1,3}(?![A-Z0-9]))?)/g;
// A card or account number: 12+ digits, single spaces or dashes allowed.
const LONG_NUMBER = /\b\d(?:[ -]?\d){11,}\b/g;

const tail4 = (s: string): string => s.replace(/[^A-Z0-9]/gi, "").slice(-4);

/** IBANs → "ES12 •••• 1234", long digit runs → "•••• 1234". */
export function maskNumbers(text: string): string {
  return text
    .replace(IBAN, (_m, head: string, body: string) => `${head} ${BULLETS} ${tail4(body)}`)
    .replace(LONG_NUMBER, (m) => `${BULLETS} ${tail4(m)}`);
}

/** Control characters out, whitespace collapsed, capped. */
export function cleanText(text: string, max = DESCRIPTION_MAX): string {
  return text
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** A description as stored: masked, collapsed, capped. */
export const cleanDescription = (text: string): string => cleanText(maskNumbers(cleanText(text, 1000)));

const PAYROLL = /\b(N[OÓ]MINAS?|PAYROLL|SALARY|SALARIO|SUELDOS?|HABERES)\b/i;
// Payees that are institutions or payroll processors, never a person: the
// rules of Phase 1c recognise them (TGSS → explained by Staff, …).
const PAYROLL_INSTITUTION = /\b(TGSS|SEGURIDAD SOCIAL|TESORER[IÍ]A GENERAL|SEG\.? ?SOCIAL|AEAT|AGENCIA TRIBUTARIA|ADP|GUSTO|PAYCHEX)\b/i;

/** Whether a description names a payroll movement. */
export const isPayrollText = (text: string): boolean => PAYROLL.test(text);

/**
 * A payroll movement's description with every name taken out: only the
 * institution or processor it went to ("TGSS", "ADP"), else the payroll
 * keyword itself ("NOMINA"). Individual salary transfers name employees,
 * and Teremu keeps no per-employee data (docs/security.md).
 */
export function payrollDescription(text: string): string {
  const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase();
  const inst = PAYROLL_INSTITUTION.exec(text);
  if (inst) return fold(inst[1]);
  const kw = PAYROLL.exec(text);
  return kw ? fold(kw[1]) : "NOMINA";
}

// A SEPA creditor identifier: country, 2 check digits, a 3-character
// business code, then the national id (a Spanish one is the creditor's NIF).
const CREDITOR_AFTER_LABEL = /(?:ID\.?\s*ACREEDOR|IDENTIFICADOR\s+(?:DEL\s+)?ACREEDOR|ACREEDOR|CREDITOR\s*ID|CREDITOR)[\s.:]*([A-Z]{2}\d{2}[A-Z0-9]{3}[A-Z0-9]{5,28})\b/i;
// Unlabelled: only the Spanish shape, ES + check + business code + a NIF/CIF.
const CREDITOR_ES = /\bES\d{2}[A-Z0-9]{3}(?:[A-HJ-NP-SUVW]\d{7}[0-9A-J]|\d{8}[A-Z])\b/;

/** The creditor id a direct-debit description carries, upper-cased. */
export function mineCreditorId(text: string): string | undefined {
  const m = CREDITOR_AFTER_LABEL.exec(text) ?? CREDITOR_ES.exec(text);
  if (!m) return undefined;
  return (m[1] ?? m[0]).toUpperCase();
}

const REFERENCE = /\b(?:FRA|FACT|FACTURA|FACTURAS|INVOICE|INV|N[º°O]?\s*FRA)\b\.?\s*(?:N[º°O]\.?|NUM\.?|#)?\s*[:.]?\s*((?=[A-Z0-9/\-.]{0,25}\d)[A-Z0-9][A-Z0-9/\-.]{1,24}[A-Z0-9])/i;

/** An invoice number a movement's text names ("FRA 2026/318", "INV #4471"). */
export function mineReference(text: string): string | undefined {
  const m = REFERENCE.exec(text);
  return m ? m[1].replace(/[.\-/]+$/, "").toUpperCase() : undefined;
}

// ── Account numbers (used once, transiently, for the fingerprint) ──

const CCC_WEIGHTS = [1, 2, 4, 8, 5, 10, 9, 7, 3, 6];
function cccDigit(ten: string): number {
  let sum = 0;
  for (let i = 0; i < 10; i += 1) sum += Number(ten[i]) * CCC_WEIGHTS[i];
  const d = 11 - (sum % 11);
  return d === 11 ? 0 : d === 10 ? 1 : d;
}

/** The two control digits of a Spanish CCC from bank, branch and account. */
export function cccControlDigits(bank: string, branch: string, account: string): string {
  return `${cccDigit(`00${bank}${branch}`)}${cccDigit(account)}`;
}

function mod97(digits: string): number {
  let rest = 0;
  for (const ch of digits) rest = (rest * 10 + Number(ch)) % 97;
  return rest;
}

/** IBAN from a country code and its BBAN (ISO 13616 check digits). */
export function ibanOf(country: string, bban: string): string {
  const upper = (country + "00").toUpperCase();
  const numeric = (bban + upper)
    .toUpperCase()
    .split("")
    .map((c) => (/[A-Z]/.test(c) ? String(c.charCodeAt(0) - 55) : c))
    .join("");
  const check = String(98 - mod97(numeric)).padStart(2, "0");
  return `${country.toUpperCase()}${check}${bban.toUpperCase()}`;
}

/** Whether an IBAN's check digits are right. */
export function validIban(iban: string): boolean {
  const s = iban.replace(/\s/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(s)) return false;
  return ibanOf(s.slice(0, 2), s.slice(4)) === s;
}

/**
 * One spelling per account, whatever the file wrote: a 20-digit Spanish
 * CCC becomes its IBAN, so a Norma 43 (bank + branch + account) and an
 * OFX or CSV header (IBAN) of the same account fingerprint alike.
 */
export function normalizeAccountNumber(raw: string): string {
  const s = raw.replace(/[\s-]/g, "").toUpperCase();
  if (/^\d{20}$/.test(s)) return ibanOf("ES", s);
  return s;
}

/** The last 4 characters of an account number. */
export const last4Of = (raw: string): string => tail4(raw.toUpperCase());
