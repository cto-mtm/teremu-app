import { z } from "zod";
import { card, type ToolRow } from "@mtmcya/assistant";
import { categorySchema, hasTaxBlock, normalizeName, pairSubcategory, RANGES, settingsCardSchema, subcategorySchema, unitSchema } from "@teremu/shared";
import type { TaxLine } from "../models.js";
import { sumTaxes } from "../taxes.js";
import { dishCosts } from "./code/dishCost.js";
import { priceChanges } from "./code/priceChange.js";
import { invoiceLines } from "./code/invoiceLines.js";
import { vendors } from "./code/vendors.js";
import { getCounts } from "./code/counts.js";
import { getAppHelp } from "./code/appHelp.js";
import { getRestaurantListing } from "./code/listing.js";
import { ingredientsByCategory } from "./code/byCategory.js";
import { taxSummary } from "./code/taxSummary.js";
import { lowStock } from "./code/groceryTools.js";
import { foodBeverageCost } from "./code/foodBeverage.js";
import { costImpact, sales, vendorPrices } from "./code/insights.js";
import { bankStatus, posStatus } from "./code/status.js";

/**
 * The assistant's capabilities, as data. Each row is a `query` the engine
 * runs itself (tenant-scoped by the `{tenant}` path), a `handoff` to a
 * screen, or — only where a query cannot express it — a `code` tool.
 * Permissions are `<area>:<read|write>` over the member perms areas in
 * @teremu/shared `permsSchema`; `permissionList()` in api.ts emits them.
 *
 * Output schemas are allow-lists: what the model (and the card) may see.
 * Every money field is in the restaurant's BASE currency
 * (docs/multi-currency.md); the manifest's `facts` tell the model which
 * one it is. Labels are per locale (`{ es, en }`, docs/us-market-
 * readiness.md A11): the package resolves row labels for the request's
 * locale on the server and card labels in the client, so an English
 * user never sees a Spanish table header.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Firestore prefix-range upper bound: the highest code point (U+F8FF).
// A range [key, key + PREFIX_END) matches every value that starts with
// `key` (`nameKey` '>=' key AND '<' key+PREFIX_END). Written as a named
// constant because the raw character is invisible in editors/diffs.
const PREFIX_END = '\uf8ff';

/** A stored category, or "other" for docs written before categories existed. */
const categoryOrOther = categorySchema.catch("other");

const IngredientRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "ingredient" })),
  name: z.string().meta(card({ label: { es: "Ingrediente", en: "Ingredient" } })),
  unit: z.string().meta(card({ label: { es: "Unidad", en: "Unit" } })),
  category: categorySchema.meta(card({ label: { es: "Categoría", en: "Category" }, format: "badge" })),
  subcategory: subcategorySchema.nullable().meta(card({ label: { es: "Tipo", en: "Kind" }, format: "badge" })),
  price: z.number().nullable().meta(card({ label: { es: "Precio", en: "Price" }, format: "money" })),
  prevPrice: z.number().nullable().meta(card({ label: { es: "Anterior", en: "Previous" }, format: "money" })),
  vendor: z.string().nullable().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  stock: z.number().meta(card({ label: { es: "Stock", en: "Stock" }, format: "number" })),
});

/** A pantry ingredient in a category listing (listIngredientsByCategory).
 *  `value` = stock × last price. The first row alone carries the hidden
 *  aggregates over EVERY match (rows shown are capped): the card stays a
 *  table, the model reads the true count and stock value. */
export const CategoryIngredientRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "ingredient" })),
  name: z.string().max(60).meta(card({ label: { es: "Ingrediente", en: "Ingredient" } })),
  subcategory: subcategorySchema.nullable().meta(card({ label: { es: "Tipo", en: "Kind" }, format: "badge" })),
  stock: z.number().meta(card({ label: { es: "Stock", en: "Stock" }, format: "number" })),
  unit: z.string().meta(card({ label: { es: "Unidad", en: "Unit" } })),
  price: z.number().nullable().meta(card({ label: { es: "Último precio", en: "Last price" }, format: "money" })),
  value: z.number().nullable().meta(card({ label: { es: "Valor stock", en: "Stock value" }, format: "money" })),
  vendor: z.string().max(40).nullable().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  matchCount: z.number().optional().describe("First row only: how many ingredients match in total").meta(card({ hidden: true })),
  totalValue: z.number().optional().describe("First row only: stock value of every match").meta(card({ hidden: true })),
});
export type CategoryIngredientRowT = z.infer<typeof CategoryIngredientRow>;

export const DishCostRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "dish" })),
  name: z.string().meta(card({ label: { es: "Plato", en: "Dish" } })),
  price: z.number().meta(card({ label: { es: "Precio", en: "Price" }, format: "money" })),
  cost: z.number().meta(card({ label: { es: "Coste", en: "Cost" }, format: "money" })),
  foodCost: z.number().meta(card({ hidden: true })),
  laborCost: z.number().meta(card({ hidden: true })),
  marginPct: z.number().nullable().meta(card({ label: { es: "Margen %", en: "Margin %" }, format: "number" })),
  targetMarginPct: z.number().meta(card({ label: { es: "Objetivo %", en: "Target %" }, format: "number" })),
  incomplete: z.boolean().meta(card({ hidden: true })),
  estimated: z.boolean().meta(card({ hidden: true })),
});
export type DishCostRowT = z.infer<typeof DishCostRow>;

/** A pantry ingredient whose rolling price moved (getPriceChanges). Shares
 *  IngredientRow's shape; adds the move and when it landed. */
export const PriceChangeRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "ingredient" })),
  name: z.string().meta(card({ label: { es: "Ingrediente", en: "Ingredient" } })),
  unit: z.string().meta(card({ label: { es: "Unidad", en: "Unit" } })),
  price: z.number().meta(card({ label: { es: "Precio", en: "Price" }, format: "money" })),
  prevPrice: z.number().meta(card({ label: { es: "Anterior", en: "Previous" }, format: "money" })),
  changePct: z.number().nullable().meta(card({ label: { es: "Variación %", en: "Change %" }, format: "number" })),
  vendor: z.string().nullable().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  changedAt: z.number().meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
});
export type PriceChangeRowT = z.infer<typeof PriceChangeRow>;

