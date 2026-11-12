import { logger } from "firebase-functions/v2";
import { z } from "zod";
import { chatCompletion, llmEnabled, parseModelJson, type LlmBackend } from "./llm.js";
import {
  categorySchema,
  currencySchema,
  DECIMAL_POINT_CURRENCIES,
  DEFAULT_CURRENCY,
  docTypeSchema,
  foldName,
  normalizeName,
  pairSubcategory,
  sameTaxId,
  SUBCATEGORIES,
  subcategorySchema,
  taxIdFromModel,
  taxKindSchema,
  unitSchema,
  vendorKey,
  type Category,
  type Currency,
  type DocType,
  type LineItem,
  type TaxLine,
  type Unit,
} from "./models.js";
import type { CountryPack } from "./countries/types.js";
import { blockForLines, completeTaxBlock, hasTaxBlock } from "./taxes.js";
import { looksLikeBankStatementText, PAYSLIP_PERIOD, payslipAmount, payslipWarnings, periodEnd, todayIn, type PayslipFigures } from "@teremu/shared";

// "meat: beef|pork|lamb|cured_meats; poultry: chicken|…" — the taxonomy
// rendered for the prompt straight from the shared vocabulary, so the
// model can never be offered a pairing the schema would reject.
const SUBCATEGORY_GUIDE = Object.entries(SUBCATEGORIES)
  .filter(([, subs]) => subs.length > 0)
  .map(([cat, subs]) => `${cat}: ${subs.join("|")}`)
  .join("; ");

const EXTRACTION_PROMPT = `You are an expert at reading the documents a restaurant is billed with (vendor invoices, delivery notes, receipts, rent and utility bills) and its payroll documents (payslips, payroll summaries), including crumpled, handwritten, or poorly printed ones.

FIRST classify the image, THEN extract. Reply with ONLY a JSON object (no markdown fences, no commentary) in exactly this shape:

{
  "kind": "one of: receipt (any document that bills or charges the business: a purchase receipt, vendor invoice or delivery note, and also rent receipts, utility and fuel bills, professional fees, subscriptions, and payroll documents — payslips and payroll summaries), bank_statement (the restaurant's own BANK or CARD ACCOUNT statement: extracto bancario / extracto de cuenta / movimientos / account statement — the bank's list of money in and out with balances; NOT a vendor's statement of account), other (anything that is not such a document: people, food photos, menus, screenshots, blank pages)",
  "title": "the document's own heading as printed (e.g. FACTURA, Factura simplificada, ALBARÁN, Albarán valorado, Nota de entrega, Invoice, Packing slip, Delivery note, Abono), or null",
  "docType": "one of: invoice (factura / bill / ticket / receipt — the vendor charging money), delivery_note (albarán / packing slip / nota de entrega / delivery note — goods handed over, to be billed later; an albarán VALORADO shows prices and is STILL a delivery note), credit_memo (abono / factura rectificativa / credit note / credit memo / return — the vendor crediting money back; report its quantities and amounts as POSITIVE numbers), payslip (nómina / recibo de salarios / recibo de nómina / payslip / pay stub / earnings statement, or a payroll SUMMARY covering every employee: resumen de nóminas, the gestoría's monthly payroll sheet, a payroll register / payroll journal)",
  "confidence": 0.9,
  "vendor": "vendor or supplier business name, or null",
  "vendorTaxId": "the SELLER's tax id exactly as printed (CIF / NIF / NIE / VAT number / EIN / RIF), or null",
  "buyer": "the BUYER / customer business name the document is billed or delivered to, or null",
  "buyerTaxId": "the BUYER's tax id exactly as printed, or null",
  "date": "invoice date written as YYYY-MM-DD whatever order the page prints it in, or null",
  "currency": "ISO 4217 code of the currency the LINE prices are printed in (USD, EUR, VES, MXN, GBP, CAD), or null if it cannot be determined",
  "printedFxRate": null,
  "lineItems": [
    { "name": "clean product name", "match": "EXACT name from KNOWN INGREDIENTS if it is the same product, else null", "qty": 1.0, "unit": "one of: kg, g, L, ml, lb, oz, gal, qt, pt, floz, each, dozen, case, box, bunch, pack, can", "unitPrice": 0.00, "total": 0.00, "category": "one of: produce, meat, poultry, seafood, dairy, bakery, dry, beverage, alcohol, cleaning, other", "subcategory": "the specific type within the category, or null", "packQty": null, "packUnit": null, "taxRate": null }
  ],
  "subtotal": 0.00,
  "discount": null,
  "taxes": [ { "rate": 10, "base": 0.00, "amount": 0.00, "kind": "one of: vat, sales, surcharge, withholding, other" } ],
  "linePricesIncludeTax": false,
  "total": 0.00,
  "payslip": null
}

Rules:
- If "kind" is "other" or "bank_statement", set lineItems to [] and everything else to null — do NOT invent data (a bank statement is read by its own reader).
- PAYSLIPS ("docType" "payslip"): report FIGURES ONLY, in "payslip": { "period": "the month the pay covers as YYYY-MM", "employeeCount": the number of employees the document covers (a summary sheet prints it; 1 for a single payslip; null if unclear), "gross": total gross pay (total devengado / gross pay / gross earnings), "netPaid": total net paid to the employees (líquido a percibir / líquido total / net pay), "employerCost": gross pay PLUS the employer's own social security or payroll taxes (coste empresa / total coste empresa / coste total; on a US register: gross + employer taxes such as employer FICA, FUTA, SUTA) — null when the document does not print or add up to it }. A summary sheet's TOTAL row, never one employee's row. Set "lineItems" to [], "taxes" to [], "vendor", "vendorTaxId", "buyer" and "buyerTaxId" to null, "subtotal" and "discount" to null, and "total" to the employer cost (else the gross). NEVER copy any person's name, employee number, NIF / NIE / DNI / SSN, social security number, IBAN or bank account, address or any other personal detail anywhere in the reply — not in "title" either (write just "Nómina" / "Payslip"). For every other document "payslip" is null.
- "vendorTaxId" / "buyerTaxId": copy each party's tax id from that party's own block (letters, digits and dashes as printed); null when the document prints none for that party. Never copy one party's id into the other's field.
- "confidence" is how sure you are about the classification AND the extraction overall (0 to 1).
- "docType" follows what the document CALLS itself, not whether it shows prices: a vendor on monthly billing delivers on priced albaranes for weeks and sends one factura at month end, and that factura is the only one that charges. Copy the heading into "title"; still extract every line and price an albarán prints. A document with no invoice heading that labels its number as a delivery-note number (a field label, or the header of the number column) is a delivery note too, even with till totals (TOTAL / CASH / CHANGE) printed; a heading that names both a delivery note and an invoice is an invoice.
- "vendor" is the SELLER who issued the document — never the buyer/customer it is billed or delivered to. Invoices usually show both parties: the buyer appears in a cliente / bill to / deliver to box. When a BUYER name is provided below, that business (or close variants of it) is the customer, NOT the vendor. If the only business name you can read is the buyer's, set "vendor" to null. Size and position of the type do not decide: the buyer is often printed larger than the seller. The seller is the party whose tax id and address appear in the header or footer together with the document number and series.
- Normalize product names (e.g. "TOM RMA 25#" -> "Roma Tomatoes").
- "match": when a KNOWN INGREDIENTS list is provided below and a line is the same product (any spelling/abbreviation/language), copy that list entry EXACTLY into "match". Otherwise null. Never invent names not on the list.
- For case/box/pack/can/bunch lines, extract the contents of ONE container when printed, as COUNT/SIZE: "CASE 24x400g" -> "packQty": 9.6, "packUnit": "kg"; "4/5 LB" (4 bags of 5 lb) -> "packQty": 20, "packUnit": "lb"; "12/32 OZ" -> "packQty": 24, "packUnit": "lb"; "6/#10 CAN" (six #10 cans) -> "unit": "case", "packQty": 6, "packUnit": "each". Use null when not printed.
- Catch-weight lines are billed by weight ("1 CS  38.6 LB @ 3.29/LB"): qty is the billed weight (38.6), unit "lb", unitPrice the per-lb price.
- If a line shows only a total, estimate unitPrice = total / qty.
- Units: "ea", "pc", "pcs" -> "each"; "cs", "ca", "ct" -> "case"; "pk", "bg", "bag" -> "pack"; "bx" -> "box"; "dz", "doz" -> "dozen"; "cn" -> "can". A number followed by "#" is pounds ("25#" = 25 lb); "#10" / "#5" / "#300" next to "CAN" or after a slash is a CAN SIZE, never a weight.
- A credit memo lists what was returned or credited: positive numbers, docType "credit_memo". A line with a NEGATIVE amount on an ordinary invoice (a discount, a returned item) is not a product line: leave it out of lineItems and add its amount, as a POSITIVE number, to "discount"; the printed total already reflects it.
- "subcategory" must come from ITS OWN category's list (or be null when unsure): ${SUBCATEGORY_GUIDE}.
- Skip non-product lines (tax, delivery, deposits): they are not lineItems, and the printed grand total already includes them.
- The TOTALS BLOCK: copy what the document prints between the lines and the grand total. "subtotal" is the net amount AFTER any document discount and BEFORE tax (base imponible / subtotal / net amount); "taxes" has one entry per printed tax row — "rate" in percent as printed (10 for 10 %), "base" the taxable amount that row applies to (null if not printed), "amount" the tax, "kind": vat (VAT / IVA), sales (US sales tax), surcharge (a tax added on top: recargo de equivalencia, IGTF), withholding (a tax the buyer keeps back, e.g. retención IRPF — its amount POSITIVE, it is subtracted from the total), other (a fee or deposit printed between the subtotal and the total; rate null). Never invent a rate: copy only rates the document prints; "taxes" is [] when no tax is printed. The rule to check: "subtotal" + the taxes (withholdings subtracted) = "total" within 0.5 %. When only one of subtotal and total is printed, derive the other from the taxes; when no tax is printed, "subtotal" equals "total".
- "discount": a discount printed on the WHOLE document (discount, descuento, dto., rappel, pronto pago, a coupon) as a POSITIVE amount, or null. A discount already applied inside one line's own amount is not a document discount.
- "linePricesIncludeTax": true when the line amounts already include tax (tickets, supermarket and cash-and-carry receipts, "IVA incluido", "tax included": the lines add up to the total, not to the subtotal); false when tax is added below the lines.
- A line's "taxRate" is the rate printed ON that line (a tax-rate column, or a rate code resolved through the document's own legend), in percent; null when the line prints none. Never guess it from the product.
- A bill for a service rather than goods (a rent receipt, electricity, gas, water, fuel, phone, accounting / legal fees, software or subscriptions) still has lines: one per charged concept or service as printed (e.g. "Rent", "Energy used", "Monthly bookkeeping"), its amount before tax, "qty": 1, "unit": "each", "category": "other". Tax and tax withholding are not lines. Never return an empty lineItems for a document that charges money.
- Copy the printed grand total into "total" exactly as printed — do NOT recompute it from the lines, and ignore handwritten notes and sums. Only when NO grand total is printed anywhere — the document stops at a pre-tax base (a base or subtotal with no tax line and no grand total) — report that base as "total"; never add tax that is not printed. When a "Total" is printed, it wins over every base or subtotal.
- Numbers: write every quantity and amount as a plain JSON number with "." as the decimal point and NO thousands separators. Work out the document's own convention first: many documents print "9.312,00", where "." groups thousands and "," is the decimal — that is 9312.00, never 9.312. Money totals never have more than 2 decimals.
- "currency" is the currency the LINE prices are printed in; report every amount in that one currency. If the document ALSO prints an exchange rate ("tasa", "tipo de cambio", "T/C", "exchange rate") — typically next to a grand total shown in a second currency — copy that rate as a plain number into "printedFxRate" and still report "total" in the line currency. Otherwise "printedFxRate" is null.
- Never write a " character inside a value: spell inches as "in" ("12 in", not 12") and drop quotes around brand names.
- If the image is a purchase document but too blurry/dark to read, reply {"error": "unreadable"}.`;

