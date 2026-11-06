import { describe, expect, it } from "vitest";
import { checkRunningBalance, detectLayout, parseBankAmount, parseBankDate, readCsv, readStatementTable, sniffDelimiter } from "./csv.js";
import { BANK_PRESETS, headerSignature, presetMapping } from "./presets.js";
import { buildCsv } from "./fixtures/build.js";
import type { ColumnMapping } from "./types.js";

// CSV statements: delimiter and encoding sniffing, the header under
// preamble rows, date ambiguity, decimal comma, trailing minus, debit /
// credit columns, the running-balance check, and every preset against its
// synthetic fixture (docs/bank-feeds.md §Dev & testing).

const ES = { dateOrder: "DMY", decimal: "," } as const;
const US = { dateOrder: "MDY", decimal: "." } as const;

const read = (csv: string | Uint8Array, opts: typeof ES | typeof US = ES, saved: Record<string, ColumnMapping> = {}) => {
  const table = readCsv(csv);
  const layout = detectLayout(table, saved);
  return { table, layout, statement: layout.mapping ? readStatementTable(table, layout, layout.mapping, "csv", opts) : null };
};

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

describe("readCsv / detectLayout", () => {
  it("sniffs the delimiter, comma decimals in quotes included", () => {
    expect(sniffDelimiter(["Fecha;Concepto;Importe", "01/10/2026;Pan;-3,50"])).toBe(";");
    expect(sniffDelimiter(['Date,Description,Amount', '10/01/2026,"Bread, rye",-3.50'])).toBe(",");
    expect(sniffDelimiter(["Fecha\tConcepto\tImporte", "01/10/2026\tPan\t-3,50"])).toBe("\t");
  });

  it("decodes Windows-1252 bytes", () => {
    const csv = buildCsv(["Fecha", "Descripción", "Importe"], [["01/10/2026", "PEÑA CAFÉ", "-3,50"]]);
    const cp1252 = Uint8Array.from(csv, (c) => c.charCodeAt(0));
    const { statement } = read(cp1252, ES, {});
    // Unknown layout: the guess reads it once the mapper confirms.
    const { table, layout } = read(cp1252);
    const s = readStatementTable(table, layout, layout.guess!, "csv", ES);
    expect(statement).toBeNull();
    expect(s.rows[0].description).toBe("PEÑA CAFÉ");
  });

  it("finds the header under the preamble a Spanish export puts above the table", () => {
    const csv = buildCsv(
      ["Fecha Operación", "Fecha Valor", "Concepto", "Importe", "Divisa", "Saldo", "Divisa"],
      [["02/10/2026", "02/10/2026", "RECIBO ENDESA", "-123,45", "EUR", "12.376,55", "EUR"]],
      ";",
      ["Cuenta;ES91 2100 0418 4502 0005 1332", "Periodo;01/10/2026 - 31/10/2026", ""],
    );
    const { layout, statement } = read(csv);
    expect(layout.headerRow).toBe(2);
    expect(layout.preset?.id).toBe("es_santander");
    expect(statement!.rows).toHaveLength(1);
    expect(statement!.rows[0]).toMatchObject({ bookedOn: "2026-10-02", amountMinor: -12_345, balanceAfterMinor: 1_237_655 });
  });

  it("guesses an unknown bank's columns for the mapper, and a saved mapping reads it next time", () => {
    const csv = buildCsv(["Fecha", "Detalle", "Cargos", "Abonos", "Saldo"], [
      ["01/10/2026", "COMISION MANTENIMIENTO", "12,00", "", "988,00"],
      ["02/10/2026", "INGRESO EFECTIVO", "", "500,00", "1.488,00"],
    ]);
    const first = read(csv);
    expect(first.layout.mapping).toBeNull();
    expect(first.layout.guess).toMatchObject({ date: 0, description: [1], debit: 2, credit: 3, balance: 4 });
    const second = read(csv, ES, { [first.layout.signature]: first.layout.guess! });
    expect(second.statement!.rows.map((r) => r.amountMinor)).toEqual([-1_200, 50_000]);
    expect(second.statement!.integrity).toBe("balanced");
    expect(second.statement!.openingMinor).toBe(100_000);
    expect(second.statement!.closingMinor).toBe(148_800);
  });

  it("settles an ambiguous date order from the file's own values, else the restaurant's", () => {
    const rows = [
      ["03/04/2026", "A", "-1,00"],
      ["13/04/2026", "B", "-2,00"],
    ];
    const csv = buildCsv(["Fecha", "Concepto", "Importe"], rows);
    const { table, layout } = read(csv);
    const s = readStatementTable(table, layout, layout.guess!, "csv", { dateOrder: "MDY", decimal: "," });
    expect(s.rows[0].bookedOn).toBe("2026-04-03"); // a day of 13 settles DMY for the whole file
    const only = readCsv(buildCsv(["Fecha", "Concepto", "Importe"], [rows[0]]));
    const l2 = detectLayout(only);
    expect(readStatementTable(only, l2, l2.guess!, "csv", { dateOrder: "MDY", decimal: "," }).rows[0].bookedOn).toBe("2026-03-04");
  });

  it("skips summary lines under the table and reports them", () => {
    const csv = buildCsv(["Fecha", "Concepto", "Importe"], [["01/10/2026", "A", "-1,00"], ["", "Total", "-1,00"]]);
    const { table, layout } = read(csv);
    const s = readStatementTable(table, layout, layout.guess!, "csv", ES);
    expect(s.rows).toHaveLength(1);
    expect(s.warnings).toContainEqual({ code: "rows_skipped", count: 1 });
  });

  it("flags a running balance that does not chain", () => {
    const csv = buildCsv(["Fecha", "Concepto", "Importe", "Saldo"], [
      ["01/10/2026", "A", "-10,00", "90,00"],
      ["02/10/2026", "B", "-10,00", "75,00"],
    ]);
    const { table, layout } = read(csv);
    const s = readStatementTable(table, layout, layout.guess!, "csv", ES);
    expect(s.integrity).toBe("mismatch");
    expect(s.warnings).toContainEqual({ code: "balance_break", row: 2 });
  });
});