/** One line of an approved invoice (getInvoiceLineItems). Money is base
 *  currency (unit price derived from baseUnitPrice when present). `net` /
 *  `tax` only when the document printed a totals block (#7): the line
 *  net of discount and tax, and its tax when its rate is known. */
export const InvoiceLineRow = z.object({
  name: z.string().meta(card({ label: { es: "Concepto", en: "Item" } })),
  qty: z.number().meta(card({ label: { es: "Cantidad", en: "Qty" }, format: "number" })),
  unit: z.string().meta(card({ label: { es: "Unidad", en: "Unit" } })),
  unitPrice: z.number().meta(card({ label: { es: "Precio ud.", en: "Unit price" }, format: "money" })),
  total: z.number().meta(card({ label: { es: "Total", en: "Total" }, format: "money" })),
  net: z.number().nullable().meta(card({ label: { es: "Neto", en: "Net" }, format: "money" })),
  tax: z.number().nullable().meta(card({ label: { es: "Impuesto", en: "Tax" }, format: "money" })),
});
export type InvoiceLineRowT = z.infer<typeof InvoiceLineRow>;

/** A vendor derived from approved invoices (getVendors), with optional contact. */
export const VendorRow = z.object({
  key: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "vendor" })),
  name: z.string().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  spend: z.number().meta(card({ label: { es: "Gasto total", en: "Total spend" }, format: "money" })),
  deliveries: z.number().meta(card({ label: { es: "Entregas", en: "Deliveries" }, format: "number" })),
  lastOrder: z.string().nullable().meta(card({ label: { es: "Último pedido", en: "Last order" }, format: "date" })),
  email: z.string().nullable().meta(card({ label: { es: "Email", en: "Email" } })),
  phone: z.string().nullable().meta(card({ label: { es: "Teléfono", en: "Phone" } })),
});
export type VendorRowT = z.infer<typeof VendorRow>;

/** Ingredients about to run out (getLowStock): the Pantry grocery sheet's rows.
 *  Days of stock and a quantity to order only; never the sales behind them.
 *  With `vendor`, only theirs, and the first row says whether a contact is saved. */
export const LowStockRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "ingredient" })),
  name: z.string().max(60).meta(card({ label: { es: "Ingrediente", en: "Ingredient" } })),
  stock: z.number().meta(card({ label: { es: "Stock", en: "Stock" }, format: "number" })),
  unit: z.string().meta(card({ label: { es: "Unidad", en: "Unit" } })),
  daysLeft: z.number().meta(card({ label: { es: "Días que quedan", en: "Days left" }, format: "number" })),
  suggestedQty: z.number().meta(card({ label: { es: "Pedir", en: "Order" }, format: "number" })),
  vendor: z.string().max(40).nullable().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  hasEmail: z.boolean().optional().describe("With `vendor`, first row: an email is saved for them").meta(card({ hidden: true })),
  hasPhone: z.boolean().optional().describe("With `vendor`, first row: a phone is saved for them").meta(card({ hidden: true })),
});
export type LowStockRowT = z.infer<typeof LowStockRow>;

/** What sells (getSales): one row per dish, weekday or week. The first row
 *  alone carries the period and how many sales days it holds (hidden). */
export const SalesRow = z.object({
  key: z.string().meta(card({ hidden: true })),
  label: z.string().max(60).meta(card({ label: { es: "Qué", en: "What" } })),
  plates: z.number().nullable().meta(card({ label: { es: "Platos", en: "Plates" }, format: "number" })),
  sales: z.number().nullable().meta(card({ label: { es: "Ventas", en: "Sales" }, format: "money" })),
  avgPerDay: z.number().nullable().meta(card({ label: { es: "Media por día", en: "Average day" }, format: "money" })),
  from: z.string().optional().meta(card({ hidden: true })),
  to: z.string().optional().meta(card({ hidden: true })),
  cappedFrom: z.string().nullable().optional().describe("Plan history or the 366-day maximum cut the period here").meta(card({ hidden: true })),
  salesDays: z.number().optional().describe("Days with sales in the period; 0 = no sales data, say so").meta(card({ hidden: true })),
});
export type SalesRowT = z.infer<typeof SalesRow>;

/** A document waiting in Triage (getTriageQueue). */
const TriageRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "invoice" })),
  vendorName: z.string().nullable().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  invoiceDate: z.string().nullable().meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
  docType: z.string().meta(card({ label: { es: "Tipo", en: "Type" }, format: "badge" })),
  total: z.number().nullable().meta(card({ hidden: true })),
  currency: z.string().nullable().describe("The document's own currency (not converted yet)").meta(card({ hidden: true })),
});

/** A POS connection (getPosStatus), as the Settings card shows it. */
export const PosStatusRow = z.object({
  provider: z.string().meta(card({ label: { es: "TPV", en: "POS" }, format: "badge" })),
  status: z.string().describe("active | pending_location | needs_reauth | disconnected | not_connected").meta(card({ label: { es: "Estado", en: "Status" }, format: "badge" })),
  location: z.string().max(80).nullable().meta(card({ label: { es: "Local", en: "Location" } })),
  lastSalesSync: z.string().nullable().meta(card({ label: { es: "Ventas al día hasta", en: "Sales synced" }, format: "datetime" })),
  importing: z.boolean().describe("The first sales import is still running").meta(card({ hidden: true })),
  toConfirm: z.number().describe("Products and sections waiting on the POS review page").meta(card({ label: { es: "Por confirmar", en: "To confirm" }, format: "number" })),
  salesSync: z.string().describe("live = every few minutes; daily = once each morning (Free)").meta(card({ hidden: true })),
});
export type PosStatusRowT = z.infer<typeof PosStatusRow>;

