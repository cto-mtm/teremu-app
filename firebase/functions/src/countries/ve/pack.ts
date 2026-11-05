import type { CountryPack } from "../types.js";

/**
 * Venezuela (docs/multi-currency.md § Venezuela pack). Phase 1 slice:
 * how Venezuelan receipts are written — no rate providers yet (BCV is
 * Phase 3), so Triage still offers the printed rate and manual entry.
 */
export const VE_PACK: CountryPack = {
  code: "VE",
  // Dollarized in practice: suppliers quote USD, the paper is in Bs.
  defaultCurrency: "USD",
  rateProviders: [],
  defaultSource: "manual",
  // Menu prices include IVA (16 %); margins net it (A6).
  pricesIncludeTax: true,
  salesTaxRate: 0.16,
  unitSystem: "metric",
  dateOrder: "DMY",
  dialCode: "58",
  weekStartsOn: 1,
  ocrHints: [
    "VENEZUELAN DOCUMENTS:",
    '- Bolívar amounts are written "Bs.", "Bs", "Bs.S", "Bs.D" or "BsF" — report the currency as "VES". Numbers use "." for thousands and "," for decimals ("Bs. 9.312,50" = 9312.50).',
    '- "SENIAT" (the tax authority) is printed on every fiscal receipt, often in large type at the top or bottom next to "MAQUINA FISCAL" / "FACTURA" marks: it is NEVER the vendor. The vendor is the business whose name and RIF (J-…, V-…) head the document; the buyer\'s RIF appears next to "CLIENTE" / "RAZON SOCIAL".',
    '- The customer\'s name ("RAZON SOCIAL") may be printed LARGER than the seller\'s: size does not decide. The seller is the party whose RIF and fiscal address appear in the header or the footer together with the "FACTURA" / "Nº DE CONTROL" number and series. Copy each RIF as printed ("J-12345678-9") into "vendorTaxId" and "buyerTaxId".',
    '- "IVA" (16 %) is VAT and "IGTF" (3 %) is the tax on paying in foreign currency: skip them as lines and report them in "taxes" (IVA kind "vat", IGTF kind "surcharge"). "BI" / "BASE IMPONIBLE" and "SUBTOTAL" are subtotals, never lines. Items marked "(E)" or "EXENTO" are tax-exempt products — keep them as lines.',
    '- A "REF" / "$" / "USD" amount next to the Bs. total, or a "TASA BCV" / "TASA" figure, is the printed exchange rate context: copy the rate into "printedFxRate".',
    '- PAYROLL ("docType" "payslip"): a "RECIBO DE PAGO" / "Recibo de nómina" / "Recibo de salario" is one worker\'s; a "Resumen de nómina" / "Nómina general" covers everyone — use its TOTAL row. "Total asignaciones" is the gross, "Neto a pagar" / "Neto a cobrar" the net paid, and the employer cost is the gross plus the employer contributions ("aporte patronal": SSO / IVSS, RPE / paro forzoso, FAOV / BANAVIH, INCES). Worker deductions are inside the gross, never added. Never copy a name, cédula (V-… / E-…), RIF of a person or bank account.',
  ].join("\n"),
  nonProductLineNames: ["IVA", "IGTF"],
  notVendorNames: ["SENIAT"],
  // IVA 16 % general; basic foods are exempt (Ley del IVA art. 17 — the
  // "(E)" items): fruit and vegetables, rice, flour, pasta, legumes, milk
  // and eggs. Attribution only; reconciled against the printed bases.
  purchaseTax: {
    kind: "vat",
    default: 16,
    categories: { produce: 0 },
    subcategories: { rice_grains: 0, flour: 0, pasta: 0, legumes: 0, milk_cream: 0, eggs: 0 },
  },
  // Registro de Información Fiscal: a type letter (J company, V/E person,
  // G government, P passport), 8 digits and a check digit — J-12345678-9.
  // Older paper drops the check digit, so it is optional here.
  taxIdLabel: "RIF",
  taxIdPattern: "^[VEJPG]\\d{8,9}$",
  taxIdExample: "J-12345678-9",
  // Stripe's ve_rif shape: A-12345678-9 (type letter, 8 digits, check digit).
  stripeTaxId: {
    type: "ve_rif",
    format: (n) => (/^[A-Z]\d{9}$/.test(n) ? `${n[0]}-${n.slice(1, 9)}-${n.slice(9)}` : n),
  },
  // Matched case-insensitively (ocr.ts applyCurrencyAliases): one entry
  // per spelling, not per capitalisation.
  currencyAliases: {
    "Bs": "VES",
    "Bs.": "VES",
    "Bs.S": "VES",
    "Bs.S.": "VES",
    "BsS": "VES",
    "Bs.D": "VES",
    "Bs.D.": "VES",
    "BsD": "VES",
    "Bs.F": "VES",
    "BsF": "VES",
    "VEF": "VES",
    "VED": "VES",
    "Bolívares": "VES",
    "Bolivares": "VES",
  },
};
