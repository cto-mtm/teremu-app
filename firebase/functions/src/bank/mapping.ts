import { z } from "zod";
import { logger } from "firebase-functions/v2";
import { heuristicProposal, mappingSample, validateProposal, type ColumnMapping, type MappingProposal } from "@teremu/shared";
import { chatCompletion, llmEnabled, parseModelJson } from "../llm.js";
import { consumeBankAi, refundBankAi } from "../plan.js";
import { RequestError } from "../pipeline.js";
import { requireStatementReader } from "./pdf.js";

/**
 * CSV / Excel column mapping inference (docs/bank-feeds.md §Reading
 * statements): the model sees the top of the table — the header and ~10
 * rows, numbers masked (shared mappingSample, applied again here whatever
 * the client sent) — and answers which column is which, never a row's
 * value. The app then reads every row itself with that mapping and the
 * owner confirms it once in the preview; it is saved on the account, so
 * the same layout never costs a call again. One call spends one statement
 * of the AI allowance (refunded when no usable mapping comes back).
 * Without a model a synonym heuristic stands in — in the emulator and the
 * suite only; a deployment without Vertex refuses (503).
 */

const reply = z.object({
  headerRow: z.number().int(),
  date: z.number().int(),
  description: z.array(z.number().int()),
  amount: z.number().int().nullable(),
  debit: z.number().int().nullable(),
  credit: z.number().int().nullable(),
  valueDate: z.number().int().nullable(),
  balance: z.number().int().nullable(),
  dateOrder: z.enum(["DMY", "MDY", "YMD"]),
  decimal: z.enum([",", "."]),
  sign: z.enum(["negative_is_out", "positive_is_out"]),
});

const PROMPT = `You map the columns of a bank account statement exported as a spreadsheet (CSV or Excel). You get the first rows of the file as a JSON array of rows (cells as strings, 0-based). Some files put a few lines (account, period, holder) above the table. Reply with JSON only:
{"headerRow": 0-based index of the row with the column names, or -1 if the table has no header row,
 "date": column of the operation / posting / booking date (fecha operación / fecha contable / posting date — NOT the value date),
 "description": columns that together describe the movement (concepto, descripción, más datos, payee, memo), in order,
 "amount": column of ONE signed amount, or null when money out and money in are in two columns,
 "debit": column of money out (cargos / debe / withdrawals) when amounts are split, else null,
 "credit": column of money in (abonos / haber / deposits) when amounts are split, else null,
 "valueDate": column of the value date (fecha valor) or null,
 "balance": column of the running balance after each movement (saldo / balance / disponible) or null,
 "dateOrder": "DMY", "MDY" or "YMD" — how the dates are written (decide from values: a first part above 12 means DMY),
 "decimal": "," or "." — the decimal separator of the amounts,
 "sign": "negative_is_out" if money out is negative in the amount column (a bank account), "positive_is_out" if charges are positive and payments negative (a credit card export)}
Use only column indexes that exist. Never copy any cell value into the reply.`;

async function askModel(sample: string[][]): Promise<MappingProposal> {
  const raw = await chatCompletion([{ role: "user", content: `${PROMPT}\n\nROWS:\n${JSON.stringify(sample)}` }], {
    maxTokens: 400,
    temperature: 0,
    label: "bank-mapping",
    // Bank data stays on Google Cloud, like email data (llm.md §Two backends).
    backend: "vertex",
    json: { name: "bank_column_mapping", schema: reply },
  });
  return reply.parse(parseModelJson(raw, "bank-mapping"));
}

/** POST /bank/mappings: a validated mapping for the table's top rows. */
export async function inferMapping(rid: string, rows: string[][]): Promise<{ headerRow: number; mapping: ColumnMapping }> {
  const sample = mappingSample(rows);
  // The heuristic stands in only in the emulator and the suite.
  requireStatementReader();
  const charged = await consumeBankAi(rid);
  if (!charged) throw new RequestError("bank_ai_limit", 402);
  try {
    const proposal = llmEnabled("vertex") ? await askModel(sample) : heuristicProposal(sample);
    const valid = proposal ? validateProposal(proposal, sample) : null;
    if (!valid) throw new RequestError("mapping_failed", 422);
    logger.info("bank_mapping_inferred", { rid, headerRow: valid.headerRow, split: valid.mapping.amount === undefined });
    return valid;
  } catch (err) {
    // No usable mapping: the allowance comes back.
    await refundBankAi(rid, charged);
    if (err instanceof RequestError) throw err;
    logger.error("bank_mapping_failed", { rid, err: err instanceof Error ? err.message : String(err) });
    throw new RequestError("mapping_failed", 422);
  }
}
