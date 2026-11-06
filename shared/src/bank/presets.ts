import type { DateOrder } from "../csv.js";
import type { Currency } from "../vocab.js";
import type { ColumnMapping, ColumnRole } from "./types.js";

/**
 * Known CSV / Excel statement layouts, keyed by a header signature
 * (docs/bank-feeds.md §Column mapping). A match is still shown once in the
 * preview ("Parece un extracto de CaixaBank"); an unknown signature opens
 * the mapper, and the owner's mapping is saved on the account.
 *
 * NOT VERIFIED against real exports yet ("verify before building" items 2
 * and 3): the headers below are the published / commonly documented
 * layouts of each bank's export, and the synthetic fixtures in
 * `fixtures/` reproduce exactly these. Replace each with the real header
 * once a pilot restaurant's file is in docs/samples/real/. Presets always
 * map the operation (booking) date, never the value date (§Dedupe).
 */

export interface BankPreset {
  id: string;
  /** The bank's name as owners know it (data, not translated). */
  bank: string;
  country: "ES" | "US";
  /** Header cells as the export writes them (normalized for the signature). */
  headers: readonly string[];
  /** Role → header name(s); description may join several columns. */
  roles: Partial<Record<Exclude<ColumnRole, "description">, string>> & { description: readonly string[] };
  dateOrder: DateOrder;
  decimal: "," | ".";
  invertSign?: boolean;
  currency?: Currency;
  /** A headerless export: recognised by the shape of its first row. */
  headerless?: { columns: number; test: (row: string[]) => boolean };
}

export const BANK_PRESETS: readonly BankPreset[] = [
  // ── Spain ──
  {
    id: "es_caixabank",
    bank: "CaixaBank",
    country: "ES",
    headers: ["Fecha", "Fecha valor", "Movimiento", "Más datos", "Importe", "Saldo"],
    roles: { date: "Fecha", valueDate: "Fecha valor", description: ["Movimiento", "Más datos"], amount: "Importe", balance: "Saldo" },
    dateOrder: "DMY",
    decimal: ",",
    currency: "EUR",
  },
  {
    id: "es_santander",
    bank: "Santander",
    country: "ES",
    headers: ["Fecha Operación", "Fecha Valor", "Concepto", "Importe", "Divisa", "Saldo", "Divisa"],
    roles: { date: "Fecha Operación", valueDate: "Fecha Valor", description: ["Concepto"], amount: "Importe", balance: "Saldo" },
    dateOrder: "DMY",
    decimal: ",",
    currency: "EUR",
  },
  {
    id: "es_bbva",
    bank: "BBVA",
    country: "ES",
    headers: ["F.Contable", "F.Valor", "Concepto", "Movimiento", "Importe", "Divisa", "Disponible", "Divisa", "Observaciones"],
    roles: { date: "F.Contable", valueDate: "F.Valor", description: ["Concepto", "Movimiento", "Observaciones"], amount: "Importe", balance: "Disponible" },
    dateOrder: "DMY",
    decimal: ",",
    currency: "EUR",
  },
  {
    id: "es_sabadell",
    bank: "Sabadell",
    country: "ES",
    headers: ["F. Operativa", "Concepto", "F. Valor", "Importe", "Saldo", "Referencia 1", "Referencia 2"],
    roles: { date: "F. Operativa", valueDate: "F. Valor", description: ["Concepto", "Referencia 2"], amount: "Importe", balance: "Saldo", reference: "Referencia 1" },
    dateOrder: "DMY",
    decimal: ",",
    currency: "EUR",
  },
  // ── United States ──
  {
    id: "us_chase_checking",
    bank: "Chase",
    country: "US",
    headers: ["Details", "Posting Date", "Description", "Amount", "Type", "Balance", "Check or Slip #"],
    roles: { date: "Posting Date", description: ["Description"], amount: "Amount", balance: "Balance", checkNumber: "Check or Slip #" },
    dateOrder: "MDY",
    decimal: ".",
    currency: "USD",
  },
  {
    id: "us_chase_card",
    bank: "Chase",
    country: "US",
    headers: ["Transaction Date", "Post Date", "Description", "Category", "Type", "Amount", "Memo"],
    roles: { date: "Post Date", description: ["Description", "Memo"], amount: "Amount" },
    dateOrder: "MDY",
    decimal: ".",
    currency: "USD",
  },
  {
    id: "us_bofa",
    bank: "Bank of America",
    country: "US",
    headers: ["Date", "Description", "Amount", "Running Bal."],
    roles: { date: "Date", description: ["Description"], amount: "Amount", balance: "Running Bal." },
    dateOrder: "MDY",
    decimal: ".",
    currency: "USD",
  },
  {
    // "Date, Amount, *, Check #, Description" — no header row at all.
    id: "us_wells_fargo",
    bank: "Wells Fargo",
    country: "US",
    headers: [],
    roles: { date: "0", amount: "1", checkNumber: "3", description: ["4"] },
    dateOrder: "MDY",
    decimal: ".",
    currency: "USD",
    headerless: { columns: 5, test: (row) => row.length === 5 && row[2] === "*" && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(row[0]) },
  },
  {
    // Card account: charges are positive, payments negative.
    id: "us_amex",
    bank: "American Express",
    country: "US",
    headers: ["Date", "Description", "Card Member", "Account #", "Amount"],
    roles: { date: "Date", description: ["Description"], amount: "Amount" },
    dateOrder: "MDY",
    decimal: ".",
    invertSign: true,
    currency: "USD",
  },
];

