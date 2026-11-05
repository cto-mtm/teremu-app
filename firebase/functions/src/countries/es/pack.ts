import type { CountryPack } from "../types.js";

/**
 * Spain. Until 2026-10-25 Spain was "the default" and nothing was written
 * down; this pack makes its assumptions explicit so the world pack stops
 * carrying them (docs/us-market-readiness.md A5/A6).
 *
 * - Menu prices include IVA — hostelería runs at 10 % (a bar's alcohol at
 *   21 % is the owner's override in Settings) — so margins net it.
 * - Supplier facturas print net line prices (base imponible) and add IVA
 *   at the bottom; tickets print gross. The OCR prompt already handles
 *   both; the extra hint here is the vocabulary.
 * - Kitchens work in kg / g / L.
 */
export const ES_PACK: CountryPack = {
  code: "ES",
  defaultCurrency: "EUR",
  rateProviders: [],
  defaultSource: "manual",
  pricesIncludeTax: true,
  salesTaxRate: 0.1,
  unitSystem: "metric",
  dateOrder: "DMY",
  dialCode: "34",
  weekStartsOn: 1,
  ocrHints: [
    "SPANISH DOCUMENTS:",
    '- Dates are DD/MM/YYYY ("03/04/2026" is 3 April). Numbers use "." to group thousands and "," for decimals ("9.312,50" = 9312.50).',
    '- "FACTURA" is an invoice, "ALBARÁN" / "NOTA DE ENTREGA" a delivery note, "FACTURA RECTIFICATIVA" / "ABONO" a credit. "BASE IMPONIBLE" and "SUBTOTAL" are subtotals, "IVA" and "RECARGO DE EQUIVALENCIA" are tax lines: skip them as lines and report them in "taxes" (IVA kind "vat", recargo kind "surcharge").',
    '- The totals block prints one row per rate ("Base 10 %: 120,00 · IVA 12,00 · Base 21 %: 30,00 · IVA 6,30" or a table with columns BASE / % IVA / CUOTA IVA / % R.E. / CUOTA R.E.): one "taxes" entry per printed rate with its base and cuota; a rate column that is empty or 0,00 is not an entry. A "% IVA" column on the lines (or a rate code resolved through the legend) is copied into each line\'s "taxRate". "Dto." / "Descuento" / "Pronto pago" / "Rappel" on the whole document is the "discount"; a "Dto." column on a line is already in that line\'s importe. "IVA incluido" / "IVA inclòs" / "Factura simplificada" tickets print gross line prices: "linePricesIncludeTax": true.',
    '- The buyer appears next to "CLIENTE", "DESTINATARIO" or "ENTREGAR EN"; the vendor is the business whose name and CIF / NIF head the document.',
    '- The buyer\'s name may be printed LARGER than the seller\'s (a customer box in big type): size does not decide. The seller is the party whose CIF / NIF and address appear in the header or the footer (often in small print with the "Registro Mercantil" line) together with the invoice number and series ("Nº factura", "Serie"). Copy each party\'s CIF / NIF / NIE as printed into "vendorTaxId" and "buyerTaxId".',
    '- A document with no "FACTURA" heading whose number is labelled "ALBARÁN" / "ALBARAN:" / "Nº ALBARÁN" / "Albarà" (as a heading, a field label or the header of the number column) is a delivery note, even with TOTAL / ENTREGADO / CAMBIO or "Facturación: semanal" printed. "Albarán-Factura" is an invoice.',
    '- A "Recibo de alquiler" is a rent bill: its line is the rent ("Renta"). "Retención IRPF" is tax withholding, not a line: report it in "taxes" with kind "withholding" and its POSITIVE amount; "TOTAL A PAGAR" already reflects it. Utility and professional-fee lines read "Energía consumida", "Término fijo", "Contabilidad mensual" and the like.',
    '- "Base imp." with no IVA line and no "Total" is a document that stops at its pre-tax base.',
    '- PAYROLL ("docType" "payslip"): a "NÓMINA" / "Recibo de salarios" / "Recibo individual justificativo del pago de salarios" is one employee\'s payslip; a gestoría\'s "Resumen de nóminas" / "Resumen de costes" / "Listado de nóminas" covers every employee — use its TOTAL row. "Total devengado" is the gross, "Líquido a percibir" / "Líquido total" the net paid, and "Coste empresa" / "Total coste empresa" / "Coste total" the employer cost (gross + "Seguridad Social a cargo de la empresa" / "S.S. empresa"); when only the gross and the company\'s social-security contribution ("Aportación empresa", "Cuota patronal") are printed, the employer cost is their sum. IRPF and the worker\'s own social security are deductions inside the gross, never added. Never copy a name, DNI / NIE / NIF, "Nº afiliación S.S." or IBAN.',
  ].join("\n"),
  nonProductLineNames: ["IVA", "Recargo de equivalencia", "Portes", "Transporte"],
  // A company's CIF (letter + 7 digits + control digit or letter), a
  // person's NIF (8 digits + letter) or a foreigner's NIE (X/Y/Z + 7
  // digits + letter), optionally with the "ES" VAT prefix. Format only:
  // the control character is not verified (a "looks wrong" hint, no more).
  taxIdLabel: "CIF/NIF",
  taxIdPattern: "^(ES)?([ABCDEFGHJKLMNPQRSUVW]\\d{7}[0-9A-J]|\\d{8}[A-Z]|[XYZ]\\d{7}[A-Z])$",
  taxIdExample: "B12345674",
  // IVA on what a restaurant buys (Ley 37/1992 art. 91), for the per-line
  // attribution only — reconciled against the bases each factura prints,
  // never stored when they disagree (taxes.ts). Superreducido 4 %: bread,
  // milk, cheese, eggs, fruit, vegetables, legumes, cereals, flour and olive oil.
  // Reducido 10 %: the rest of food and non-alcoholic drinks. General 21 %:
  // alcohol, sugary soft drinks (since 2021 — "soft_drinks" is mostly
  // those; a zero-sugar case at 10 % is the one-line move the
  // reconciliation repairs), cleaning, and everything else.
  // - Olive oil is superreducido (4 %) since 2025-01-01 (Real Decreto-ley
  //   4/2024): "oil_vinegar" is overwhelmingly olive oil in a kitchen, so
  //   4 %; a vinegar at 10 % is a one-line move.
  // - The vocabulary has ONE "milk_cream" subcategory: milk is 4 %, cream
  //   (nata) 10 %. 10 % here — cream and the rest of dairy share it — and a
  //   carton of milk is the one-line move the reconciliation repairs.
  // validFrom: the map is the 2025 one (olive oil); an older document is
  // not attributed (its printed block still is read and shown).
  purchaseTax: {
    kind: "vat",
    validFrom: "2025-01-01",
    default: 21,
    categories: { produce: 4, meat: 10, poultry: 10, seafood: 10, dairy: 10, bakery: 10, dry: 10, beverage: 10, alcohol: 21, cleaning: 21, other: 21 },
    subcategories: {
      bread: 4,
      oil_vinegar: 4,
      milk_cream: 10,
      cheese: 4,
      eggs: 4,
      rice_grains: 4,
      flour: 4,
      legumes: 4,
      soft_drinks: 21,
    },
  },
  // Checkout's tax_id_collection files a Spanish business as an EU VAT id,
  // which Stripe writes with the country prefix: ESA1234567Z.
  stripeTaxId: { type: "eu_vat", format: (n) => (n.startsWith("ES") ? n : `ES${n}`) },
};
