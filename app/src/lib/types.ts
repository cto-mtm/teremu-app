// Domain types — ALL derived from the zod schemas in schemas.ts via
// z.infer, so runtime validation and static types can never drift.
// Import types from here; import schemas (for validation) from schemas.ts.

import type { z } from 'zod'
import type {
  bankAccountSchema,
  bankDocSchema,
  bankReconciliationSchema,
  bankStatementSchema,
  bankTxSchema,
  categorySchema,
  countryProfileSchema,
  currencySchema,
  emailWaitingSchema,
  docTypeSchema,
  expenseSchema,
  fxDecisionSchema,
  locationSchema,
  meSchema,
  vendorContactSchema,
  permLevelSchema,
  permsSchema,
  ingredientSchema,
  invoiceSchema,
  invoiceStatusSchema,
  lineItemSchema,
  listingCandidateSchema,
  listingCommitResponseSchema,
  listingImportSchema,
  listingMediaSchema,
  menuItemSchema,
  menuScanResponseSchema,
  recipeDraftsResponseSchema,
  recipeLineSchema,
  revenueEntrySchema,
  unitSchema,
} from './schemas'

export { UNITS, CATEGORIES, SUBCATEGORIES } from './schemas'
export type { Subcategory } from './schemas'

export type Unit = z.infer<typeof unitSchema>
export type Category = z.infer<typeof categorySchema>
export type InvoiceStatus = z.infer<typeof invoiceStatusSchema>
export type LineItem = z.infer<typeof lineItemSchema>
export type Invoice = z.infer<typeof invoiceSchema>
export type Ingredient = z.infer<typeof ingredientSchema>
export type RecipeLine = z.infer<typeof recipeLineSchema>
export type MenuItem = z.infer<typeof menuItemSchema>
export type ListingImport = z.infer<typeof listingImportSchema>
export type ListingCandidate = z.infer<typeof listingCandidateSchema>
export type ListingMedia = z.infer<typeof listingMediaSchema>
export type ListingCommitResult = z.infer<typeof listingCommitResponseSchema>
export type RevenueEntry = z.infer<typeof revenueEntrySchema>
export type ExpenseEntry = z.infer<typeof expenseSchema>
export type PermLevel = z.infer<typeof permLevelSchema>
export type Perms = z.infer<typeof permsSchema>
export type PermArea = keyof Perms
export type Me = z.infer<typeof meSchema>
export type Location = z.infer<typeof locationSchema>
export type DocType = z.infer<typeof docTypeSchema>
export type FxDecision = z.infer<typeof fxDecisionSchema>
export type CountryProfile = z.infer<typeof countryProfileSchema>
export type EmailWaiting = z.infer<typeof emailWaitingSchema>
export type WaitingItem = EmailWaiting['items'][number]
/** The money side of an approval body — see docs/multi-currency.md. */
export interface ApprovalMoney {
  currency?: Currency
  fx?: Omit<FxDecision, 'pickedBy'>
}
export type Currency = z.infer<typeof currencySchema>
export type VendorContact = z.infer<typeof vendorContactSchema>
export type MenuScanDish = z.infer<typeof menuScanResponseSchema>['dishes'][number]
export type RecipeDraft = z.infer<typeof recipeDraftsResponseSchema>['drafts'][number]
export type DraftLine = RecipeDraft['lines'][number]

export type BankAccount = z.infer<typeof bankAccountSchema>
export type BankStatement = z.infer<typeof bankStatementSchema>
export type BankReconciliation = NonNullable<z.infer<typeof bankReconciliationSchema>>
export type BankTx = z.infer<typeof bankTxSchema>
export type BankDoc = z.infer<typeof bankDocSchema>