/** A header cell as compared: lower case, no accents, single spaces. */
export function normalizeHeader(cell: string): string {
  return cell
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** FNV-1a, 32 bits: a short, deterministic hash both sides agree on. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * The signature of a header row (trailing empty cells ignored), or of a
 * headerless table by its column count. Saved mappings are keyed by it.
 */
export function headerSignature(header: string[] | null, columns = 0): string {
  if (!header) return `h0_${columns}`;
  const cells = header.map(normalizeHeader);
  while (cells.length && !cells[cells.length - 1]) cells.pop();
  return `h_${fnv1a(cells.join("|"))}`;
}

const SIGNATURES = new Map(BANK_PRESETS.filter((p) => !p.headerless).map((p) => [headerSignature([...p.headers]), p]));

/** The preset whose header this is, if any. */
export const presetForHeader = (header: string[]): BankPreset | undefined => SIGNATURES.get(headerSignature(header));

/** A headerless preset whose shape the first data row has. */
export const presetForHeaderless = (row: string[]): BankPreset | undefined =>
  BANK_PRESETS.find((p) => p.headerless?.test(row));

export const presetById = (id: string | undefined): BankPreset | undefined => BANK_PRESETS.find((p) => p.id === id);

/** A preset's roles as column indexes over a header (or by position when headerless). */
export function presetMapping(preset: BankPreset, header: string[] | null): ColumnMapping | null {
  const norm = header?.map(normalizeHeader) ?? [];
  const col = (name: string): number => (preset.headerless ? Number(name) : norm.indexOf(normalizeHeader(name)));
  const { description, ...single } = preset.roles;
  const mapping: ColumnMapping = { date: -1, description: description.map(col).filter((i) => i >= 0), dateOrder: preset.dateOrder, decimal: preset.decimal };
  if (preset.invertSign) mapping.invertSign = true;
  for (const [role, name] of Object.entries(single) as [Exclude<ColumnRole, "description">, string][]) {
    const i = col(name);
    if (i >= 0) mapping[role] = i;
  }
  return mapping.date >= 0 && mapping.description.length > 0 && (mapping.amount !== undefined || mapping.debit !== undefined) ? mapping : null;
}

/**
 * Spanish bank (entidad) codes → the name owners know, for a Norma 43's
 * account label ("CaixaBank ••1332"). Data, not translated. The Banco de
 * España register is the source; extend as pilot banks show up.
 */
const SPANISH_BANKS: Record<string, string> = {
  "0049": "Santander",
  "0073": "Openbank",
  "0075": "Santander",
  "0081": "Sabadell",
  "0128": "Bankinter",
  "0182": "BBVA",
  "1465": "ING",
  "2080": "Abanca",
  "2085": "Ibercaja",
  "2095": "Kutxabank",
  "2100": "CaixaBank",
  "2103": "Unicaja",
  "3058": "Cajamar",
};

/** The bank's name for a Spanish entidad code, if known. */
export const bankNameForCode = (code: string | undefined): string | undefined => (code ? SPANISH_BANKS[code] : undefined);
