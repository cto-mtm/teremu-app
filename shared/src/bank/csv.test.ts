import { describe, expect, it } from "vitest";
import { parseBankAmount, parseBankDate, readCsv, readStatementTable, sniffDelimiter } from "./csv.js";
import { heuristicProposal, mappingSample, signatureAt, validateProposal } from "./mapping.js";
import { buildCsv } from "./fixtures/build.js";
import type { ColumnMapping } from "./types.js";

// CSV statements: delimiter and encoding sniffing, date ambiguity, decimal
// comma, trailing minus, debit / credit columns, the running-balance check
// (docs/bank-feeds.md §Dev & testing). The mapping itself comes from the
// model once per layout; here it is given, or the offline heuristic's.

const ES = { dateOrder: "DMY", decimal: "," } as const;

/** Read a CSV the way the app does after the mapping is known. */
function read(csv: string | Uint8Array, mapping?: ColumnMapping, opts: { dateOrder: "DMY" | "MDY"; decimal: "," | "." } = ES) {
  const table = readCsv(csv);
  const inferred = validateProposal(heuristicProposal(mappingSample(table))!, mappingSample(table))!;
  const headerRow = inferred.headerRow;
  return readStatementTable(table, { headerRow, signature: signatureAt(table, headerRow) }, mapping ?? inferred.mapping, "csv", opts);
}

describe("amounts and dates", () => {
  it("reads Spanish and US amounts, trailing minus and parentheses", () => {
    expect(parseBankAmount("1.234,56", ",")).toBe(123_456);
    expect(parseBankAmount("-1.234,56 €", ",")).toBe(-123_456);
    expect(parseBankAmount("1.234,56-", ",")).toBe(-123_456);
    expect(parseBankAmount("(1,234.56)", ".")).toBe(-123_456);
    expect(parseBankAmount("$1,234.56", ".")).toBe(123_456);
    expect(parseBankAmount("+12,5", ",")).toBe(1_250);
    expect(parseBankAmount("", ",")).toBeNull();
    expect(parseBankAmount("2026-10-01", ",")).toBeNull();
  });

  it("reads ISO, numeric, compact and Excel-serial dates", () => {
    expect(parseBankDate("2026-10-05", "DMY")).toBe("2026-10-05");
    expect(parseBankDate("2026-10-05 00:00:00", "DMY")).toBe("2026-10-05");
    expect(parseBankDate("03/04/2026", "DMY")).toBe("2026-04-03");
    expect(parseBankDate("03/04/2026", "MDY")).toBe("2026-03-04");
    expect(parseBankDate("05-10-26", "DMY")).toBe("2026-10-05");
    expect(parseBankDate("20261005", "DMY")).toBe("2026-10-05");
    expect(parseBankDate("46300", "DMY")).toBe("2026-10-05");
    expect(parseBankDate("31/02/2026", "DMY")).toBeNull();
  });
});