export interface OcrResult {
  vendor: string | null;
  /** The seller's tax id as printed; never one read beside the restaurant (resolveVendor). */
  vendorTaxId?: string | null;
  /** The restaurant's own tax id as this document printed it (the buyer's
   * block — resolveVendor), or null. The pipeline remembers it on the
   * restaurant (`buyerTaxIds`) so it is never taken for a vendor's. */
  buyerTaxId?: string | null;
  /** Extraction-stage warning codes ("vendor_unsure"), merged with the
   * validation stage's by invoicePatchFromOcr. */
  warnings?: string[];
  date: string | null;
  docType: DocType;
  lineItems: LineItem[];
  total: number;
  confidence: number;
  /** Document currency. A code = read from the page; null = the model
   * could not tell (Triage gets a `currency_assumed` warning); undefined
   * = not reported at all (a reply that predates the field). */
  currency?: Currency | null;
  /** Exchange rate the document itself prints, if any. */
  printedFxRate: number | null;
  /** The printed totals block (docs/client-feedback-2026-11-plan.md #7) —
   * present only when the document prints one (subtotal or a tax row).
   * `total` stays the printed GROSS figure. */
  subtotal?: number | null;
  discount?: number | null;
  taxes?: TaxLine[];
  linePricesIncludeTax?: boolean;
  /** docType "payslip" only (#16): the figures — and nothing else about
   * the people on it. Such a result has no lines, no vendor, no taxes. */
  payslip?: PayslipFigures;
  unreadable?: boolean;
  notDocument?: boolean;
  /** The classifier read the restaurant's own bank statement: the
   * pipeline refunds the scan and hands it to bank/statements.ts. */
  bankStatement?: boolean;
}