/** One month of the bank reconciliation (getBankStatus), as /bank shows it. */
export const BankStatusRow = z.object({
  month: z.string().meta(card({ label: { es: "Mes", en: "Month" } })),
  payments: z.number().meta(card({ label: { es: "Pagos", en: "Payments" }, format: "number" })),
  matched: z.number().meta(card({ label: { es: "Con documento", en: "Matched" }, format: "number" })),
  suggested: z.number().describe("Matches waiting for a confirmation").meta(card({ hidden: true })),
  paidNoReceipt: z.number().meta(card({ label: { es: "Sin factura", en: "No receipt" }, format: "number" })),
  paidNoReceiptAmount: z.number().meta(card({ label: { es: "Importe sin factura", en: "Amount, no receipt" }, format: "money" })),
  receiptNotPaid: z.number().meta(card({ label: { es: "Facturas sin pagar", en: "Unpaid invoices" }, format: "number" })),
  receiptNotPaidAmount: z.number().meta(card({ hidden: true })),
  accounts: z.number().meta(card({ hidden: true })),
  statementsThrough: z.string().nullable().describe("Last day any statement covers").meta(card({ hidden: true })),
});
export type BankStatusRowT = z.infer<typeof BankStatusRow>;

/** What each vendor charged for one ingredient (compareVendors), cheapest last price first. */
export const VendorPriceRow = z.object({
  key: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "vendor" })),
  vendor: z.string().max(60).meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  ingredient: z.string().max(60).meta(card({ hidden: true })),
  lastPrice: z.number().meta(card({ label: { es: "Último precio", en: "Last price" }, format: "money" })),
  lastDate: z.string().meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
  lowestPrice: z.number().meta(card({ label: { es: "Mínimo", en: "Lowest" }, format: "money" })),
  unit: z.string().meta(card({ label: { es: "Unidad", en: "Unit" } })),
  deliveries: z.number().meta(card({ hidden: true })),
});
export type VendorPriceRowT = z.infer<typeof VendorPriceRow>;

/** A dish an ingredient's price moves (getCostImpact). The first row alone
 *  carries the ingredient, the two prices and how many dishes it touches. */
export const CostImpactRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "dish" })),
  name: z.string().max(80).meta(card({ label: { es: "Plato", en: "Dish" } })),
  price: z.number().meta(card({ hidden: true })),
  costBefore: z.number().meta(card({ label: { es: "Coste antes", en: "Cost before" }, format: "money" })),
  costAfter: z.number().meta(card({ label: { es: "Coste después", en: "Cost after" }, format: "money" })),
  marginBefore: z.number().nullable().meta(card({ label: { es: "Margen antes %", en: "Margin before %" }, format: "number" })),
  marginAfter: z.number().nullable().meta(card({ label: { es: "Margen después %", en: "Margin after %" }, format: "number" })),
  ingredient: z.string().optional().meta(card({ hidden: true })),
  priceBefore: z.number().optional().meta(card({ hidden: true })),
  priceAfter: z.number().optional().meta(card({ hidden: true })),
  whatIf: z.boolean().optional().describe("true = a simulated change; false = its last real price change").meta(card({ hidden: true })),
  dishesAffected: z.number().optional().meta(card({ hidden: true })),
});
export type CostImpactRowT = z.infer<typeof CostImpactRow>;

/** POST /revenue and POST /expenses, as the model drafts them for the user to confirm. */
const ProposedRevenue = z.object({
  date: z.string().regex(DATE).describe("YYYY-MM-DD").meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
  amount: z.number().min(0).describe("Total sales of that day, base currency").meta(card({ label: { es: "Ventas", en: "Sales" }, format: "money" })),
});
const ProposedExpense = z.object({
  date: z.string().regex(DATE).describe("YYYY-MM-DD").meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
  amount: z.number().positive().describe("Base currency").meta(card({ label: { es: "Importe", en: "Amount" }, format: "money" })),
  tag: z.string().min(1).max(40).describe("What it is: rent, electricity, cleaning…").meta(card({ label: { es: "Etiqueta", en: "Tag" }, format: "badge" })),
  vendorName: z.string().max(80).optional().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  note: z.string().max(200).optional().meta(card({ label: { es: "Nota", en: "Note" } })),
});

/** How much data the restaurant has (getCounts): one row of totals. */
export const CountsRow = z.object({
  approvedInvoices: z.number().meta(card({ label: { es: "Facturas aprobadas", en: "Approved invoices" }, format: "number" })),
  pendingInvoices: z.number().meta(card({ label: { es: "En triage", en: "In triage" }, format: "number" })),
  dishes: z.number().meta(card({ label: { es: "Platos activos", en: "Active dishes" }, format: "number" })),
  ingredients: z.number().meta(card({ label: { es: "Ingredientes", en: "Ingredients" }, format: "number" })),
});
export type CountsRowT = z.infer<typeof CountsRow>;

/** One product-help topic (getAppHelp): what a screen/feature does, the
 *  steps to do it, where it is, and the handoff that opens it (code/appHelp.ts). */
export const AppHelpRow = z.object({
  topic: z.string().meta(card({ label: { es: "Función", en: "Feature" } })),
  does: z.string().meta(card({ label: { es: "Qué hace", en: "What it does" } })),
  actions: z.string().nullable().meta(card({ label: { es: "Cómo", en: "How" } })),
  where: z.string().meta(card({ label: { es: "Dónde", en: "Where" }, format: "badge" })),
  open: z.string().nullable().meta(card({ hidden: true })),
});
export type AppHelpRowT = z.infer<typeof AppHelpRow>;

/** Purchase tax of a period, one row per rate (getTaxSummary). The first
 *  row alone carries the period (shown) and the totals (hidden). */