describe("readCsv / readStatementTable", () => {
  it("sniffs the delimiter, comma decimals in quotes included", () => {
    expect(sniffDelimiter(["Fecha;Concepto;Importe", "01/10/2026;Pan;-3,50"])).toBe(";");
    expect(sniffDelimiter(["Date,Description,Amount", '10/01/2026,"Bread, rye",-3.50'])).toBe(",");
    expect(sniffDelimiter(["Fecha\tConcepto\tImporte", "01/10/2026\tPan\t-3,50"])).toBe("\t");
  });

  it("decodes Windows-1252 bytes", () => {
    const csv = buildCsv(["Fecha", "Descripción", "Importe"], [["01/10/2026", "PEÑA CAFÉ", "-3,50"]]);
    const cp1252 = Uint8Array.from(csv, (c) => c.charCodeAt(0));
    expect(read(cp1252).rows[0].description).toBe("PEÑA CAFÉ");
  });

  it("reads every row under the header, below the preamble a Spanish export puts above the table", () => {
    const csv = buildCsv(
      ["Fecha Operación", "Fecha Valor", "Concepto", "Importe", "Divisa", "Saldo", "Divisa"],
      [
        ["02/10/2026", "03/10/2026", "RECIBO ENDESA", "-123,45", "EUR", "12.376,55", "EUR"],
        ["05/10/2026", "05/10/2026", "TRANSFERENCIA CLIENTE", "1.000,00", "EUR", "13.376,55", "EUR"],
      ],
      ";",
      ["Cuenta;ES91 2100 0418 4502 0005 1332", "Periodo;01/10/2026 - 31/10/2026", ""],
    );
    const s = read(csv);
    expect(s.rows).toHaveLength(2);
    expect(s.rows[0]).toMatchObject({ bookedOn: "2026-10-02", valueOn: "2026-10-03", amountMinor: -12_345, balanceAfterMinor: 1_237_655 });
    expect(s.integrity).toBe("reconciled");
    expect(s.openingMinor).toBe(1_250_000);
    expect(s.closingMinor).toBe(1_337_655);
  });

  it("debit and credit columns, newest first", () => {
    const csv = buildCsv(["Fecha", "Detalle", "Cargos", "Abonos", "Saldo"], [
      ["02/10/2026", "INGRESO EFECTIVO", "", "500,00", "1.488,00"],
      ["01/10/2026", "COMISION MANTENIMIENTO", "12,00", "", "988,00"],
    ]);
    const s = read(csv);
    expect(s.rows.map((r) => r.amountMinor)).toEqual([50_000, -1_200]);
    expect(s.integrity).toBe("reconciled");
    expect(s.openingMinor).toBe(100_000);
    expect(s.closingMinor).toBe(148_800);
  });

  it("a card export that counts charges as positive reads with invertSign", () => {
    const csv = buildCsv(["Date", "Description", "Amount"], [["10/02/2026", "WEBSTAURANTSTORE", "89.90"], ["10/20/2026", "AUTOPAY PAYMENT", "-500.00"]], ",");
    const s = read(csv, { date: 0, description: [1], amount: 2, invertSign: true, dateOrder: "MDY", decimal: "." });
    expect(s.rows.map((r) => r.amountMinor)).toEqual([-8_990, 50_000]);
    expect(s.integrity).toBe("unverified");
  });

  it("settles an ambiguous date order from the file's own values, else the restaurant's", () => {
    const rows = [
      ["03/04/2026", "A", "-1,00"],
      ["13/04/2026", "B", "-2,00"],
    ];
    const mapping: ColumnMapping = { date: 0, description: [1], amount: 2 };
    const s = read(buildCsv(["Fecha", "Concepto", "Importe"], rows), mapping, { dateOrder: "MDY", decimal: "," });
    expect(s.rows[0].bookedOn).toBe("2026-04-03"); // a day of 13 settles DMY for the whole file
    const only = read(buildCsv(["Fecha", "Concepto", "Importe"], [rows[0]]), mapping, { dateOrder: "MDY", decimal: "," });
    expect(only.rows[0].bookedOn).toBe("2026-03-04");
  });

  it("skips summary lines under the table and reports them", () => {
    const s = read(buildCsv(["Fecha", "Concepto", "Importe"], [["01/10/2026", "A", "-1,00"], ["", "Total", "-1,00"]]));
    expect(s.rows).toHaveLength(1);
    expect(s.warnings).toContainEqual({ code: "rows_skipped", count: 1 });
  });

  it("flags the exact row where a running balance does not chain", () => {
    const s = read(buildCsv(["Fecha", "Concepto", "Importe", "Saldo"], [
      ["01/10/2026", "A", "-10,00", "90,00"],
      ["02/10/2026", "B", "-10,00", "75,00"],
      ["03/10/2026", "C", "-5,00", "70,00"],
    ]));
    expect(s.integrity).toBe("mismatch");
    expect(s.warnings).toContainEqual({ code: "balance_break", row: 2 });
    expect(s.warnings.filter((w) => w.code === "balance_break")).toHaveLength(1);
  });

  it("marks payroll rows and keeps no names", () => {
    const s = read(buildCsv(["Fecha", "Concepto", "Importe"], [["28/10/2026", "NOMINA OCTUBRE MARIA GARCIA LOPEZ", "-1.450,00"]]));
    expect(s.rows[0].scheme).toBe("payroll");
    expect(s.rows[0].description).not.toMatch(/MARIA|GARCIA/);
  });
});
