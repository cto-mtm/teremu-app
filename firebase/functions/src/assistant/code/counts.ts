import type { AssistantContext } from "@mtmcya/assistant";
import type { CountsRowT } from "../tools.js";
import { tenantRef } from "./shared.js";

/**
 * How much data the restaurant holds: approved vs pending invoices, active
 * dishes, ingredients. Answers "how many invoices have I scanned", "how
 * many are waiting in triage". Uses Firestore `count()` aggregation, so it
 * reads NO documents (cheap, unbounded-safe). Scoped by `ctx.tenantId`.
 * Returns a single-row array so the card renderer treats it like the other
 * tools; the model reads the one row.
 */
export async function getCounts(_input: Record<string, never>, ctx: AssistantContext): Promise<CountsRowT[]> {
  const rest = tenantRef(ctx);
  const invoices = rest.collection("invoices");
  const active = rest.collection("menuItems").where("active", "==", true);
  const [approved, credits, slips, pending, pendingSlips, menuItems, preps, ingredients] = await Promise.all([
    invoices.where("status", "==", "approved").count().get(),
    // Credit memos are approved documents but not invoices (A8), and
    // payslips (#16) are payroll, not invoices.
    invoices.where("status", "==", "approved").where("docType", "==", "credit_memo").count().get(),
    invoices.where("status", "==", "approved").where("docType", "==", "payslip").count().get(),
    invoices.where("status", "==", "needs_review").count().get(),
    invoices.where("status", "==", "needs_review").where("docType", "==", "payslip").count().get(),
    active.count().get(),
    active.where("kind", "==", "prep").count().get(), // preps are not dishes
    rest.collection("ingredients").count().get(),
  ]);
  return [
    {
      approvedInvoices: approved.data().count - credits.data().count - slips.data().count,
      pendingInvoices: pending.data().count - pendingSlips.data().count,
      dishes: menuItems.data().count - preps.data().count,
      ingredients: ingredients.data().count,
    },
  ];
}