export const TaxSummaryRow = z.object({
  period: z.string().optional().describe("First row: from – to").meta(card({ label: { es: "Periodo", en: "Period" } })),
  rate: z.number().nullable().describe("Percent points; null = no rate printed").meta(card({ label: { es: "Tipo %", en: "Rate %" }, format: "number" })),
  base: z.number().meta(card({ label: { es: "Base imponible", en: "Taxable base" }, format: "money" })),
  amount: z.number().meta(card({ label: { es: "Cuota", en: "Tax" }, format: "money" })),
  from: z.string().optional().meta(card({ hidden: true })),
  to: z.string().optional().meta(card({ hidden: true })),
  totalTax: z.number().optional().describe("First row: tax paid in the period, all rates").meta(card({ hidden: true })),
  documents: z.number().optional().meta(card({ hidden: true })),
  missingDocuments: z
    .number()
    .optional()
    .describe("First row: approved documents with no tax breakdown, NOT in totalTax; when > 0 the total is incomplete, say so")
    .meta(card({ hidden: true })),
  missingTotal: z.number().optional().describe("First row: gross total of those documents").meta(card({ hidden: true })),
  cappedFrom: z.string().nullable().optional().describe("Plan history cut the period here").meta(card({ hidden: true })),
});
export type TaxSummaryRowT = z.infer<typeof TaxSummaryRow>;

/** Food vs beverage cost over a period (getFoodBeverageCost): one row. */
export const FoodBeverageRow = z.object({
  from: z.string().meta(card({ label: { es: "Desde", en: "From" }, format: "date" })),
  to: z.string().meta(card({ label: { es: "Hasta", en: "To" }, format: "date" })),
  revenue: z.number().meta(card({ label: { es: "Ventas", en: "Sales" }, format: "money" })),
  purchases: z.number().meta(card({ label: { es: "Compras netas", en: "Net purchases" }, format: "money" })),
  foodCostPct: z.number().nullable().meta(card({ label: { es: "Costo de comida %", en: "Food cost %" }, format: "number" })),
  foodSpend: z.number().meta(card({ hidden: true })),
  beverageSpend: z.number().meta(card({ label: { es: "Compras bebida", en: "Beverage spend" }, format: "money" })),
  beveragePct: z.number().nullable().meta(card({ label: { es: "Bebidas %", en: "Beverage %" }, format: "number" })),
  beverageBasis: z.enum(["drinks", "total"]).describe("drinks = over drinks sales; total = over all sales").meta(card({ hidden: true })),
  beverageRevenue: z.number().meta(card({ hidden: true })),
  suppliesSpend: z.number().meta(card({ hidden: true })),
  cappedFrom: z.string().nullable().describe("Period cut here: plan history or the 366-day maximum").meta(card({ hidden: true })),
  truncated: z.boolean().describe("A read hit its limit: the figures may be partial; say so").meta(card({ hidden: true })),
});
export type FoodBeverageRowT = z.infer<typeof FoodBeverageRow>;

const InvoiceRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "invoice" })),
  vendorName: z.string().nullable().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  invoiceDate: z.string().nullable().meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
  docType: z.string().meta(card({ label: { es: "Tipo", en: "Type" }, format: "badge" })),
  total: z.number().nullable().meta(card({ label: { es: "Total", en: "Total" }, format: "money" })),
  // Only when the document printed a totals block (#7); base currency.
  // `tax` = every printed tax row (surcharge in, withholding out).
  net: z.number().nullable().meta(card({ label: { es: "Neto", en: "Net" }, format: "money" })),
  tax: z.number().nullable().meta(card({ label: { es: "Impuesto", en: "Tax" }, format: "money" })),
  expenseTag: z.string().nullable().meta(card({ label: { es: "Gasto", en: "Expense" }, format: "badge" })),
});

const RevenueRow = z.object({
  date: z.string().meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
  amount: z.number().meta(card({ label: { es: "Ventas", en: "Sales" }, format: "money" })),
});

const ExpenseRow = z.object({
  date: z.string().meta(card({ label: { es: "Fecha", en: "Date" }, format: "date" })),
  amount: z.number().meta(card({ label: { es: "Importe", en: "Amount" }, format: "money" })),
  tag: z.string().meta(card({ label: { es: "Etiqueta", en: "Tag" }, format: "badge" })),
  vendorName: z.string().nullable().meta(card({ label: { es: "Proveedor", en: "Vendor" } })),
  // The scanned bill it was approved from links to that document, like an
  // invoice row's id; null = a manual entry, or a member without triage
  // access (the card renders a null entity as plain text, no link).
  invoiceId: z.string().nullable().meta(card({ label: { es: "Documento", en: "Document" }, entity: "invoice" })),
});

/** The restaurant's public profile (getRestaurantListing): owner-confirmed
 *  contact details (stored) plus the live Google rating / open-now (never
 *  stored; null when no place is linked or the daily lookup cap is hit). */
export const ListingRow = z.object({
  address: z.string().max(200).nullable().meta(card({ label: { es: "Dirección", en: "Address" } })),
  phone: z.string().max(40).nullable().meta(card({ label: { es: "Teléfono", en: "Phone" } })),
  hours: z.string().max(400).nullable().meta(card({ label: { es: "Horario", en: "Hours" } })),
  rating: z.number().nullable().meta(card({ label: { es: "Valoración Google", en: "Google rating" }, format: "number" })),
  reviewCount: z.number().nullable().meta(card({ label: { es: "Reseñas", en: "Reviews" }, format: "number" })),
  openNow: z.boolean().nullable().meta(card({ label: { es: "Abierto ahora", en: "Open now" }, format: "badge" })),
  googleLinked: z.boolean().meta(card({ hidden: true })),
});
export type ListingRowT = z.infer<typeof ListingRow>;

/** One owner-written note (getRestaurantNotes) — free text, capped. */
const NoteRow = z.object({
  text: z.string().max(200).meta(card({ label: { es: "Nota", en: "Note" } })),
});

