import { describe, expect, it } from "vitest";
import { readCsv } from "./csv.js";
import {
  findSavedMapping,
  headerSignature,
  heuristicProposal,
  mappingSample,
  SAMPLE_ROWS,
  signatureAt,
  validateProposal,
  type MappingProposal,
} from "./mapping.js";
import { buildCsv } from "./fixtures/build.js";

// The CSV / Excel column mapping (docs/bank-feeds.md §Reading statements):
// the model proposes it once per layout from a masked sample; code checks
// the proposal, and the saved mapping is found again by header signature.

const proposal = (over: Partial<MappingProposal> = {}): MappingProposal => ({
  headerRow: 0,
  date: 0,
  description: [1],
  amount: 2,
  debit: null,
  credit: null,
  valueDate: null,
  balance: null,
  dateOrder: "DMY",
  decimal: ",",
  sign: "negative_is_out",
  ...over,
});
const sample = [["Fecha", "Concepto", "Importe", "Saldo"], ["01/10/2026", "PAN", "-3,50", "96,50"]];

describe("headerSignature", () => {
  it("ignores case, accents, spacing and trailing empty cells", () => {
    expect(headerSignature(["Fecha", "Más datos"])).toBe(headerSignature([" FECHA ", "mas  datos", ""]));
    expect(headerSignature(["Fecha", "Importe"])).not.toBe(headerSignature(["Fecha", "Saldo"]));
    expect(headerSignature(null, 5)).toBe("h0_5");
  });
});

describe("mappingSample", () => {
  it("sends the top of the table only, with account and card numbers masked", () => {
    const table = [["Cuenta", "ES91 2100 0418 4502 0005 1332"], ...Array.from({ length: 40 }, (_, i) => [`0${(i % 9) + 1}/10/2026`, "TARJETA 4111 1111 1111 1111", "-1,00"])];
    const s = mappingSample(table);
    expect(s).toHaveLength(SAMPLE_ROWS);
    expect(s[0][1]).toBe("ES91 •••• 1332");
    expect(s[1][1]).toBe("TARJETA •••• 1111");
  });
});

describe("validateProposal", () => {
  it("turns a sound proposal into a mapping", () => {
    expect(validateProposal(proposal({ balance: 3 }), sample)).toEqual({
      headerRow: 0,
      mapping: { date: 0, description: [1], amount: 2, balance: 3, dateOrder: "DMY", decimal: "," },
    });
  });

  it("a card export's positive charges become invertSign; ISO dates leave the order open", () => {
    expect(validateProposal(proposal({ sign: "positive_is_out", dateOrder: "YMD" }), sample)!.mapping).toEqual({
      date: 0,
      description: [1],
      amount: 2,
      decimal: ",",
      invertSign: true,
    });
  });

  it("refuses what cannot read rows: no amount, a column out of range, a column with two roles", () => {
    expect(validateProposal(proposal({ amount: null }), sample)).toBeNull();
    expect(validateProposal(proposal({ date: 9 }), sample)).toBeNull();
    expect(validateProposal(proposal({ balance: 2 }), sample)).toBeNull();
    expect(validateProposal(proposal({ description: [0] }), sample)).toBeNull();
    expect(validateProposal(proposal({ headerRow: 5 }), sample)).toBeNull();
  });

  it("debit and credit stand in for the amount", () => {
    const m = validateProposal(proposal({ amount: null, debit: 2, credit: 3 }), sample)!.mapping;
    expect(m).toMatchObject({ debit: 2, credit: 3 });
    expect(m.amount).toBeUndefined();
  });
});

describe("findSavedMapping", () => {
  const header = ["Fecha", "Concepto", "Importe"];
  const mapping = { date: 0, description: [1], amount: 2 };

  it("finds the header by its signature, whatever preamble sits above it this month", () => {
    const table = readCsv(buildCsv(header, [["01/10/2026", "PAN", "-3,50"]], ";", ["Cuenta;•••• 1332", "Periodo;noviembre"]));
    expect(findSavedMapping(table, { [headerSignature(header)]: mapping })).toEqual({ headerRow: 2, signature: headerSignature(header), mapping });
  });

  it("a headerless export is found by its width", () => {
    const table = [["10/02/2026", "-12.00", "*", "", "SYSCO"]];
    expect(findSavedMapping(table, { h0_5: mapping })).toMatchObject({ headerRow: -1, signature: "h0_5" });
    expect(signatureAt(table, -1)).toBe("h0_5");
  });

  it("nothing saved for this layout: null (the model is asked)", () => {
    expect(findSavedMapping(readCsv(buildCsv(header, [["01/10/2026", "PAN", "-3,50"]])), {})).toBeNull();
  });
});

describe("heuristicProposal (the offline stand-in for the model)", () => {
  it("reads synonyms in both languages, under a preamble", () => {
    const table = readCsv(
      buildCsv(["F. Operativa", "Concepto", "F. Valor", "Cargos", "Abonos", "Saldo"], [["02/10/2026", "RECIBO", "03/10/2026", "123,45", "", "1.876,55"]], ";", ["Extracto"]),
    );
    expect(heuristicProposal(mappingSample(table))).toMatchObject({ headerRow: 1, date: 0, valueDate: 2, description: [1], debit: 3, credit: 4, balance: 5, decimal: "," });
  });

  it("settles US dates and decimal points from the values", () => {
    const table = readCsv(buildCsv(["Posting Date", "Description", "Amount", "Balance"], [["10/22/2026", "SYSCO", "-1,234.56", "8,765.44"]], ","));
    expect(heuristicProposal(mappingSample(table))).toMatchObject({ date: 0, description: [1], amount: 2, balance: 3, dateOrder: "MDY", decimal: "." });
  });

  it("a headerless table: dates, the first number, the longest text", () => {
    const table = [["10/02/2026", "-1234.56", "*", "", "SYSCO ACH DEBIT"], ["10/13/2026", "-250.00", "*", "1042", "CHECK # 1042"]];
    expect(heuristicProposal(table)).toMatchObject({ headerRow: -1, date: 0, amount: 1, description: [4], dateOrder: "MDY" });
  });

  it("no date anywhere: no proposal", () => {
    expect(heuristicProposal([["a", "b"], ["c", "d"]])).toBeNull();
  });
});
