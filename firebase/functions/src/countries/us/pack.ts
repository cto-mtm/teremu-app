import type { CountryPack } from "../types.js";

/**
 * United States (docs/us-market-readiness.md). What is different about a
 * US restaurant's paper and prices, and nothing else:
 *
 * - Menu prices are quoted BEFORE tax; sales tax is added at the till, so
 *   margins use the printed price as is (`pricesIncludeTax: false`).
 * - Supplier invoices (Sysco, US Foods, Restaurant Depot, local produce
 *   houses) are in English and USD, dated MM/DD/YYYY, with "," grouping
 *   thousands, priced by the case with pack sizes like "6/#10 CAN" and
 *   "4/5 LB", and often billed by weight ("catch weight"). Restaurant
 *   food purchases are usually tax-exempt under a resale certificate;
 *   when a tax or surcharge line does appear it is not a product.
 * - Kitchens work in lb / oz / gal / qt; the app offers those first.
 */
export const US_PACK: CountryPack = {
  code: "US",
  defaultCurrency: "USD",
  rateProviders: [],
  defaultSource: "manual",
  pricesIncludeTax: false,
  unitSystem: "imperial",
  dateOrder: "MDY",
  dialCode: "1",
  weekStartsOn: 0,
  ocrHints: [
    "US DOCUMENTS:",
    '- Dates are MM/DD/YYYY ("03/04/2026" is March 4). Numbers use "," to group thousands and "." for decimals ("1,250.00" = 1250).',
    '- The buyer appears next to "SOLD TO", "SHIP TO", "BILL TO" or "CUSTOMER"; the vendor is the distributor whose name heads the document (Sysco, US Foods, Restaurant Depot, Performance Foodservice, a produce house…).',
    '- The customer\'s name may be printed LARGER than the vendor\'s (a big SHIP TO block): size does not decide. The vendor is the party whose address, phone and "Remit To" appear in the header or the footer together with the invoice number. An EIN / Federal Tax ID ("12-3456789") or a resale / sales tax permit number goes into "vendorTaxId" or "buyerTaxId" by whose block it is printed in.',
    '- "#" after a number is pounds ("25#" = 25 lb). "#10" after a slash or next to "CAN" is a CAN SIZE, not a weight: "6/#10 CAN" is one case of six #10 cans → unit "case", packQty 6, packUnit "each".',
    '- Pack sizes read COUNT/SIZE: "4/5 LB" is 4 bags of 5 lb (packQty 20, packUnit "lb"); "12/32 OZ" is 12 units of 32 oz (packQty 24, packUnit "lb"); "24/16 FLOZ" is 24 bottles of 16 fl oz (packQty 3, packUnit "gal").',
    '- PAYROLL ("docType" "payslip"): a "Pay Stub" / "Earnings Statement" / "Pay Statement" is one employee\'s; a "Payroll Register" / "Payroll Summary" / "Payroll Journal" (Gusto, ADP, Paychex, QuickBooks, Square Payroll, Toast Payroll…) covers everyone — use its TOTAL / company totals row. "Gross Pay" / "Total Earnings" is the gross, "Net Pay" the net paid, and the employer cost is the gross plus "Employer Taxes" / "Company Taxes" (employer Social Security and Medicare, FUTA, SUTA) — the "Total Payroll Cost" / "Total Employer Cost" when printed. Employee taxes and deductions are inside the gross, never added. Never copy a name, employee ID, SSN (or its last four digits), address or bank account.',
    '- "CS" / "CA" = case, "EA" = each, "DZ" = dozen, "LB" = lb, "OZ" = oz, "GAL" = gal, "BG"/"BAG" and "BX" = box, "CT"/"PK" = case.',
    '- Catch-weight lines bill by weight ("1 CS  38.6 LB @ 3.29/LB"): qty is the billed weight in lb, unit "lb", unitPrice the per-lb price.',
    '- "Sales Tax", "Fuel Surcharge", "Delivery Charge", "CRV", "Bottle Deposit" and "Pallet Fee" are not products: skip them as lines. Report "Sales Tax" in "taxes" (kind "sales", with the printed rate and taxable amount when shown) and each fee, surcharge or deposit printed between the subtotal and the total in "taxes" with kind "other" and rate null.',
    '- Items marked "T" / "TX" / "*" in a tax column are the taxable ones: copy the printed sales tax rate into their "taxRate"; untaxed items get null.',
  ].join("\n"),
  nonProductLineNames: ["Sales Tax", "Tax", "Fuel Surcharge", "Delivery Charge", "Delivery Fee", "CRV", "Bottle Deposit", "Pallet Fee"],
  // Federal Employer Identification Number: 12-3456789.
  taxIdLabel: "EIN",
  taxIdPattern: "^\\d{9}$",
  taxIdExample: "12-3456789",
  // Purchases for resale are exempt under a resale certificate (food, drinks,
  // alcohol); cleaning supplies, paper goods and everything else are taxed
  // at the local rate the invoice prints ("taxed" — there is no one US rate).
  purchaseTax: {
    kind: "sales",
    default: "taxed",
    categories: { produce: 0, meat: 0, poultry: 0, seafood: 0, dairy: 0, bakery: 0, dry: 0, beverage: 0, alcohol: 0, cleaning: "taxed", other: "taxed" },
  },
  // Stripe's us_ein shape: 12-3456789.
  stripeTaxId: { type: "us_ein", format: (n) => (n.length === 9 ? `${n.slice(0, 2)}-${n.slice(2)}` : n) },
};