/** A dish or prep as the menu-setup interview needs it (listMenuItems). */
const MenuItemRow = z.object({
  id: z.string().meta(card({ label: { es: "Ver", en: "Open" }, entity: "dish" })),
  name: z.string().meta(card({ label: { es: "Nombre", en: "Name" } })),
  kind: z.enum(["dish", "prep"]).meta(card({ label: { es: "Tipo", en: "Type" }, format: "badge" })),
  price: z.number().meta(card({ label: { es: "Precio", en: "Price" }, format: "money" })),
  recipeLines: z.number().meta(card({ label: { es: "Ingredientes", en: "Ingredients" }, format: "number" })),
});

/**
 * The bodies of POST /ingredients and POST /menu-items, as the model
 * drafts them in the menu-setup interview (prompt.md). The endpoints
 * validate and strip; the card shows exactly this.
 */
const ProposedIngredient = z.object({
  name: z.string().min(1).max(80).meta(card({ label: { es: "Ingrediente", en: "Ingredient" } })),
  unit: unitSchema.describe("Unit it is bought and stocked in (kg, L, each…)").meta(card({ label: { es: "Unidad", en: "Unit" } })),
  category: categorySchema.meta(card({ label: { es: "Categoría", en: "Category" }, format: "badge" })),
});

const ProposedRecipeLine = z
  .object({
    ingredientId: z.string().optional().describe("Pantry ingredient id (searchIngredients / proposeIngredient)"),
    subItemId: z.string().optional().describe("Id of a prep used inside this recipe (listMenuItems)"),
    name: z.string().max(80).describe("The ingredient or prep name, for the confirmation card"),
    qty: z.number().positive().describe("Amount per plate (dish) or per batch (prep)"),
    unit: unitSchema.optional().describe("Unit of qty, e.g. g while the ingredient is stocked in kg"),
  })
  .refine((l) => !!l.ingredientId !== !!l.subItemId, { message: "exactly one of ingredientId / subItemId" });

const ProposedMenuItem = z.object({
  kind: z.enum(["dish", "prep"]).describe("dish = sold on the menu; prep = a batch made in advance and used inside dishes"),
  name: z.string().min(1).max(80),
  price: z.number().min(0).describe("Menu price in the base currency; 0 for a prep"),
  targetMarginPct: z.number().min(0).max(100).describe("Target margin %; 70 if the user has no target; 0 for a prep"),
  prepMinutes: z.number().min(0).max(600).optional().describe("Hands-on kitchen minutes per plate (dish) or per batch (prep)"),
  yield: z
    .object({ qty: z.number().positive(), unit: unitSchema })
    .optional()
    .describe("Required for a prep: what one batch makes, e.g. 3 L"),
  recipe: z.array(ProposedRecipeLine).min(1).max(40),
  active: z.literal(true).describe("Always true"),
});

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" ? v : null);

