import { describe, expect, it } from "vitest";
import { stockValue } from "./stock.js";
import { categoryOf } from "./vocab.js";

describe("stockValue", () => {
  it("is qty × price, never negative, 0 when unpriced", () => {
    expect(stockValue(12, 6.5)).toBe(78);
    expect(stockValue(-3, 6.5)).toBe(0);
    expect(stockValue(4, null)).toBe(0);
    expect(stockValue(4, undefined)).toBe(0);
  });
});

describe("categoryOf", () => {
  it("finds the parent of every subcategory", () => {
    expect(categoryOf("wine")).toBe("alcohol");
    expect(categoryOf("soft_drinks")).toBe("beverage");
    expect(categoryOf("cured_meats")).toBe("meat");
  });
});
