/**
 * Synthetic statement files for the tests (unit, integration and e2e):
 * no real bank data, layouts as published (docs/bank-feeds.md "verify
 * before building"). Dependency-free on purpose, so the e2e and functions
 * suites can import this file directly. Not part of the shared build
 * (tsconfig excludes fixtures/).
 */

export interface N43Movement {
  /** Operation date YYYY-MM-DD. */
  date: string;
  valueDate?: string;
  /** Signed minor units: negative = debit. */
  amountMinor: number;
  /** Common concept, 2 digits (03 direct debit, 04 transfer, 12 card, 15 payroll…). */
  concept?: string;
  /** Up to 10 texts of ≤ 38 characters (5 `23` records × 2). */
  texts?: string[];
  ref1?: string;
  ref2?: string;
}

export interface N43Options {
  bank?: string;
  branch?: string;
  account?: string;
  from: string;
  to: string;
  openingMinor: number;
  /** ISO 4217 numeric (978 = EUR). */
  currency?: string;
  holder?: string;
  movements: N43Movement[];
  /** Write a wrong closing balance in the 33 footer (a corrupted file). */
  breakFooter?: boolean;
  /** Leave the 33 and 88 records out (a truncated download). */
  truncate?: boolean;
}

const yymmdd = (iso: string): string => iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10);
const num = (n: number, width: number): string => String(Math.abs(Math.round(n))).padStart(width, "0");
const txt = (s: string, width: number): string => s.slice(0, width).padEnd(width, " ");

/** Norma 43 account block(s) as the bank writes them: 80-character records, CRLF. */
export function buildN43(...blocks: N43Options[]): string {
  const lines: string[] = [];
  for (const o of blocks) {
    const bank = o.bank ?? "2100";
    const branch = o.branch ?? "0418";
    const account = o.account ?? "0200051332";
    const currency = o.currency ?? "978";
    lines.push(
      "11" + bank + branch + account + yymmdd(o.from) + yymmdd(o.to) + (o.openingMinor < 0 ? "1" : "2") + num(o.openingMinor, 14) + currency + "3" + txt(o.holder ?? "RESTAURANTE PRUEBA SL", 26) + "   ",
    );
    let debits = 0;
    let credits = 0;
    let nd = 0;
    let nc = 0;
    for (const m of o.movements) {
      const debit = m.amountMinor < 0;
      if (debit) {
        debits += -m.amountMinor;
        nd += 1;
      } else {
        credits += m.amountMinor;
        nc += 1;
      }
      lines.push(
        "22" + "    " + branch + yymmdd(m.date) + yymmdd(m.valueDate ?? m.date) + (m.concept ?? "99") + "000" + (debit ? "1" : "2") + num(m.amountMinor, 14) + "0000000000" + txt(m.ref1 ?? "000000000000", 12) + txt(m.ref2 ?? "", 16),
      );
      const texts = m.texts ?? [];
      for (let i = 0; i < texts.length && i < 10; i += 2) {
        lines.push("23" + String(i / 2 + 1).padStart(2, "0") + txt(texts[i], 38) + txt(texts[i + 1] ?? "", 38));
      }
    }
    if (o.truncate) continue;
    const closing = o.openingMinor + credits - debits + (o.breakFooter ? 1000 : 0);
    lines.push(
      "33" + bank + branch + account + num(nd, 5) + num(debits, 14) + num(nc, 5) + num(credits, 14) + (closing < 0 ? "1" : "2") + num(closing, 14) + currency + "    ",
    );
  }
  if (!blocks.some((b) => b.truncate)) lines.push("88" + "9".repeat(18) + num(lines.length, 6) + " ".repeat(54));
  return lines.map((l) => l.padEnd(80, " ")).join("\r\n") + "\r\n";
}

/** A delimited file: optional preamble lines, a header, rows. */
export function buildCsv(header: string[] | null, rows: string[][], delimiter = ";", preamble: string[] = []): string {
  const quote = (c: string) => (c.includes(delimiter) || c.includes('"') ? `"${c.replace(/"/g, '""')}"` : c);
  const lines = [...preamble, ...(header ? [header.map(quote).join(delimiter)] : []), ...rows.map((r) => r.map(quote).join(delimiter))];
  return lines.join("\r\n") + "\r\n";
}

export interface OfxTxn {
  type: string;
  /** YYYY-MM-DD */
  date: string;
  amount: string;
  fitid: string;
  name: string;
  memo?: string;
  checkNum?: string;
}