/** Everything about the restaurant the extraction is allowed to know. */
export interface ExtractionContext {
  /** Catalog names, plus each ingredient's alias keys as extra strings
   * (same flat list — the prompt format never changes). */
  knownIngredients?: string[];
  /** Alias key → canonical ingredient name, so a `match` on an alias
   * renames the line to the ingredient it belongs to. */
  aliasNames?: Record<string, string>;
  /** Catalog name → its category: a `match` whose category clashes with
   * the line's own is refused (a "Haas Avocados" line, read as produce,
   * never lands on the pantry's "Harina"). */
  knownCategories?: Record<string, Category>;
  restaurantName?: string | null;
  /** The restaurant's base currency — a hint line, never an override. */
  baseCurrency?: Currency;
  /** The restaurant's country pack: OCR hints, tax-line names, aliases. */
  pack?: CountryPack;
  /** The owner said this document is NOT a bank statement ("read it as an
   * invoice" in Triage): never routed to the statement reader again. */
  notBankStatement?: boolean;
  /** The restaurant's IANA zone — "today" for a document with no date (A4). */
  timezone?: string | null;
}

// ── Zod schema for the (untrusted) model output ─────────────────────
// VLM output is best-effort JSON: fields may be missing, numbers may
// arrive as strings, units may be off-list. coerce + catch absorb all
// of that so a sloppy model reply degrades gracefully instead of
// failing the invoice.
/**
 * A number the model sent as a STRING in the document's own convention
 * ("9.312,00", "1,234.56", "12,5"): when both separators appear the last
 * one is the decimal; a separator repeated is grouping; a lone one is the
 * decimal. Real JSON numbers pass through — their misreads are the
 * arithmetic stage's job (pipeline.ts repairThousands).
 */
export function looseNumber(value: unknown, opts: NumberConvention = {}): unknown {
  if (typeof value !== "string") return value;
  let s = value.replace(/[^\d.,-]/g, "");
  const dot = s.lastIndexOf(".");
  const comma = s.lastIndexOf(",");
  if (dot >= 0 && comma >= 0) {
    const [group, decimal] = dot > comma ? [",", "."] : [".", ","];
    s = s.split(group).join("").replace(decimal, ".");
  } else {
    for (const sep of [".", ","]) {
      if (s.split(sep).length > 2) s = s.split(sep).join("");
    }
    // A lone comma before exactly three digits is ambiguous: "1,250" is
    // 1250 on a US invoice and 1.250 kg on a Spanish one. The restaurant's
    // own money convention decides (docs/us-market-readiness.md A10).
    if (opts.commaGroups && /^-?\d{1,3}(,\d{3})$/.test(s)) s = s.replace(",", "");
    else s = s.replace(",", ".");
  }
  return s;
}

/** How the restaurant writes numbers — derived from its base currency,
 * which is a money convention, not a country rule. */
export interface NumberConvention {
  /** "," groups thousands and "." is the decimal (USD, CAD, GBP, MXN). */
  commaGroups?: boolean;
}
export const conventionFor = (base: Currency | undefined): NumberConvention => ({
  commaGroups: base ? DECIMAL_POINT_CURRENCIES.has(base) : false,
});

/**
 * Deterministic unit aliases — the spellings distributors actually print
 * (docs/us-market-readiness.md A9/A10). The prompt asks for the enum, but
 * "LB", "CS" or "lbs" is the likeliest slip and would otherwise degrade
 * to "each" and put three "units" of a case into stock.
 */
const UNIT_ALIASES: Record<string, Unit> = {
  kg: "kg", kgs: "kg", kilo: "kg", kilos: "kg", kilogram: "kg", kilograms: "kg",
  g: "g", gr: "g", grs: "g", gram: "g", grams: "g", gramo: "g", gramos: "g",
  l: "L", lt: "L", ltr: "L", ltrs: "L", litre: "L", litres: "L", liter: "L", liters: "L", litro: "L", litros: "L",
  ml: "ml", mls: "ml",
  lb: "lb", lbs: "lb", pound: "lb", pounds: "lb", "#": "lb", libra: "lb", libras: "lb",
  oz: "oz", ozs: "oz", ounce: "oz", ounces: "oz", onza: "oz", onzas: "oz",
  gal: "gal", gals: "gal", gallon: "gal", gallons: "gal", galon: "gal", galones: "gal",
  qt: "qt", qts: "qt", quart: "qt", quarts: "qt",
  pt: "pt", pts: "pt", pint: "pt", pints: "pt",
  floz: "floz", "fl oz": "floz", "fl.oz": "floz", "fl. oz": "floz", "fl.oz.": "floz",
  each: "each", ea: "each", pc: "each", pcs: "each", piece: "each", pieces: "each", unit: "each", units: "each", ud: "each", uds: "each", unidad: "each", unidades: "each",
  dozen: "dozen", dz: "dozen", doz: "dozen", docena: "dozen", docenas: "dozen",
  case: "case", cases: "case", cs: "case", ca: "case", ct: "case", caja: "case", cajas: "case",
  box: "box", boxes: "box", bx: "box",
  bunch: "bunch", bunches: "bunch", bn: "bunch", manojo: "bunch", manojos: "bunch",
  pack: "pack", packs: "pack", pk: "pack", pkg: "pack", bg: "pack", bag: "pack", bags: "pack", bolsa: "pack", bolsas: "pack", paquete: "pack", paquetes: "pack",
  can: "can", cans: "can", cn: "can", lata: "can", latas: "can",
};
export function normalizeUnit(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const key = value.trim().toLowerCase().replace(/\.$/, "");
  return UNIT_ALIASES[key] ?? UNIT_ALIASES[key.replace(/\s+/g, " ")] ?? value;
}

const unitField = () => z.preprocess(normalizeUnit, unitSchema);

/** Two schema variants (comma groups or not), built once each: the number
 * convention is the restaurant's, so the pair is picked per document. */
