import { describe, expect, it } from "vitest";
import { csvDialect, decimalMarkForCurrency, toCsv } from "./csvOut.js";
import { parseAmount, splitCsvLine } from "./csv.js";

describe("csvDialect", () => {
  it("follows the money: Spain gets ; and a decimal comma, the US , and a point", () => {
    expect(csvDialect("EUR")).toEqual({ delimiter: ";", decimal: "," });
    expect(csvDialect("USD")).toEqual({ delimiter: ",", decimal: "." });
    expect(csvDialect("MXN").decimal).toBe(".");
    expect(decimalMarkForCurrency(null)).toBe(",");
  });
});

describe("toCsv", () => {
  it("writes numbers in the dialect and quotes what needs it", () => {
    const es = toCsv(["a", "b", "c"], [["Sal; fina", 1234.5, null], ['dice "hola"', -2, 0.1 + 0.2]], csvDialect("EUR"));
    expect(es).toBe('a;b;c\r\n"Sal; fina";1234,5;\r\n"dice ""hola""";-2;0,3\r\n');
    const us = toCsv(["a", "b"], [["Salt, fine", 1234.5]], csvDialect("USD"));
    expect(us).toBe('a,b\r\n"Salt, fine",1234.5\r\n');
  });

  it("defangs spreadsheet formulas in text, but not negative numbers", () => {
    const out = toCsv(["x"], [["=HYPERLINK(1)"], ["+34 600"], [-5]], csvDialect("USD"));
    expect(out).toBe("x\r\n'=HYPERLINK(1)\r\n'+34 600\r\n-5\r\n");
  });

  it("reads back through the importers' own primitives", () => {
    const d = csvDialect("EUR");
    const text = toCsv(["d", "amount"], [["2026-10-01", 1234.56]], d);
    const [, row] = text.trim().split("\r\n");
    const fields = splitCsvLine(row, d.delimiter);
    expect(fields[0]).toBe("2026-10-01");
    expect(parseAmount(fields[1], d.decimal)).toBe(1234.56);
  });
});