/** An OFX 1.x (SGML, unclosed leaves) or 2.x (XML) bank statement. */
export function buildOfx(o: { version: 1 | 2; bankId?: string; acctId: string; currency?: string; from: string; to: string; ledger?: string; txns: OfxTxn[]; card?: boolean }): string {
  const d = (iso: string) => iso.replace(/-/g, "") + "120000.000[-5:EST]";
  const leaf = (name: string, value: string) => (o.version === 1 ? `<${name}>${value}` : `<${name}>${value}</${name}>`);
  const txns = o.txns
    .map((t) =>
      [
        "<STMTTRN>",
        leaf("TRNTYPE", t.type),
        leaf("DTPOSTED", d(t.date)),
        leaf("TRNAMT", t.amount),
        leaf("FITID", t.fitid),
        ...(t.checkNum ? [leaf("CHECKNUM", t.checkNum)] : []),
        leaf("NAME", t.name),
        ...(t.memo ? [leaf("MEMO", t.memo)] : []),
        "</STMTTRN>",
      ].join("\n"),
    )
    .join("\n");
  const rs = o.card ? "CCSTMTRS" : "STMTRS";
  const from = o.card
    ? `<CCACCTFROM>\n${leaf("ACCTID", o.acctId)}\n</CCACCTFROM>`
    : `<BANKACCTFROM>\n${leaf("BANKID", o.bankId ?? "021000021")}\n${leaf("ACCTID", o.acctId)}\n${leaf("ACCTTYPE", "CHECKING")}\n</BANKACCTFROM>`;
  const body = [
    "<OFX>",
    "<BANKMSGSRSV1>",
    "<STMTTRNRS>",
    leaf("TRNUID", "1"),
    `<${rs}>`,
    leaf("CURDEF", o.currency ?? "USD"),
    from,
    "<BANKTRANLIST>",
    leaf("DTSTART", d(o.from)),
    leaf("DTEND", d(o.to)),
    txns,
    "</BANKTRANLIST>",
    ...(o.ledger ? ["<LEDGERBAL>", leaf("BALAMT", o.ledger), leaf("DTASOF", d(o.to)), "</LEDGERBAL>"] : []),
    `</${rs}>`,
    "</STMTTRNRS>",
    "</BANKMSGSRSV1>",
    "</OFX>",
  ].join("\n");
  const header =
    o.version === 1
      ? "OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nSECURITY:NONE\nENCODING:USASCII\nCHARSET:1252\nCOMPRESSION:NONE\nOLDFILEUID:NONE\nNEWFILEUID:NONE\n\n"
      : '<?xml version="1.0" encoding="UTF-8"?>\n<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE" OLDFILEUID="NONE" NEWFILEUID="NONE"?>\n';
  return header + body + "\n";
}

const enc = new TextEncoder();

/** A ZIP of stored (uncompressed) entries; CRCs are 0 (the reader ignores them). */
export function buildZip(files: Record<string, string>): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = enc.encode(path);
    const data = enc.encode(content);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(6, 0x0800, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, data.length, true);
    local.setUint16(26, name.length, true);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint32(20, data.length, true);
    cd.setUint32(24, data.length, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), name, data);
    central.push(new Uint8Array(cd.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, Object.keys(files).length, true);
  eocd.setUint16(10, Object.keys(files).length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const xmlEsc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A one-sheet .xlsx: strings go to sharedStrings, numbers stay numeric cells. */
export function buildXlsx(rows: (string | number)[][]): Uint8Array {
  const strings: string[] = [];
  const col = (i: number) => String.fromCharCode(65 + i);
  const sheetRows = rows
    .map((r, ri) => {
      const cells = r
        .map((v, ci) => {
          const ref = `${col(ci)}${ri + 1}`;
          if (typeof v === "number") return `<c r="${ref}"><v>${v}</v></c>`;
          if (v === "") return "";
          strings.push(v);
          return `<c r="${ref}" t="s"><v>${strings.length - 1}</v></c>`;
        })
        .join("");
      return `<row r="${ri + 1}">${cells}</row>`;
    })
    .join("");
  return buildZip({
    "[Content_Types].xml": '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    "xl/workbook.xml": '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Movimientos" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<?xml version="1.0" encoding="UTF-8"?><Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8"?><sst>${strings.map((s) => `<si><t>${xmlEsc(s)}</t></si>`).join("")}</sst>`,
    "xl/worksheets/sheet1.xml": `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
  });
}

/** A bank's "Excel" download that is really an HTML table (Windows-1252 in real life). */
export function buildHtmlXls(header: string[], rows: string[][], preamble: string[] = []): string {
  const tr = (cells: string[], tag: "td" | "th") => `<tr>${cells.map((c) => `<${tag}>${c.replace(/&/g, "&amp;")}</${tag}>`).join("")}</tr>`;
  return `<html><head><meta charset="utf-8"></head><body><table>${preamble.map((p) => tr([p], "td")).join("")}${tr(header, "th")}${rows.map((r) => tr(r, "td")).join("")}</table></body></html>`;
}

/**
 * A one-page digital PDF whose text layer is these rows (cells at fixed
 * columns, Helvetica) — the same shape as the functions' email fixture
 * (firebase/functions/src/email/fake.ts textPdf), kept here dependency-free
 * so the e2e specs can build statement PDFs too.
 */
export function buildTextPdf(rows: string[][]): Uint8Array {
  const columns = [50, 300, 380, 470];
  const esc = (s: string) => s.replace(/[\()]/g, (c) => `\${c}`);
  const content = rows.flatMap((cells, r) => cells.map((cell, c) => `BT /F1 10 Tf 1 0 0 1 ${columns[c]} ${780 - r * 16} Tm (${esc(cell)}) Tj ET`)).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // ASCII-only content: one byte per character.
  return Uint8Array.from(out, (ch) => ch.charCodeAt(0) & 0xff);
}
