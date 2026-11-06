import { describe, expect, it } from "vitest";
import { mergeTx, txKeyMaterials, type MergeableTx } from "./dedupe.js";
import { lastDayOf, periodCovered, previousMonth } from "./period.js";
import { parseN43 } from "./n43.js";
import { readCsv, readStatementTable } from "./csv.js";
import { buildCsv, buildN43 } from "./fixtures/build.js";

// The dedupe key material: overlapping statements, the occurrence index n,
// and a CSV and a Norma 43 of the same days converging (docs/bank-feeds.md
// §Dedupe). The server hashes these strings into document ids.

const row = (bookedOn: string, amountMinor: number) => ({ bookedOn, amountMinor });

describe("txKeyMaterials", () => {
  it("numbers identical (date, amount) pairs in file order", () => {
    expect(txKeyMaterials("acc", [row("2026-10-05", -350), row("2026-10-05", -350), row("2026-10-05", -400), row("2026-10-06", -350)])).toEqual([
      "acc|2026-10-05|-350|0",
      "acc|2026-10-05|-350|1",
      "acc|2026-10-05|-400|0",
      "acc|2026-10-06|-350|0",
    ]);
  });

  it("gives the overlapping days of two statements the same keys", () => {
    const septOct = [row("2026-09-20", -1000), row("2026-10-05", -350), row("2026-10-05", -350), row("2026-10-12", -99)];
    const oct = [row("2026-10-05", -350), row("2026-10-05", -350), row("2026-10-12", -99), row("2026-10-20", -5000)];
    const a = new Set(txKeyMaterials("acc", septOct));
    const b = txKeyMaterials("acc", oct);
    expect(b.filter((k) => a.has(k))).toHaveLength(3);
    expect(b.filter((k) => !a.has(k))).toEqual(["acc|2026-10-20|-5000|0"]);
  });

  it("adds only the extra occurrence when a later file has more identical pairs", () => {
    const morning = new Set(txKeyMaterials("acc", [row("2026-10-05", -350)]));
    const evening = txKeyMaterials("acc", [row("2026-10-05", -350), row("2026-10-05", -350)]);
    expect(evening.filter((k) => !morning.has(k))).toEqual(["acc|2026-10-05|-350|1"]);
  });

  it("is per account", () => {
    expect(txKeyMaterials("a", [row("2026-10-05", -350)])).not.toEqual(txKeyMaterials("b", [row("2026-10-05", -350)]));
  });

  it("converges across formats: the bank's CSV and its Norma 43 of the same days", () => {
    const [n43] = parseN43(
      buildN43({ from: "2026-10-01", to: "2026-10-31", openingMinor: 100_000, movements: [{ date: "2026-10-02", amountMinor: -12_345, texts: ["RECIBO ENDESA"] }, { date: "2026-10-05", amountMinor: 100_000 }] }),
    );
    const table = readCsv(buildCsv(["Fecha", "Fecha valor", "Movimiento", "Más datos", "Importe", "Saldo"], [
      ["02/10/2026", "02/10/2026", "RECIBO", "ENDESA", "-123,45", "876,55"],
      ["05/10/2026", "05/10/2026", "INGRESO", "", "1.000,00", "1.876,55"],
    ]));
    const mapping = { date: 0, valueDate: 1, description: [2, 3], amount: 4, balance: 5 };
    const csv = readStatementTable(table, { headerRow: 0, signature: "h_test" }, mapping, "csv", { dateOrder: "DMY", decimal: "," });
    expect(txKeyMaterials("acc", csv.rows)).toEqual(txKeyMaterials("acc", n43.rows));
  });
});

describe("mergeTx", () => {
  const stored: MergeableTx = { description: "RECIBO ENDESA", descriptionFrom: "csv" };
  it("lets the richer format's description win and fills what was missing", () => {
    expect(mergeTx(stored, { bookedOn: "2026-10-02", amountMinor: -1, description: "ENDESA ENERGIA SAU ADEUDO SEPA", creditorId: "ES12000A81948077", valueOn: "2026-10-03" }, "n43")).toEqual({
      description: "ENDESA ENERGIA SAU ADEUDO SEPA",
      descriptionFrom: "n43",
      creditorId: "ES12000A81948077",
      valueOn: "2026-10-03",
    });
  });
  it("never lets a poorer format replace a description, nor overwrite a filled field", () => {
    const rich: MergeableTx = { description: "ENDESA ENERGIA", descriptionFrom: "n43", reference: "2026/318" };
    expect(mergeTx(rich, { bookedOn: "2026-10-02", amountMinor: -1, description: "x", reference: "OTHER" }, "pdf")).toEqual({});
  });
});

describe("statement period", () => {
  it("asks for the previous month", () => {
    expect(previousMonth("2026-11-01")).toBe("2026-10");
    expect(previousMonth("2027-01-15")).toBe("2026-12");
    expect(lastDayOf("2026-02")).toBe("2026-02-28");
  });
  it("counts a month covered within a few days of its end", () => {
    expect(periodCovered("2026-10-31", "2026-10")).toBe(true);
    expect(periodCovered("2026-10-28", "2026-10")).toBe(true);
    expect(periodCovered("2026-10-20", "2026-10")).toBe(false);
    expect(periodCovered(undefined, "2026-10")).toBe(false);
  });
});