describe("checkRunningBalance", () => {
  const r = (bookedOn: string, amountMinor: number, balanceAfterMinor?: number) => ({ bookedOn, amountMinor, description: "", balanceAfterMinor });
  it("accepts newest-first files", () => {
    expect(checkRunningBalance([r("2026-10-03", -5, 85), r("2026-10-02", -5, 90), r("2026-10-01", -10, 95)])).toEqual({
      integrity: "balanced",
      opening: 105,
      closing: 85,
    });
  });
  it("is unchecked without balances", () => {
    expect(checkRunningBalance([r("2026-10-01", -5), r("2026-10-02", -5)]).integrity).toBe("unchecked");
  });
});

// One synthetic export per preset, exactly the documented header.
const PRESET_FIXTURES: Record<string, { csv: string; opts: typeof ES | typeof US; expect: { bookedOn: string; amountMinor: number }[] }> = {
  es_caixabank: {
    csv: buildCsv(["Fecha", "Fecha valor", "Movimiento", "Más datos", "Importe", "Saldo"], [
      ["02/10/2026", "03/10/2026", "RECIBO", "ENDESA ENERGIA", "-123,45", "1.876,55"],
      ["05/10/2026", "05/10/2026", "TRANSFERENCIA", "CLIENTE", "1.000,00", "2.876,55"],
    ]),
    opts: ES,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -12_345 }, { bookedOn: "2026-10-05", amountMinor: 100_000 }],
  },
  es_santander: {
    csv: buildCsv(["Fecha Operación", "Fecha Valor", "Concepto", "Importe", "Divisa", "Saldo", "Divisa"], [["02/10/2026", "03/10/2026", "RECIBO", "-123,45", "EUR", "1.876,55", "EUR"]]),
    opts: ES,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -12_345 }],
  },
  es_bbva: {
    csv: buildCsv(["F.Contable", "F.Valor", "Concepto", "Movimiento", "Importe", "Divisa", "Disponible", "Divisa", "Observaciones"], [
      ["02/10/2026", "03/10/2026", "ADEUDO", "Recibo", "-123,45", "EUR", "1.876,55", "EUR", "ENDESA"],
    ]),
    opts: ES,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -12_345 }],
  },
  es_sabadell: {
    csv: buildCsv(["F. Operativa", "Concepto", "F. Valor", "Importe", "Saldo", "Referencia 1", "Referencia 2"], [
      ["02/10/2026", "RECIBO ENDESA", "03/10/2026", "-123,45", "1.876,55", "000123", "FRA 2026/318"],
    ]),
    opts: ES,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -12_345 }],
  },
  us_chase_checking: {
    csv: buildCsv(["Details", "Posting Date", "Description", "Amount", "Type", "Balance", "Check or Slip #"], [
      ["DEBIT", "10/02/2026", "SYSCO CORP ACH DEBIT", "-1234.56", "ACH_DEBIT", "8765.44", ""],
      ["CHECK", "10/03/2026", "CHECK 1042", "-250.00", "CHECK_PAID", "8515.44", "1042"],
    ], ","),
    opts: US,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -123_456 }, { bookedOn: "2026-10-03", amountMinor: -25_000 }],
  },
  us_chase_card: {
    csv: buildCsv(["Transaction Date", "Post Date", "Description", "Category", "Type", "Amount", "Memo"], [["10/01/2026", "10/02/2026", "RESTAURANT DEPOT", "Groceries", "Sale", "-312.40", ""]], ","),
    opts: US,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -31_240 }],
  },
  us_bofa: {
    csv: buildCsv(["Date", "Description", "Amount", "Running Bal."], [["10/02/2026", "US FOODS", "-1,234.56", "8,765.44"]], ",", [
      "Description,,Summary Amt.",
      "Beginning balance as of 10/01/2026,,10000.00",
      "",
    ]),
    opts: US,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -123_456 }],
  },
  us_wells_fargo: {
    csv: buildCsv(null, [["10/02/2026", "-1234.56", "*", "", "SYSCO ACH DEBIT"], ["10/03/2026", "-250.00", "*", "1042", "CHECK # 1042"]], ","),
    opts: US,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -123_456 }, { bookedOn: "2026-10-03", amountMinor: -25_000 }],
  },
  us_amex: {
    csv: buildCsv(["Date", "Description", "Card Member", "Account #", "Amount"], [
      ["10/02/2026", "WEBSTAURANTSTORE", "J SMITH", "-41008", "89.90"],
      ["10/20/2026", "AUTOPAY PAYMENT - THANK YOU", "J SMITH", "-41008", "-500.00"],
    ], ","),
    opts: US,
    expect: [{ bookedOn: "2026-10-02", amountMinor: -8_990 }, { bookedOn: "2026-10-20", amountMinor: 50_000 }],
  },
};