const SCHEMAS = new Map<boolean, ReturnType<typeof buildSchemas>>();
function schemasFor(convention: NumberConvention) {
  const key = Boolean(convention.commaGroups);
  let built = SCHEMAS.get(key);
  if (!built) SCHEMAS.set(key, (built = buildSchemas({ commaGroups: key })));
  return built;
}
function buildSchemas(convention: NumberConvention) {
  const num = () => z.preprocess((v) => looseNumber(v, convention), z.coerce.number());
  // A sign on a quantity or price is a credit memo written with minus signs
  // (or a model slip): the magnitude is what the line means. The TOTAL keeps
  // its sign through parsing because sanitize() uses it to drop a discount
  // line from an ordinary invoice.
  const magnitude = () => num().transform((n) => Math.abs(n));
  const line = z.object({
    name: z.string().catch(""),
    match: z.string().nullable().catch(null),
    qty: magnitude().pipe(z.number().positive()).catch(1),
    unit: unitField().catch("each"),
    unitPrice: magnitude().pipe(z.number().min(0)).catch(0),
    total: num().catch(0),
    category: categorySchema.catch("other"),
    subcategory: subcategorySchema.nullable().catch(null),
    packQty: num().pipe(z.number().positive()).nullable().catch(null),
    packUnit: unitField().nullable().catch(null),
    taxRate: num().pipe(z.number().min(0).max(100)).nullable().catch(null),
  });
  // A totals-block row (docs/client-feedback-2026-11-plan.md #7). Rates
  // are percent points; completeTaxBlock (taxes.ts) repairs a fraction.
  const tax = z.object({
    rate: num().pipe(z.number().min(0).max(100)).nullable().catch(null),
    base: magnitude().nullable().catch(null),
    amount: magnitude().catch(0),
    kind: taxKindSchema.catch("vat"),
  });
  const response = z.object({
    error: z.string().optional().catch(undefined),
    kind: z.enum(["receipt", "bank_statement", "other"]).catch("receipt"),
    title: z.string().nullable().optional().catch(null),
    docType: docTypeSchema.catch("invoice"),
    confidence: z.coerce.number().min(0).max(1).catch(0.5),
    vendor: z.string().min(1).nullable().catch(null),
    // Required on the wire (so a constrained model always answers them),
    // yet a reply recorded before these fields existed reads as "not
    // printed": the preprocess turns a missing key into null.
    vendorTaxId: z.preprocess(taxIdFromModel, z.string().nullable()).catch(null),
    buyer: z.string().min(1).nullable().catch(null),
    buyerTaxId: z.preprocess(taxIdFromModel, z.string().nullable()).catch(null),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().catch(null),
    // Three states on purpose (see OcrResult.currency): an off-vocabulary
    // code degrades to "not reported", never to "assumed".
    currency: currencySchema.nullable().optional().catch(undefined),
    printedFxRate: num().pipe(z.number().positive()).nullable().optional().catch(null),
    lineItems: z.array(line).catch([]),
    // The totals block. Required on the wire like the tax ids; a reply
    // recorded before it existed reads as "no block printed".
    subtotal: magnitude().nullable().catch(null),
    discount: magnitude().nullable().catch(null),
    taxes: z.array(tax).catch([]),
    linePricesIncludeTax: z.boolean().catch(false),
    // A credit memo's printed total may carry a sign; the magnitude is stored.
    total: num().transform((n) => Math.abs(n)).catch(0),
    // A payslip's figures (#16). Required on the wire like the tax ids; a
    // reply recorded before it existed (or any non-payslip) reads as null.
    payslip: z
      .object({
        period: z.preprocess(periodFromModel, z.string().regex(PAYSLIP_PERIOD).nullable()).catch(null),
        employeeCount: num().pipe(z.number().int().min(0).max(100_000)).nullable().catch(null),
        gross: magnitude().nullable().catch(null),
        netPaid: magnitude().nullable().catch(null),
        employerCost: magnitude().nullable().catch(null),
      })
      .nullable()
      .catch(null),
  });
  return { line, response };
}
type OcrResponse = z.infer<ReturnType<typeof buildSchemas>["response"]>;

/** "2026-10", "2026-10-31", "10/2026", "10-2026" → "2026-10"; anything
 * else → null (the reviewer types it). */
