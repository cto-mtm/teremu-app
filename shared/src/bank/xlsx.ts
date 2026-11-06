import { listZip, type ZipEntry } from "../zip.js";

/**
 * Excel statements → a table of cell texts, then the same mapping and
 * row reading as CSV (mapping.ts, csv.ts readStatementTable).
 * docs/bank-feeds.md §Reading statements: no spreadsheet library — `.xlsx` is a ZIP of XML read with
 * the shared ZIP reader; many Spanish banks' ".xls" is really an HTML
 * table or SpreadsheetML 2003 XML, both read here; a true BIFF8 binary is
 * refused (the owner is told to download Norma 43 or CSV instead).
 *
 * The XML is read with regular expressions, not a DOM: Node (the unit
 * tier) has no DOMParser, and these files are flat tables.
 */

export class SpreadsheetError extends Error {
  constructor(readonly reason: "biff" | "unreadable") {
    super(`spreadsheet_${reason}`);
    this.name = "SpreadsheetError";
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** XML / HTML entities and tags out, whitespace collapsed. */
export function cellText(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/ /g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** The OLE2 compound-file signature of a binary .xls (BIFF8). */
export const isBiff = (bytes: Uint8Array): boolean =>
  bytes.length > 8 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;

/** "AB12" → 27 (0-based column of a cell reference). */
function columnOf(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

const attr = (attrs: string, name: string): string | undefined => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1];

async function entryText(entries: ZipEntry[], name: string): Promise<string | null> {
  const entry = entries.find((e) => e.name === name);
  return entry ? new TextDecoder("utf-8").decode(new Uint8Array(await (await entry.read()).arrayBuffer())) : null;
}

/** The path of the workbook's first sheet (by sheet order, through the rels). */
async function firstSheetPath(entries: ZipEntry[]): Promise<string> {
  const workbook = await entryText(entries, "xl/workbook.xml");
  const rels = await entryText(entries, "xl/_rels/workbook.xml.rels");
  const rid = workbook && /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbook)?.[1];
  if (rid && rels) {
    const rel = new RegExp(`<Relationship\\b[^>]*\\bId="${rid}"[^>]*>`).exec(rels)?.[0];
    const target = rel && attr(rel, "Target");
    if (target) return target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
  }
  return "xl/worksheets/sheet1.xml";
}

/**
 * The first sheet of an .xlsx as rows of cell texts. Shared strings and
 * inline strings are resolved; a numeric cell keeps its number as written
 * by Excel (a date is its serial number, which csv.ts parseBankDate reads),
 * fractions rounded to cents so float noise never confuses the decimal mark.
 */
export async function readXlsx(file: Blob): Promise<string[][]> {
  let entries: ZipEntry[];
  try {
    entries = await listZip(file);
  } catch {
    throw new SpreadsheetError("unreadable");
  }
  const sheet = await entryText(entries, await firstSheetPath(entries));
  if (!sheet) throw new SpreadsheetError("unreadable");
  const sharedXml = (await entryText(entries, "xl/sharedStrings.xml")) ?? "";
  const shared = [...sharedXml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    cellText([...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")),
  );
  const rows: string[][] = [];
  for (const row of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells: string[] = [];
    for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const body = c[2] ?? "";
      const at = columnOf(attr(attrs, "r") ?? "");
      const type = attr(attrs, "t");
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let text = "";
      if (type === "s" && v !== undefined) text = shared[Number(v)] ?? "";
      else if (type === "inlineStr") text = cellText([...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(""));
      else if (v !== undefined) {
        const num = Number(v);
        text = type !== "str" && type !== "b" && Number.isFinite(num) && !Number.isInteger(num) ? String(Math.round(num * 100) / 100) : cellText(v);
      }
      cells[at] = text;
    }
    rows.push(Array.from(cells, (c) => c ?? ""));
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** An HTML table saved as ".xls" (the commonest Spanish "Excel" download). */
export function readHtmlTable(html: string): string[][] {
  const rows: string[][] = [];
  for (const tr of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    rows.push([...tr[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((td) => cellText(td[1])));
  }
  return rows.filter((r) => r.some((c) => c));
}

/** SpreadsheetML 2003 XML saved as ".xls": <Row><Cell ss:Index><Data>. */
export function readSpreadsheetMl(xml: string): string[][] {
  const table = /<Worksheet\b[\s\S]*?<\/Worksheet>/.exec(xml)?.[0] ?? xml;
  const rows: string[][] = [];
  for (const row of table.matchAll(/<Row\b[^>]*?(?:\/>|>([\s\S]*?)<\/Row>)/g)) {
    const cells: string[] = [];
    let col = 0;
    for (const c of (row[1] ?? "").matchAll(/<Cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/Cell>)/g)) {
      const index = /ss:Index="(\d+)"/.exec(c[1])?.[1];
      if (index) col = Number(index) - 1;
      const data = /<(?:ss:)?Data\b[^>]*>([\s\S]*?)<\/(?:ss:)?Data>/.exec(c[2] ?? "")?.[1];
      cells[col] = data !== undefined ? cellText(data) : "";
      col += 1;
    }
    rows.push(Array.from(cells, (c) => c ?? ""));
  }
  return rows.filter((r) => r.some((c) => c));
}

/** What an ".xls" really is, from its first bytes / text. */
export function xlsKind(bytes: Uint8Array, head: string): "biff" | "html" | "spreadsheetml" | null {
  if (isBiff(bytes)) return "biff";
  if (/urn:schemas-microsoft-com:office:spreadsheet/i.test(head) && /<Workbook\b/i.test(head)) return "spreadsheetml";
  if (/<(html|table)\b/i.test(head)) return "html";
  return null;
}
