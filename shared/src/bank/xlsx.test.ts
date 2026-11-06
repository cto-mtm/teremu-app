import { describe, expect, it } from "vitest";
import { readHtmlTable, readSpreadsheetMl, readXlsx, xlsKind } from "./xlsx.js";
import { detectLayout, readStatementTable } from "./csv.js";
import { readBankFile } from "./sniff.js";
import { buildHtmlXls, buildXlsx } from "./fixtures/build.js";

// Excel statements: a real .xlsx (ZIP of XML: shared strings, numeric
// cells, serial dates), the HTML-table ".xls" most Spanish banks hand out,
// SpreadsheetML 2003, and the refusal of a true BIFF8 binary.

const blob = (bytes: Uint8Array | string) => new Blob([bytes as BlobPart]);
const CAIXA_HEADER = ["Fecha", "Fecha valor", "Movimiento", "Más datos", "Importe", "Saldo"];

describe("readXlsx", () => {
  it("reads shared strings, numbers and serial dates of the first sheet", async () => {
    const xlsx = buildXlsx([
      ["Extracto de cuenta", "", "", "", "", ""],
      CAIXA_HEADER,
      [46297, 46297, "RECIBO", "ENDESA & CO", -123.45, 1876.55],
      [46300, 46300, "TRANSFERENCIA", "CLIENTE", 1000, 2876.55],
    ]);
    const table = await readXlsx(blob(xlsx));
    expect(table[2]).toEqual(["46297", "46297", "RECIBO", "ENDESA & CO", "-123.45", "1876.55"]);
    const layout = detectLayout(table);
    expect(layout.preset?.id).toBe("es_caixabank");
    // The preset says decimal comma, but these are numeric cells: the file's
    // own values settle it.
    const s = readStatementTable(table, layout, { ...layout.mapping!, decimal: undefined }, "xlsx", { dateOrder: "DMY", decimal: "," });
    expect(s.rows.map((r) => [r.bookedOn, r.amountMinor])).toEqual([
      ["2026-10-02", -12_345],
      ["2026-10-05", 100_000],
    ]);
    expect(s.integrity).toBe("balanced");
  });

  it("goes through readBankFile as a table", async () => {
    const read = await readBankFile("movimientos.xlsx", blob(buildXlsx([CAIXA_HEADER, [46297, 46297, "RECIBO", "ENDESA", -123.45, 1876.55]])));
    expect(read.kind).toBe("table");
    if (read.kind === "table") expect(read.format).toBe("xlsx");
  });
});

describe("legacy .xls", () => {
  it("reads an HTML table saved as .xls", async () => {
    const html = buildHtmlXls(["F.Contable", "F.Valor", "Concepto", "Movimiento", "Importe", "Divisa", "Disponible", "Divisa", "Observaciones"], [
      ["02/10/2026", "03/10/2026", "ADEUDO", "Recibo", "-123,45", "EUR", "1.876,55", "EUR", "ENDESA &amp; CO"],
    ], ["Últimos movimientos"]);
    expect(xlsKind(new TextEncoder().encode(html), html)).toBe("html");
    const table = readHtmlTable(html);
    expect(detectLayout(table).preset?.id).toBe("es_bbva");
    const read = await readBankFile("extracto.xls", blob(html));
    expect(read.kind === "table" && read.format).toBe("xls_html");
  });

  it("reads SpreadsheetML 2003", () => {
    const xml = `<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="Hoja1"><Table>
      <Row><Cell><Data ss:Type="String">Fecha</Data></Cell><Cell><Data ss:Type="String">Concepto</Data></Cell><Cell><Data ss:Type="String">Importe</Data></Cell></Row>
      <Row><Cell><Data ss:Type="String">02/10/2026</Data></Cell><Cell ss:Index="3"><Data ss:Type="Number">-12.5</Data></Cell></Row>
    </Table></Worksheet></Workbook>`;
    expect(xlsKind(new TextEncoder().encode(xml), xml)).toBe("spreadsheetml");
    expect(readSpreadsheetMl(xml)).toEqual([["Fecha", "Concepto", "Importe"], ["02/10/2026", "", "-12.5"]]);
  });

  it("refuses a BIFF8 binary with its own reason", async () => {
    const biff = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    expect(await readBankFile("extracto.xls", blob(biff))).toEqual({ kind: "error", reason: "biff" });
  });
});