describe("presets", () => {
  it("has a fixture for every preset", () => {
    expect(Object.keys(PRESET_FIXTURES).sort()).toEqual(BANK_PRESETS.map((p) => p.id).sort());
  });

  it.each(Object.entries(PRESET_FIXTURES))("%s is recognised and read", (id, fx) => {
    const { layout, statement } = read(fx.csv, fx.opts);
    expect(layout.preset?.id).toBe(id);
    expect(statement!.presetId).toBe(id);
    expect(statement!.rows.map((r) => ({ bookedOn: r.bookedOn, amountMinor: r.amountMinor }))).toEqual(fx.expect);
    expect(statement!.rows.every((r) => r.description.length > 0)).toBe(true);
  });

  it("maps every preset role to a header column", () => {
    for (const p of BANK_PRESETS) {
      expect(presetMapping(p, p.headerless ? null : [...p.headers]), p.id).not.toBeNull();
    }
  });

  it("signs headers stably (case, accents and spacing ignored)", () => {
    expect(headerSignature(["Fecha", "Más datos"])).toBe(headerSignature([" FECHA ", "mas  datos", ""]));
    expect(headerSignature(["Fecha", "Importe"])).not.toBe(headerSignature(["Fecha", "Saldo"]));
  });

  it("reads a Chase check number and marks the row as a check", () => {
    const { statement } = read(PRESET_FIXTURES.us_chase_checking.csv, US);
    expect(statement!.rows[1]).toMatchObject({ checkNumber: "1042", scheme: "check" });
  });
});
