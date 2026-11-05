import { describe, expect, it } from "vitest";
import { CATEGORIES, CATEGORY_GROUPS, categoryGroup } from "./vocab.js";

// Food vs beverage (docs/client-feedback-2026-11-plan.md #12): a derived
// grouping, never stored. The Beverage % card and the spend drilldown's
// first level both read it.
describe("categoryGroup", () => {
  it("puts beverage and alcohol in beverage", () => {
    expect(categoryGroup("beverage")).toBe("beverage");
    expect(categoryGroup("alcohol")).toBe("beverage");
  });

  it("puts cleaning and the `other` catch-all in supplies", () => {
    expect(categoryGroup("cleaning")).toBe("supplies");
    expect(categoryGroup("other")).toBe("supplies");
  });

  it("puts every edible category in food", () => {
    for (const c of ["produce", "meat", "poultry", "seafood", "dairy", "bakery", "dry"] as const) {
      expect(categoryGroup(c)).toBe("food");
    }
  });

  it("covers every category with a known group", () => {
    for (const c of CATEGORIES) expect(CATEGORY_GROUPS).toContain(categoryGroup(c));
  });
});
