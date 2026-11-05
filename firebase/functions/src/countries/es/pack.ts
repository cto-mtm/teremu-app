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
    '- "FACTURA" is an invoice, "ALBARÁN" / "NOTA DE ENTREGA" a delivery note, "FACTURA RECTIFICATIVA" / "ABONO" a credit. "BASE IMPONIBLE" and "SUBTOTAL" are subtotals, "IVA" and "RECARGO DE EQUIVALENCIA" are tax lines: skip them as lines — the printed total already includes them.',
    '- The buyer appears next to "CLIENTE", "DESTINATARIO" or "ENTREGAR EN"; the vendor is the business whose name and CIF / NIF head the document.',
    '- The buyer\'s name may be printed LARGER than the seller\'s (a customer box in big type): size does not decide. The seller is the party whose CIF / NIF and address appear in the header or the footer (often in small print with the "Registro Mercantil" line) together with the invoice number and series ("Nº factura", "Serie"). Copy each party\'s CIF / NIF / NIE as printed into "vendorTaxId" and "buyerTaxId".',
    '- A document with no "FACTURA" heading whose number is labelled "ALBARÁN" / "ALBARAN:" / "Nº ALBARÁN" / "Albarà" (as a heading, a field label or the header of the number column) is a delivery note, even with TOTAL / ENTREGADO / CAMBIO or "Facturación: semanal" printed. "Albarán-Factura" is an invoice.',
    '- A "Recibo de alquiler" is a rent bill: its line is the rent ("Renta"). "Retención IRPF" is tax withholding, not a line; "TOTAL A PAGAR" already reflects it. Utility and professional-fee lines read "Energía consumida", "Término fijo", "Contabilidad mensual" and the like.',
    '- "Base imp." with no IVA line and no "Total" is a document that stops at its pre-tax base.',
  ].join("\n"),
  nonProductLineNames: ["IVA", "Recargo de equivalencia", "Portes", "Transporte"],
  // A company's CIF (letter + 7 digits + control digit or letter), a
  // person's NIF (8 digits + letter) or a foreigner's NIE (X/Y/Z + 7
  // digits + letter), optionally with the "ES" VAT prefix. Format only:
  // the control character is not verified (a "looks wrong" hint, no more).
  taxIdLabel: "CIF/NIF",
  taxIdPattern: "^(ES)?([ABCDEFGHJKLMNPQRSUVW]\\d{7}[0-9A-J]|\\d{8}[A-Z]|[XYZ]\\d{7}[A-Z])$",
  taxIdExample: "B12345674",
  // Checkout's tax_id_collection files a Spanish business as an EU VAT id,
  // which Stripe writes with the country prefix: ESA1234567Z.
  stripeTaxId: { type: "eu_vat", format: (n) => (n.startsWith("ES") ? n : `ES${n}`) },
};