export function periodFromModel(value: unknown): unknown {
  if (value == null) return null;
  if (typeof value !== "string") return value;
  const v = value.trim();
  let m = v.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?$/);
  if (m) return `${m[1]}-${m[2].padStart(2, "0")}`;
  m = v.match(/^(\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[2]}-${m[1].padStart(2, "0")}`;
  return null;
}

/**
 * Country-pack aliases ("Bs.D" → "VES") applied to the RAW reply before
 * the schema sees it — the model was told to answer in ISO codes, but a
 * local spelling is the likeliest slip and the schema would otherwise
 * drop it to "not reported".
 */
function applyCurrencyAliases(raw: unknown, aliases: Record<string, Currency> | undefined): unknown {
  if (!raw || typeof raw !== "object" || !("currency" in raw)) return raw;
  const value = (raw as { currency: unknown }).currency;
  if (typeof value !== "string") return raw;
  const trimmed = value.trim();
  const upper = trimmed.toUpperCase();
  const aliased =
    aliases &&
    Object.entries(aliases).find(([k]) => k.toLowerCase() === trimmed.toLowerCase())?.[1];
  return { ...(raw as object), currency: aliased ?? upper };
}

/**
 * A date the model copied in the document's own order ("30/04/2026")
 * instead of ISO, rewritten with the pack's day/month order before the
 * schema sees it — the schema would otherwise drop it to null. Anything
 * else passes through untouched.
 */
function applyDateOrder(raw: unknown, order: "DMY" | "MDY" = "DMY"): unknown {
  if (!raw || typeof raw !== "object" || !("date" in raw)) return raw;
  const value = (raw as { date: unknown }).date;
  const m = typeof value === "string" ? value.trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/) : null;
  if (!m) return raw;
  const [day, month] = order === "MDY" ? [Number(m[2]), Number(m[1])] : [Number(m[1]), Number(m[2])];
  if (month < 1 || month > 12 || day < 1 || day > 31) return raw;
  const pad = (n: number) => String(n).padStart(2, "0");
  return { ...(raw as object), date: `${m[3]}-${pad(month)}-${pad(day)}` };
}

// What a document calls itself, in the languages our vendors print.
// A heading that says "factura" is a bill whatever else it says
// ("FACTURA — albaranes 12, 13" is the month-end factura listing the
// notes it covers); one that says "albarán" and not "factura" is a
// delivery note, priced or not.
const INVOICE_TITLE = /\b(factura|invoice|bill|ticket|recibo|receipt|fattura|rechnung|facture)\b/i;
// A payroll heading (#16). "Recibo de salarios" carries the word recibo,
// so it is tested BEFORE the invoice words. A bare "payroll" is left to
// the model ("ADP Payroll Fees" is a bill); only the payroll documents
// themselves are named here.
const PAYSLIP_TITLE =
  /(\bn[oó]minas?\b|\bpay ?slips?\b|\bpay ?stubs?\b|\bpayroll (?:summary|register|journal)\b|\bearnings statement\b|\brecibos? de (?:salarios?|n[oó]mina)|\bresumen de costes\b|\bcoste empresa\b)/i;
// A heading that also names a fee, a service or an invoice is someone
// billing FOR payroll (the gestoría, ADP), not the payroll.
const FEE_TITLE = /\b(factura|invoice|fees?|honorarios|servicios|services)\b/i;
/** A payroll heading that is not a bill for payroll work. */
const isPayrollHeading = (text: string): boolean => PAYSLIP_TITLE.test(text) && !FEE_TITLE.test(text);
const DELIVERY_TITLE = /\b(albar[aá]n|albaranes|nota de entrega|packing (?:slip|list)|delivery (?:note|slip|docket)|bon de livraison|remisi[oó]n|lieferschein|bolla)\b/i;

/**
 * Deterministic backstop for the prompt's docType rule: models still
 * call a priced albarán an invoice (every line has a price, so it looks
 * like one), and approving it as a factura writes stock and prices that
 * the month-end factura then writes again. The heading settles it. A
 * credit memo is never re-typed here (a "factura rectificativa" carries
 * the word factura).
 */
export function docTypeFromTitle(title: string | null | undefined, model: DocType): DocType {
  if (model === "credit_memo" || !title) return model;
  if (isPayrollHeading(title)) return "payslip";
  // The model's payslip under a fee / invoice heading is a bill for payroll work.
  if (model === "payslip") return FEE_TITLE.test(title) ? "invoice" : model;
  if (INVOICE_TITLE.test(title)) return "invoice";
  if (DELIVERY_TITLE.test(title)) return "delivery_note";
  return model;
}

/** Warning: the vendor OCR read looked like the restaurant itself, so it
 * was dropped (or swapped for the other party) — the reviewer confirms. */
export const VENDOR_UNSURE = "vendor_unsure";

/** Containment guards: the shorter name must have at least this many
 * characters and cover this share of the longer one, and the longer must
 * be ONE word — so "LABRASABCN" ⊇ "labrasa" counts, while "Bodegas
 * Torres" ⊇ "bodega" or "Distribuciones El Marqués" ⊇ "elmar" do not. */
const MIN_CONTAINED = 5;
const MIN_CONTAINED_SHARE = 0.6;

/**
 * Does this name look like the restaurant's own? Token Jaccard ≥ 0.6 over
 * the vendor keys (legal suffixes dropped: "La Brasa, S.L." ≡ "la
 * brasa"), or a one-word name ("LABRASABCN SL", the legal name a
 * factura prints) contains the other with its spaces taken out ("La
 * Brasa", the trade name the owner typed) — see MIN_CONTAINED. A false positive costs one question
 * in Triage (`vendor_unsure`); a false negative files the restaurant as its
 * own supplier.
 */
export function looksLikeRestaurant(name: string | null | undefined, restaurantName: string | null | undefined): boolean {
  if (!name || !restaurantName) return false;
  const a = vendorKey(foldName(name));
  const b = vendorKey(foldName(restaurantName));
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = new Set(a.split(" "));
  const tb = new Set(b.split(" "));
  const shared = [...ta].filter((x) => tb.has(x)).length;
  if (shared / (ta.size + tb.size - shared) >= 0.6) return true;
  const [ca, cb] = [a.replace(/ /g, ""), b.replace(/ /g, "")];
  const [long, short, longKey] = ca.length >= cb.length ? [ca, cb, a] : [cb, ca, b];
  return (
    !longKey.includes(" ") &&
    short.length >= MIN_CONTAINED &&
    short.length >= long.length * MIN_CONTAINED_SHARE &&
    long.includes(short)
  );
}

/**
 * Deterministic backstop for the prompt's buyer/seller rule — the model
 * still hands back the restaurant as the vendor when the buyer is printed
 * big (docs/client-feedback-2026-11-plan.md #4). The restaurant stores no
 * tax id of its own, so "is this us?" is decided by NAME and by what the
 * model read for both parties. In order:
 *
 * 1. The vendor NAME looks like the restaurant's (looksLikeRestaurant):
 *    the parties were swapped. The vendor becomes the other party the
 *    model read (the "buyer"), unless that one is the restaurant too — by
 *    name, or by carrying the same tax id as the side we just rejected (a
 *    legal name we cannot match, printed with the restaurant's CIF); else
 *    null. `vendor_unsure` either way. The id read beside the restaurant's
 *    name never travels on; a swap carries the other party's own id.
 * 2. Both parties carry the SAME tax id: it is one party's, copied into
 *    both fields, and nothing says whose — so it is never the vendor's
 *    (filed on a contact it would rename other vendors' documents,
 *    pipeline.ts vendorByTaxId). The vendor name stays.
 * 3. A name the country pack says is never a seller (a tax authority's
 *    fiscal mark — countries/<cc>/ notVendorNames): null, silently, as
 *    before; it was never the restaurant.
 *
 * Also returns `ownTaxId`: the id read on the restaurant's side (the
 * buyer's, or the one beside the restaurant's name after a swap) — what
 * the pipeline learns as the restaurant's own (pipeline.ts
 * rememberBuyerTaxId). Never the vendor's.
 *
 * An unknown vendor beats a wrong one; a question beats a silent default.
 */
export function resolveVendor(
  parsed: Pick<OcrResponse, "vendor" | "vendorTaxId" | "buyer" | "buyerTaxId">,
  restaurantName: string | null,
  notVendorNames: string[] = [],
): { vendor: string | null; vendorTaxId: string | null; ownTaxId: string | null; warnings: string[] } {
  const ownName = (n: string | null | undefined) => looksLikeRestaurant(n, restaurantName);
  const read = parsed.vendorTaxId ?? null;
  const echoed = Boolean(read && parsed.buyerTaxId && sameTaxId(read, parsed.buyerTaxId));
  if (ownName(parsed.vendor)) {
    const other = parsed.buyer && !ownName(parsed.buyer) && !echoed ? parsed.buyer : null;
    return {
      vendor: other,
      vendorTaxId: other ? (parsed.buyerTaxId ?? null) : null,
      // The id printed beside the restaurant's own name is the restaurant's.
      ownTaxId: read,
      warnings: [VENDOR_UNSURE],
    };
  }
  const vendorTaxId = echoed ? null : read;
  // The buyer's id is the restaurant's — unless both sides carry it, when
  // nothing says whose it is.
  const ownTaxId = echoed ? null : (parsed.buyerTaxId ?? null);
  const notVendors = new Set(notVendorNames.map((n) => normalizeName(n)));
  if (parsed.vendor && notVendors.has(normalizeName(parsed.vendor))) {
    return { vendor: null, vendorTaxId, ownTaxId, warnings: [] };
  }
  return { vendor: parsed.vendor, vendorTaxId, ownTaxId, warnings: [] };
}

/**
 * A payslip's result (#16): FIGURES ONLY. Every field the model may have
 * filled with a person's data — vendor, buyer, tax ids, lines, the title —
 * is dropped here, whatever the reply said, so nothing per-employee ever
 * reaches the invoice document. The total is the expense amount.
 */
function payslipResult(parsed: OcrResponse): OcrResult {
  const p = parsed.payslip;
  const figures: PayslipFigures = {
    period: p?.period ?? (parsed.date ? parsed.date.slice(0, 7) : null),
    employeeCount: p?.employeeCount ?? null,
    gross: p?.gross ?? null,
    netPaid: p?.netPaid ?? null,
    employerCost: p?.employerCost ?? null,
  };
  // A reply that put the money in "total" but not in the figures: that
  // is the employer cost the prompt asked for.
  if (figures.gross == null && figures.employerCost == null && parsed.total > 0) figures.employerCost = parsed.total;
  return payslipOcrResult(figures, { date: parsed.date, confidence: parsed.confidence, currency: parsed.currency });
}

/** THE payslip OcrResult — read or mocked: figures, and nothing else. */
function payslipOcrResult(
  figures: PayslipFigures,
  meta: Pick<OcrResult, "date" | "confidence" | "currency">,
): OcrResult {
  return {
    vendor: null,
    vendorTaxId: null,
    warnings: payslipWarnings(figures),
    date: meta.date,
    docType: "payslip",
    lineItems: [],
    total: payslipAmount(figures),
    confidence: meta.confidence,
    currency: meta.currency,
    printedFxRate: null,
    payslip: figures,
  };
}

function sanitize(
  parsed: OcrResponse,
  knownIngredients: string[],
  restaurantName: string | null,
  notVendorNames: string[] = [],
  aliasNames: Record<string, string> = {},
  knownCategories: Record<string, Category> = {},
): OcrResult {
  const docType = docTypeFromTitle(parsed.title, parsed.docType);
  if (docType === "payslip") return payslipResult(parsed);
  const { vendor, vendorTaxId, ownTaxId, warnings } = resolveVendor(parsed, restaurantName, notVendorNames);
  // AI catalog matching: when the model recognized an existing product,
  // adopt the canonical name so approval merges instead of duplicating
  // ("TOMATE ROMA 25#" lands on "Roma Tomatoes", not a new ingredient).
  // Real names first; an alias never overrides one (the hint list carries
  // alias strings too — they map back to their ingredient's name).
  const aliases = new Map(Object.entries(aliasNames));
  const canonical = new Map(knownIngredients.filter((n) => !aliases.has(n)).map((n) => [n.toLowerCase().trim(), n]));
  for (const [alias, name] of aliases) if (!canonical.has(alias)) canonical.set(alias, name);
  const canonicalOf = (match: string): string | undefined =>
    canonical.get(match.toLowerCase().trim()) ?? aliases.get(foldName(match));
  // A match into another category is the model reaching for the nearest
  // catalog name, not the same product: keep the line's own name (a new
  // ingredient, linkable in Triage) rather than pricing the wrong one.
  // "other" on either side is no evidence either way.
  const accepted = (name: string | undefined, category: Category): string | undefined => {
    const known = name ? knownCategories[name] : undefined;
    return known && known !== "other" && category !== "other" && known !== category ? undefined : name;
  };
  // A credit memo is stored as positive magnitudes (approval applies the
  // sign); on an ordinary invoice a negative line is a discount or a
  // return already reflected in the printed total — not a product.
  const credit = parsed.docType === "credit_memo";
  const items: LineItem[] = parsed.lineItems
    .filter((l) => l.name.trim().length > 0 && (credit || l.total >= 0))
    .map(({ match, total, taxRate, ...l }) => ({
      ...l,
      name: (match && accepted(canonicalOf(match), l.category)) || l.name.trim(),
      // A crossed pair (meat + "fruit") degrades to null, never an error.
      subcategory: pairSubcategory(l.category, l.subcategory),
      // The magnitude; a missing line total is derived from qty × price.
      total: Math.abs(total) > 0 ? Math.abs(total) : +(l.qty * l.unitPrice).toFixed(2),
      // Only a rate the line prints; 0.1 written for 10 % is scaled.
      ...(taxRate != null ? { taxRate: taxRate > 0 && taxRate < 1 ? +(taxRate * 100).toFixed(2) : taxRate } : {}),
    }));
  // The totals block, only when the document prints one — so a reply
  // recorded before #7 yields exactly the result it always did.
  const block = { subtotal: parsed.subtotal, discount: parsed.discount, taxes: parsed.taxes as TaxLine[], linePricesIncludeTax: parsed.linePricesIncludeTax };
  let money: Pick<OcrResult, "subtotal" | "discount" | "taxes" | "linePricesIncludeTax"> = {};
  let printedTotal = parsed.total;
  if (hasTaxBlock(block)) {
    // A negative line the sanitizer dropped was a discount (prompt rule).
    const dropped = credit ? 0 : parsed.lineItems.filter((l) => l.name.trim() && l.total < 0).reduce((s, l) => s - l.total, 0);
    const completed = completeTaxBlock(
      { ...block, discount: block.discount ?? (dropped > 0 ? +dropped.toFixed(2) : null) },
      printedTotal,
    );
    printedTotal = completed.total;
    money = {
      subtotal: completed.block.subtotal,
      discount: completed.block.discount,
      taxes: completed.block.taxes,
      ...(completed.block.linePricesIncludeTax ? { linePricesIncludeTax: true } : {}),
    };
  }
  return {
    ...money,
    vendor,
    vendorTaxId,
    buyerTaxId: ownTaxId,
    ...(warnings.length ? { warnings } : {}),
    date: parsed.date,
    docType,
    lineItems: items,
    total: printedTotal > 0 ? printedTotal : +items.reduce((s, l) => s + l.total, 0).toFixed(2),
    confidence: parsed.confidence,
    currency: parsed.currency,
    printedFxRate: parsed.printedFxRate ?? null,
  };
}

/**
 * OCR a receipt — one or more photographed pages of ONE document. With
 * an LLM API key set (secret in prod, plain env / functions/.secret.local
 * in the emulator — see llm.ts) it calls the real vision model; without
 * one it returns a deterministic mock so the scan → triage → approve
 * flow works fully offline. This is the local-first fallback, not an error.
 */
/** How a page travels to the model (and so what its cassette key hashes). */
export const imageDataUrl = (b64: string): string => `data:image/jpeg;base64,${b64}`;

export async function extractInvoice(
  imagesBase64: string[],
  context: ExtractionContext = {},
  // Where the page images go. Gmail-sourced images (an emailed PDF or
  // photo) are Google user data and pass "vertex", so no Workspace data
  // reaches a third-party model that might train on it (Limited Use —
  // docs/llm.md §Two backends, docs/email-ingestion.md). Scanned
  // receipts keep the default provider.
  backend: LlmBackend = "default",
): Promise<OcrResult> {
  if (!llmEnabled(backend)) {
    logger.warn("LLM backend not configured — returning mock OCR extraction");
    const mark = imagesBase64[0] ? await pageMark(imagesBase64[0]) : null;
    if (mark === "payslip") return mockPayslip(context);
    if (mark === "bank_statement" && !context.notBankStatement) return MOCK_STATEMENT;
    return mockExtraction(context);
  }

  let prompt = EXTRACTION_PROMPT;
  if (imagesBase64.length > 1) {
    prompt += `\n\nThe ${imagesBase64.length} images are consecutive pages of ONE document, in order. Merge them into a single extraction: one combined lineItems list (no duplicates across page boundaries), one vendor/date, and the grand total — usually printed on the last page.`;
  }
  prompt += contextPrompt(context);

  const raw = await chatCompletion(
    [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          ...imagesBase64.map((b64) => ({
            type: "image_url",
            image_url: { url: imageDataUrl(b64) },
          })),
        ],
      },
    ],
    {
      // Multi-page documents carry more lines — give the reply headroom
      // (parseModelJson still repairs a truncated tail either way).
      // Sized for the line-item shape INCLUDING subcategory (~8 tokens
      // per line more than the pre-taxonomy shape).
      maxTokens: imagesBase64.length > 1 ? 4096 : 2560,
      temperature: 0.1,
      label: "ocr",
      backend,
      json: { name: "invoice_extraction", schema: schemasFor(conventionFor(context.baseCurrency)).response },
    },
  );
  return toResult(raw, context);
}

/** The prompt lines every extraction adds from what it knows about the
 * restaurant (catalog, buyer name, base currency, country pack). */
function contextPrompt(context: ExtractionContext): string {
  let prompt = "";
  if (context.notBankStatement) {
    prompt += `\n\nThe owner checked this document: it is NOT a bank statement. Classify it as receipt or other, never bank_statement.`;
  }
  const knownIngredients = context.knownIngredients ?? [];
  if (knownIngredients.length > 0) {
    prompt += `\n\nKNOWN INGREDIENTS:\n${JSON.stringify(knownIngredients)}`;
  }
  if (context.restaurantName) {
    prompt += `\n\nBUYER (the restaurant receiving these goods — never the vendor): ${JSON.stringify(context.restaurantName)}`;
  }
  // The restaurant's own currency is a prior, not an answer: most of its
  // documents are in it, but the page wins when it says otherwise.
  prompt += `\n\nBASE CURRENCY (the restaurant's own; most of its documents are in it — but report what is PRINTED): ${context.baseCurrency ?? DEFAULT_CURRENCY}`;
  const pack = context.pack;
  if (pack?.ocrHints) prompt += `\n\n${pack.ocrHints}`;
  if (pack?.nonProductLineNames?.length) {
    prompt += `\n\nAlso treat these as non-product lines — skip them as lines; the printed total already includes them: ${pack.nonProductLineNames.join(", ")}.`;
  }
  return prompt;
}

/** Model reply → OcrResult, the same for images and text. Exported for
 * the country-pack tests (aliases and never-a-vendor names). */
export function toResult(raw: string, context: ExtractionContext): OcrResult {
  const { response } = schemasFor(conventionFor(context.baseCurrency));
  const parsed = response.parse(
    // Labelled: a document reply is never logged verbatim (a payslip names people).
    applyDateOrder(applyCurrencyAliases(parseModelJson(raw, "ocr"), context.pack?.currencyAliases), context.pack?.dateOrder),
  );
  if (parsed.error)
    return { vendor: null, date: null, docType: "invoice", lineItems: [], total: 0, confidence: 0, printedFxRate: null, unreadable: true };
  // Stage 1 verdict: a bank statement goes to its own reader — only when
  // the model is sure (a misroute costs the owner a document); below that,
  // or when the owner said it is not one, it is read as a receipt.
  if (parsed.kind === "bank_statement" && parsed.confidence >= BANK_STATEMENT_CONFIDENCE && !context.notBankStatement)
    return { vendor: null, date: null, docType: "invoice", lineItems: [], total: 0, confidence: parsed.confidence, printedFxRate: null, bankStatement: true };
  // Not a purchase document (or the model is guessing).
  if (parsed.kind === "other" || parsed.confidence < 0.3)
    return { vendor: null, date: null, docType: "invoice", lineItems: [], total: 0, confidence: parsed.confidence, printedFxRate: null, notDocument: true };
  return sanitize(
    parsed,
    context.knownIngredients ?? [],
    context.restaurantName ?? null,
    context.pack?.notVendorNames,
    context.aliasNames,
    context.knownCategories,
  );
}

/**
 * The text twin of the image prompt (docs/email-ingestion.md
 * §Documents and extraction paths): the same rules and JSON shape, read
 * from a PDF's own text layer or an email body instead of a picture —
 * every character exactly as printed. Derived from EXTRACTION_PROMPT so
 * the rules can never drift apart; the image prompt is untouched.
 */
function textPrompt(): string {
  const swaps: [string, string][] = [
    ["FIRST classify the image, THEN extract.", "The document below is TEXT (a PDF's text layer, or an email body), not an image. FIRST classify it, THEN extract."],
    ["If the image is a purchase document but too blurry/dark to read", "If the text is a purchase document but too garbled to read"],
  ];
  let prompt = EXTRACTION_PROMPT;
  for (const [from, to] of swaps) {
    if (!prompt.includes(from)) throw new Error(`extraction prompt changed: "${from}" not found`);
    prompt = prompt.replace(from, to);
  }
  return prompt;
}

/** A printed amount ("49,00", "1.234.56") — what the offline mock needs
 * to see before it calls a text a purchase document. */
const AMOUNT = /\d[\d.,]*[.,]\d{2}\b/;

/** Cap per call: an invoice's text is a few thousand characters. */
const MAX_TEXT_CHARS = 24_000;

/**
 * Extract an invoice from text (`text_layer` and `body` paths, label
 * `ocr-text`). Without a model it returns the offline mock — a document
 * with no printed amount is `notDocument`, so the auto-discard path runs
 * offline too.
 */
export async function extractInvoiceFromText(text: string, context: ExtractionContext = {}): Promise<OcrResult> {
  const clipped = text.slice(0, MAX_TEXT_CHARS);
  if (!llmEnabled("vertex")) {
    logger.warn("Vertex not configured — returning mock text extraction");
    if (!AMOUNT.test(clipped)) {
      return { vendor: null, date: null, docType: "invoice", lineItems: [], total: 0, confidence: 0.9, printedFxRate: null, notDocument: true };
    }
    // A payroll heading in the text reads as a payslip offline too (#16),
    // a bank statement's wording as a statement (docs/bank-feeds.md).
    if (isPayrollHeading(clipped.slice(0, 600))) return mockPayslip(context);
    if (!context.notBankStatement && looksLikeBankStatementText(clipped.slice(0, 2000))) return MOCK_STATEMENT;
    return mockExtraction(context, seededRandom(clipped));
  }
  const raw = await chatCompletion(
    [{ role: "user", content: `${textPrompt()}${contextPrompt(context)}\n\nDOCUMENT TEXT:\n${clipped}` }],
    {
      maxTokens: clipped.length > 6_000 ? 4096 : 2560,
      temperature: 0.1,
      label: "ocr-text",
      // Text is only ever emailed data (a PDF text layer, a mail body):
      // Gemini on Vertex. Page images stay on the default provider.
      backend: "vertex",
      json: { name: "invoice_extraction", schema: schemasFor(conventionFor(context.baseCurrency)).response },
    },
  );
  return toResult(raw, context);
}

/** `random` defaults to Math.random (a fresh fake per scan); the text
 * path seeds it from the text, so the same document reads the same. */
function mockExtraction(context: ExtractionContext, random: () => number = Math.random): OcrResult {
  const baseCurrency = context.baseCurrency ?? DEFAULT_CURRENCY;
  const pool: [string, LineItem["unit"], number, LineItem["category"], LineItem["subcategory"]][] = [
    ["Roma Tomatoes", "lb", 2.15, "produce", "vegetables"],
    ["Chicken Breast", "lb", 3.4, "poultry", "chicken"],
    ["Atlantic Salmon", "lb", 9.85, "seafood", "fish"],
    ["Yellow Onions", "lb", 0.95, "produce", "vegetables"],
    ["Heavy Cream", "qt", 4.6, "dairy", "milk_cream"],
    ["Olive Oil", "L", 11.2, "dry", "oil_vinegar"],
    ["Arborio Rice", "lb", 2.7, "dry", "rice_grains"],
    ["Parmesan", "lb", 12.4, "dairy", "cheese"],
  ];
  const n = 3 + Math.floor(random() * 4);
  const rawLines: LineItem[] = [...pool]
    .sort(() => random() - 0.5)
    .slice(0, n)
    .map(([name, unit, base, category, subcategory]) => {
      const qty = Math.max(1, Math.round(random() * 12));
      const unitPrice = +(base * (0.92 + random() * 0.2)).toFixed(2);
      return { name, unit, qty, unitPrice, total: +(qty * unitPrice).toFixed(2), category, subcategory };
    });
  const vendors = MOCK_VENDORS;
  const pick = Math.floor(random() * vendors.length);
  // A factura-shaped totals block from the pack's rates (net lines, tax
  // below them), so local dev, the e2e tier and the demo show the tax
  // breakdown and the Pulse tax card. No extra random draws: the text
  // path's seeded sequence is unchanged. A pack without a rule (the
  // world pack) reads no block at all, exactly as before.
  const rule = context.pack?.purchaseTax;
  const printed = blockForLines(rawLines, rule);
  return {
    vendor: vendors[pick],
    // Same id per mock vendor, shaped like the pack's example so the vendor
    // page shows a plausible one offline; null for a pack without one.
    vendorTaxId: mockTaxId(context.pack?.taxIdExample, pick),
    // The restaurant's own id as a buyer block would print it: the pack's
    // example itself (the vendors' ids are shifted from it), so offline
    // scans exercise the buyer tax id learning (pipeline.ts).
    buyerTaxId: context.pack?.taxIdExample ?? null,
    date: new Date().toISOString().slice(0, 10),
    docType: "invoice",
    lineItems: printed.lineItems,
    ...(rule ? { subtotal: printed.subtotal, discount: null, taxes: printed.taxes } : {}),
    total: printed.total,
    confidence: 1,
    // The offline mock is a same-currency document: the foreign-document
    // path is exercised by tests and, later, by country packs' fixtures.
    currency: baseCurrency,
    printedFxRate: null,
  };
}

/**
 * The offline payslip (#16): the figures of a fictional gestoría summary
 * for LAST month, always the same, so tests and the e2e spec can assert
 * them. Never a name — there is none to leave out.
 */
export const MOCK_PAYSLIP: Omit<PayslipFigures, "period"> = {
  employeeCount: 4,
  gross: 9800,
  netPaid: 7889.6,
  employerCost: 13034,
};
function mockPayslip(context: ExtractionContext): OcrResult {
  const today = todayIn(context.timezone ?? null);
  const [y, m] = today.split("-").map(Number);
  const period = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  return payslipOcrResult(
    { period, ...MOCK_PAYSLIP },
    { date: periodEnd(period), confidence: 1, currency: context.baseCurrency ?? DEFAULT_CURRENCY },
  );
}

/** The classifier's confidence a document needs before it is routed to the statement reader. */
export const BANK_STATEMENT_CONFIDENCE = 0.6;

/** The offline classifier's verdict on a bank statement (no fields: its own reader reads it). */
const MOCK_STATEMENT: OcrResult = { vendor: null, date: null, docType: "invoice", lineItems: [], total: 0, confidence: 1, printedFxRate: null, bankStatement: true };

/**
 * The offline mock's deterministic switch for page images: a page whose
 * top-left corner is a solid colour tab reads as that document — magenta
 * (#FF00FF, the fictional sheets in docs/samples/dummy/payslip-*.jpg) a
 * payslip, cyan (#00FFFF) a bank statement. A pixel mark, not a file name
 * or a JPEG comment, because the app re-encodes every capture before
 * upload (compress.ts) and only pixels survive it. Mock mode only — a
 * real model never sees this.
 */
export async function pageMark(b64: string): Promise<"payslip" | "bank_statement" | null> {
  try {
    const { createCanvas, loadImage } = await import("@napi-rs/canvas");
    const img = await loadImage(Buffer.from(b64, "base64"));
    const side = Math.max(4, Math.round(Math.min(img.width, img.height) * 0.04));
    const canvas = createCanvas(side, side);
    const ctx = canvas.getContext("2d");
    // The tab's inner square (2–6 % in from the corner), shrunk to side².
    const at = Math.round(Math.min(img.width, img.height) * 0.02);
    ctx.drawImage(img, at, at, side, side, 0, 0, side, side);
    const px = ctx.getImageData(0, 0, side, side).data;
    let r = 0, g = 0, b = 0;
    for (let i = 0; i < px.length; i += 4) {
      r += px[i];
      g += px[i + 1];
      b += px[i + 2];
    }
    const n = px.length / 4;
    if (r / n > 200 && g / n < 70 && b / n > 200) return "payslip";
    if (r / n < 70 && g / n > 200 && b / n > 200) return "bank_statement";
    return null;
  } catch {
    return null;
  }
}

/** A deterministic PRNG seeded from a string (FNV-1a → mulberry32). */
function seededRandom(seed: string): () => number {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The offline mock's vendors, in pick order (exported for the tax id
 * match tests: vendor i carries mockTaxId(example, i)). */
export const MOCK_VENDORS = ["Valley Produce Co.", "Harbor Seafood", "Metro Foods", "Bella Dairy"];

/** The pack's example tax id with every digit shifted by `n` — a stable,
 * well-formed-looking id per mock vendor (never a real one). */
export function mockTaxId(example: string | undefined, n: number): string | null {
  if (!example) return null;
  return example.replace(/\d/g, (d) => String((Number(d) + n + 1) % 10));
}