export const tools: ToolRow[] = [
  {
    kind: "query",
    name: "searchIngredients",
    label: { es: "Ingredientes", en: "Ingredients" },
    description: "Find pantry ingredients by (the start of) their name: last price, previous price, unit, vendor and theoretical stock.",
    permission: "pantry:read",
    // Prefix match on the normalized `nameKey` the API already stores; the
    // engine resolves `$input.*` against this transformed shape.
    input: z
      .object({ text: z.string().min(2).max(60).describe("Beginning of the ingredient name, e.g. 'tomate'") })
      .transform(({ text }) => {
        const key = normalizeName(text);
        return { text, key, keyEnd: key + PREFIX_END };
      }),
    query: {
      collection: "restaurants/{tenant}/ingredients",
      where: [
        ["nameKey", ">=", "$input.key"],
        ["nameKey", "<", "$input.keyEnd"],
      ],
      orderBy: ["nameKey", "asc"],
      limit: 20,
      map: (d) => {
        // Pre-category docs are "other" (ingredientDocSchema's .catch); a
        // subcategory that does not pair with the category is null
        // (pairSubcategory, the same rule as listIngredientsByCategory).
        const category = categoryOrOther.parse(d.category);
        return {
          id: d.id,
          name: String(d.name ?? ""),
          unit: String(d.unit ?? ""),
          category,
          subcategory: pairSubcategory(category, str(d.subcategory)),
          price: num(d.lastUnitPrice),
          prevPrice: num(d.prevUnitPrice),
          vendor: str(d.lastVendorName),
          stock: num(d.theoreticalQty) ?? 0,
        };
      },
    },
    output: z.array(IngredientRow),
  },
  {
    // Code, not query: count and stock value aggregate every match, and
    // pre-category docs read as "other" (code/byCategory.ts).
    kind: "code",
    name: "listIngredientsByCategory",
    label: { es: "Ingredientes por categoría", en: "Ingredients by category" },
    description:
      "Count and list pantry ingredients of a category or subcategory, with stock, price, vendor and stock value: 'cuántos vinos tenemos', 'qué cervezas hay', 'how many wines'.",
    permission: "pantry:read",
    input: z.object({
      category: categorySchema.optional().describe("Omit for the whole pantry"),
      subcategory: subcategorySchema.optional().describe("Implies its category"),
      inStockOnly: z.boolean().optional().describe("Only stock > 0"),
    }),
    output: z.array(CategoryIngredientRow),
    execute: ingredientsByCategory,
  },
  {
    kind: "code",
    name: "getPriceChanges",
    label: { es: "Cambios de precio", en: "Price changes" },
    description:
      "Pantry ingredients whose price moved since a date: up, down or either, biggest move first. Use for 'what got more expensive this month' and vendor price-hike questions.",
    permission: "pantry:read",
    input: z.object({
      from: z.string().regex(DATE).describe("Only changes on/after this date, YYYY-MM-DD"),
      direction: z.enum(["up", "down", "any"]).default("any"),
      limit: z.number().int().min(1).max(20).default(10),
    }),
    output: z.array(PriceChangeRow),
    execute: priceChanges,
  },
  {
    kind: "code",
    name: "getDishCosts",
    label: { es: "Coste de platos", en: "Dish costs" },
    description:
      "Plate cost and margin of menu dishes (escandallo): by dish name, or ranked by margin (lowest = least profitable, highest = most profitable). The only source of dish cost.",
    permission: "menu:read",
    input: z.object({
      name: z.string().min(2).max(80).optional().describe("Part of a dish name; omit for a ranking"),
      order: z.enum(["lowestMargin", "highestMargin", "name"]).default("lowestMargin"),
      limit: z.number().int().min(1).max(20).default(10),
    }),
    output: z.array(DishCostRow),
    execute: dishCosts,
  },
  {
    kind: "query",
    name: "getRecentInvoices",
    label: { es: "Facturas recientes", en: "Recent invoices" },
    description: "The 20 most recent approved supplier invoices and delivery notes, newest first: vendor, date, base-currency total, and net and all printed taxes when shown. A payslip row is payroll (figures only).",
    permission: "triage:read",
    input: z.object({}),
    query: {
      collection: "restaurants/{tenant}/invoices",
      where: [["status", "==", "approved"]],
      orderBy: ["createdAt", "desc"],
      limit: 20,
      map: (d) => {
        // The printed block in base currency: the base twins, written only
        // when the document was converted (docs/multi-currency.md).
        const taxes = Array.isArray(d.taxes) ? (d.taxes as Array<Record<string, unknown>>) : [];
        const block = hasTaxBlock({ subtotal: num(d.subtotal), taxes });
        return {
          id: d.id,
          // A payslip (#16) has no vendor: the row says what it is instead.
          vendorName: d.docType === "payslip" ? "Nómina / Payslip" : str(d.vendorName),
          invoiceDate: str(d.invoiceDate),
          docType: String(d.docType ?? "invoice"),
          total: num(d.baseTotal) ?? num(d.total),
          net: block ? (num(d.baseSubtotal) ?? num(d.subtotal)) : null,
          tax: taxes.length
            ? sumTaxes(taxes.map((t) => ({ amount: num(t.baseAmount) ?? num(t.amount) ?? 0, kind: t.kind as TaxLine["kind"] })))
            : null,
          expenseTag: str(d.expenseTag),
        };
      },
    },
    output: z.array(InvoiceRow),
  },
  {
    kind: "code",
    name: "getInvoiceLineItems",
    label: { es: "Líneas de factura", en: "Invoice lines" },
    description:
      "Line items of one approved invoice (id from getRecentInvoices): what was bought, quantity, base-currency unit price and total.",
    permission: "triage:read",
    input: z.object({ id: z.string().describe("Invoice id from getRecentInvoices") }),
    output: z.array(InvoiceLineRow),
    execute: invoiceLines,
  },
  {
    // Code: an aggregate over a period, read by the SAME function as GET
    // /taxes (invoiceView.ts taxesPaid -> @teremu/shared sumTaxesPaid).
    kind: "code",
    name: "getTaxSummary",
    label: { es: "IVA soportado", en: "Tax paid" },
    description:
      "Purchase tax paid (IVA soportado, sales tax) by rate for a calendar quarter or year: '¿cuánto IVA he pagado este trimestre?'. State the period, any cappedFrom and any missingDocuments (not included). To file the last quarter, pass a day in it.",
    permission: "finance:read",
    input: z.object({
      period: z.enum(["quarter", "year"]).default("quarter"),
      day: z.string().regex(DATE).optional().describe("Any day in the period; omit = the current one (Pulse shows the previous quarter in its first 20 days)"),
    }),
    output: z.array(TaxSummaryRow),
    execute: taxSummary,
  },
  {
    // Code: invoices x ingredients x menu x revenue, through the Pulse
    // cards' own @teremu/shared functions (code/foodBeverage.ts).
    kind: "code",
    name: "getFoodBeverageCost",
    label: { es: "Costo de comida y bebida", en: "Food and beverage cost" },
    description:
      "Food cost % and beverage (drinks) cost % from net purchases and sales, as on Pulse: 'what's my beverage cost this month'. No dates = this month so far; max 366 days.",
    permission: "finance:read",
    input: z.object({
      range: z.enum(RANGES).optional().describe("Ignored when from/to are given"),
      from: z.string().regex(DATE).optional().describe("YYYY-MM-DD"),
      to: z.string().regex(DATE).optional().describe("YYYY-MM-DD"),
    }),
    output: z.array(FoodBeverageRow),
    execute: foodBeverageCost,
  },
  {
    kind: "code",
    name: "getVendors",
    label: { es: "Proveedores", en: "Vendors" },
    description:
      "Vendors from approved invoices: spend, deliveries, last order date, contact. By name or top by spend; excludes non-food expense bills.",
    permission: "vendors:read",
    input: z.object({
      name: z.string().min(2).max(80).optional().describe("Part of a vendor name; omit for the top vendors"),
      limit: z.number().int().min(1).max(20).default(10),
    }),
    output: z.array(VendorRow),
    execute: vendors,
  },
  {
    // Code: stock against the usage rate of recent sales, through the SAME
    // @teremu/shared groceryList the Pantry's sheet and banner use. With
    // `vendor` it is one vendor's order; Teremu sends nothing (the owner sends it from the sheet).
    kind: "code",
    name: "getLowStock",
    label: { es: "Lo que se acaba", en: "Running low" },
    description:
      "Ingredients running out soon at current sales: days left and how much to order. With `vendor`, the lines to order from them and whether their email/phone is saved.",
    permission: "pantry:read",
    input: z.object({
      withinDays: z.number().int().min(1).max(14).default(7),
      limit: z.number().int().min(1).max(30).default(15),
      vendor: z.string().min(2).max(80).optional(),
    }),
    output: z.array(LowStockRow),
    execute: lowStock,
  },
  {
    // Code: an aggregate of the revenue days (code/insights.ts).
    kind: "code",
    name: "getSales",
    label: { es: "Ventas", en: "Sales" },
    description: "What sells: plates by dish, or sales by weekday (average day) or week, over a period (default last 28 days).",
    permission: "finance:read",
    input: z.object({
      by: z.enum(["dish", "weekday", "week"]),
      from: z.string().regex(DATE).optional(),
      to: z.string().regex(DATE).optional(),
      limit: z.number().int().min(1).max(30).default(15),
    }),
    output: z.array(SalesRow),
    execute: sales,
  },
  {
    // Code: approved invoices' lines for one ingredient, grouped by vendor.
    kind: "code",
    name: "compareVendors",
    label: { es: "Precio por proveedor", en: "Price by vendor" },
    description: "What each vendor charged for one ingredient (last and lowest unit price, last year), cheapest first.",
    permission: "vendors:read",
    input: z.object({ ingredient: z.string().min(2).max(80) }),
    output: z.array(VendorPriceRow),
    execute: vendorPrices,
  },
  {
    // Code: plateCost on every dish at two prices of one ingredient.
    kind: "code",
    name: "getCostImpact",
    label: { es: "Impacto en platos", en: "Impact on dishes" },
    description: "Dishes an ingredient's price moves, with cost and margin before/after: its last real change, or a what-if changePct.",
    permission: "menu:read",
    input: z.object({
      ingredient: z.string().min(2).max(80),
      changePct: z.number().min(-90).max(500).optional(),
      limit: z.number().int().min(1).max(20).default(10),
    }),
    output: z.array(CostImpactRow),
    execute: costImpact,
  },
  {
    kind: "query",
    name: "getTriageQueue",
    label: { es: "Por revisar", en: "To review" },
    description: "Documents waiting for review in Triage, newest first.",
    permission: "triage:read",
    input: z.object({}),
    query: {
      collection: "restaurants/{tenant}/invoices",
      where: [["status", "==", "needs_review"]],
      orderBy: ["createdAt", "desc"],
      limit: 20,
      map: (d) => ({
        id: d.id,
        vendorName: d.docType === "payslip" ? "Nómina / Payslip" : str(d.vendorName),
        invoiceDate: str(d.invoiceDate),
        docType: String(d.docType ?? "invoice"),
        total: num(d.total),
        currency: str(d.currency),
      }),
    },
    output: z.array(TriageRow),
  },
  {
    // Code: the Settings POS card's own reader (pos/connections.ts listIntegrations).
    kind: "code",
    name: "getPosStatus",
    label: { es: "Estado del TPV", en: "POS status" },
    description: "The POS connection: status, location, when sales last synced, products to confirm.",
    permission: "integrations:read",
    input: z.object({}),
    output: z.array(PosStatusRow),
    execute: posStatus,
  },
  {
    // Code: the /bank page's own reader (bank/reconcile.ts reconciliationView).
    kind: "code",
    name: "getBankStatus",
    label: { es: "Banco", en: "Bank" },
    description: "Bank reconciliation of a month (default: the latest a statement covers): payments, matched, paid with no receipt, unpaid invoices.",
    permission: "finance:read",
    input: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional() }),
    output: z.array(BankStatusRow),
    execute: bankStatus,
  },
  {
    kind: "code",
    name: "getCounts",
    label: { es: "Tus datos en Teremu", en: "Your Teremu data" },
    description:
      "How much data the restaurant has: approved invoices, invoices waiting in triage, active dishes, ingredients.",
    permission: "triage:read",
    input: z.object({}),
    output: z.array(CountsRow),
    execute: getCounts,
  },
  {
    kind: "code",
    name: "getAppHelp",
    label: { es: "Cómo funciona Teremu", en: "How Teremu works" },
    description:
      "How Teremu itself works: what a screen or feature does and where it is. For 'what can you do', 'how does X work', 'where do I' and plan/billing/account questions.",
    permission: "app:read",
    input: z.object({
      topic: z.string().min(2).max(60).optional().describe("A screen or feature (e.g. 'grocery list', 'tax', 'team'); omit for an overview"),
    }),
    output: z.array(AppHelpRow),
    execute: getAppHelp,
  },
  {
    kind: "query",
    name: "getRevenue",
    label: { es: "Ventas", en: "Sales" },
    description: "Daily sales (revenue) from a start date, newest first, up to 90 days.",
    permission: "finance:read",
    input: z.object({ from: z.string().regex(DATE).describe("Start date inclusive, YYYY-MM-DD") }),
    query: {
      collection: "restaurants/{tenant}/revenue",
      where: [["date", ">=", "$input.from"]],
      orderBy: ["date", "desc"],
      limit: 90,
      map: (d) => ({ date: String(d.date), amount: num(d.amount) ?? 0 }),
    },
    output: z.array(RevenueRow),
  },
  {
    kind: "query",
    name: "getExpenses",
    label: { es: "Gastos", en: "Expenses" },
    description: "Tagged expenses (rent, utilities, non-food bills) from a start date, newest first, up to 90 rows.",
    permission: "finance:read",
    input: z.object({ from: z.string().regex(DATE).describe("Start date inclusive, YYYY-MM-DD") }),
    query: {
      collection: "restaurants/{tenant}/expenses",
      where: [["date", ">=", "$input.from"]],
      orderBy: ["date", "desc"],
      limit: 90,
      map: (d, ctx) => ({
        date: String(d.date),
        amount: num(d.amount) ?? 0,
        tag: String(d.tag ?? ""),
        vendorName: str(d.vendorName),
        // Linked only for someone who may open the document: the package
        // renders every entity id as a link, ungated, and /triage would
        // bounce a finance-only member.
        invoiceId: ctx.can("triage:read") ? str(d.invoiceId) : null,
      }),
    },
    output: z.array(ExpenseRow),
  },
  {
    // What the owner told the assistant at setup or in Settings
    // (docs/restaurant-listing.md): closing days, specialties, policies.
    // Owner-written text, never review text; capped and plain.
    kind: "query",
    name: "getRestaurantNotes",
    label: { es: "Notas del restaurante", en: "Restaurant notes" },
    description: "The owner's own notes about the restaurant (opening days, specialties, policies, anything they asked you to know).",
    permission: "menu:read",
    input: z.object({}),
    query: {
      collection: "restaurants/{tenant}/assistantNotes",
      orderBy: ["order", "asc"],
      limit: 20,
      map: (d) => ({ text: String(d.text ?? "").slice(0, 200) }),
    },
    output: z.array(NoteRow),
  },
  {
    // Owner-confirmed contact details from the restaurant doc plus a live
    // Places lookup for the rating (docs/restaurant-listing.md). Code: a
    // query cannot call the provider. Review text is never returned.
    kind: "code",
    name: "getRestaurantListing",
    label: { es: "Ficha del restaurante", en: "Restaurant listing" },
    description:
      "The restaurant's own address, phone and opening hours as the owner confirmed them, plus its current Google rating, review count and whether it is open now. Not review text.",
    permission: "menu:read",
    input: z.object({}),
    output: z.array(ListingRow),
    execute: getRestaurantListing,
  },
  {
    kind: "query",
    name: "listMenuItems",
    label: { es: "Carta", en: "Menu" },
    description: "Every active dish and prep on the menu with its id and how many recipe lines it has: use it before proposing one, to reuse a prep or avoid a duplicate.",
    permission: "menu:read",
    input: z.object({}),
    query: {
      collection: "restaurants/{tenant}/menuItems",
      // No orderBy: equality + order on another field would need a
      // composite index; the model reads the whole list anyway.
      where: [["active", "==", true]],
      limit: 100,
      map: (d) => ({
        id: d.id,
        name: String(d.name ?? ""),
        kind: d.kind === "prep" ? "prep" : "dish",
        price: num(d.price) ?? 0,
        recipeLines: Array.isArray(d.recipe) ? d.recipe.length : 0,
      }),
    },
    output: z.array(MenuItemRow),
  },
  {
    kind: "propose",
    name: "proposeIngredient",
    label: { es: "Añadir ingrediente", en: "Add ingredient" },
    description: "Add an ingredient the user cooks with that is not in the pantry yet (searchIngredients found nothing), so a recipe can use it.",
    permission: "pantry:write",
    input: ProposedIngredient,
    confirm: { method: "POST", path: "/ingredients" },
  },
  {
    kind: "propose",
    name: "proposeMenuItem",
    label: { es: "Añadir a la carta", en: "Add to the menu" },
    description: "Add a dish or a prep with its recipe, drafted from what the user told you in the menu-setup interview.",
    permission: "menu:write",
    input: ProposedMenuItem,
    confirm: { method: "POST", path: "/menu-items" },
  },
  {
    kind: "propose",
    name: "proposeRevenue",
    label: { es: "Registrar ventas", en: "Log sales" },
    description: "Log a day's total sales the user tells you (a day the POS does not already report).",
    permission: "finance:write",
    input: ProposedRevenue,
    confirm: { method: "POST", path: "/revenue" },
  },
  {
    kind: "propose",
    name: "proposeExpense",
    label: { es: "Registrar gasto", en: "Log expense" },
    description: "Log a non-food expense the user tells you (rent, electricity, cleaning), with a tag.",
    permission: "finance:write",
    input: ProposedExpense,
    confirm: { method: "POST", path: "/expenses" },
  },
  {
    kind: "handoff",
    name: "openScanner",
    label: { es: "Escanear factura", en: "Scan invoice" },
    description: "The user wants to scan, photograph or upload a supplier invoice, receipt or delivery note.",
    permission: "scan:write",
    input: z.object({}),
    to: "scanner",
  },
  {
    kind: "handoff",
    name: "openTriage",
    label: { es: "Revisar facturas", en: "Review invoices" },
    description: "The user wants to review, approve or fix scanned invoices waiting in triage.",
    permission: "triage:read",
    input: z.object({}),
    to: "triage",
  },
  {
    kind: "handoff",
    name: "openDish",
    label: { es: "Abrir plato", en: "Open dish" },
    description: "Open a dish card (ficha de plato) to edit its recipe or price.",
    permission: "menu:read",
    input: z.object({ id: z.string().describe("Dish id from getDishCosts") }),
    to: "dish",
  },
  {
    kind: "handoff",
    name: "openIngredient",
    label: { es: "Abrir ingrediente", en: "Open ingredient" },
    description: "Open an ingredient's pantry page (price history, stock).",
    permission: "pantry:read",
    input: z.object({ id: z.string().describe("Ingredient id from searchIngredients") }),
    to: "ingredient",
  },
  {
    kind: "handoff",
    name: "openVendor",
    label: { es: "Abrir proveedor", en: "Open vendor" },
    description: "Open a vendor's page (proveedor): their invoices, ingredients supplied, and contact.",
    permission: "vendors:read",
    input: z.object({ id: z.string().describe("Vendor key from getVendors") }),
    to: "vendor",
  },
  {
    // One row for every screen, sheet, tab and Settings card, so support
    // answers can END in the app at the right spot without a handoff row
    // per feature (the prompt prefix has a budget). The pages read
    // `?sheet=` / `?tab=` / `?card=` and open the sheet or scroll to the
    // card; getAppHelp's `open` field tells the model the exact call.
    kind: "handoff",
    name: "openScreen",
    label: { es: "Abrir en la app", en: "Open in the app" },
    description: "Open an app screen — optionally a sheet, tab or Settings card on it. getAppHelp's `open` gives the exact call.",
    permission: "app:read",
    input: z.object({
      screen: z.enum(["pulse", "scan", "import", "triage", "menu", "pantry", "vendors", "bank", "settings", "pricing", "setup"]),
      sheet: z.enum(["grocery", "plan", "add-ingredient", "revenue", "expense", "menu-scan", "new-dish", "new-prep"]).optional(),
      tab: z.enum(["providers", "preps"]).optional(),
      card: settingsCardSchema.optional(),
    }),
    to: "screen",
  },
];
