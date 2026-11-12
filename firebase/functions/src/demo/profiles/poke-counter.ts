import type { ProfileSpec } from "../engine.js";

/**
 * "Ohana Poke Co." — the owner-chef persona's shop (docs/persona-owner-
 * chef.md): a one-location poke counter in Louisville, KY, lunch-heavy,
 * closed Sundays. The owner buys three ways — a twice-weekly run to a
 * cash-and-carry (rice, produce, sauces, the bowls and labels), a local
 * fish supplier, and a weekly broadline delivery — and sells a second
 * line: grab-and-go salmon bowls for coffee shops, at a wholesale price.
 * Packaging is part of the plate cost (a kraft bowl and lid on every
 * bowl, a label on the wholesale one).
 *
 * Seeded state: salmon +8.0% on the latest Ohio Valley Seafood delivery
 * — the "your prices went up" alert — and the wholesale bowl, priced the
 * way owners price for cafés (well under the counter price), slips under
 * its 58% target because of it (≈59.6% at the old price, ≈57.5% now). The hero is the counter's Spicy Salmon Poke
 * Bowl. The two pending documents carry no salmon: approving them leaves
 * the alert standing. Every name and address is invented.
 */
export const pokeCounter: ProfileSpec = {
  name: "poke-counter",
  restaurantName: "Ohana Poke Co.",
  prng: 20261112,
  currency: "USD",
  country: "US",
  vendors: {
    fish: { name: "Ohio Valley Seafood", days: [2, 5], span: 3.5, phone: "+15025550188" },
    depot: { name: "Bluegrass Cash & Carry", days: [1, 4], span: 3.5 },
    broad: { name: "Commonwealth Foodservice", days: [3], span: 7 },
  },
  ingredients: {
    salmon: {
      name: "Atlantic Salmon (sushi grade)", unit: "lb", category: "seafood", subcategory: "fish", vendor: "fish", base: 10.5,
      // +8.0% on the latest delivery — the alert the persona doc quotes.
      price: (_d, lastDelivery) => (lastDelivery ? 11.34 : 10.5), counted: true,
    },
    ahi: { name: "Ahi Tuna Loin", unit: "lb", category: "seafood", subcategory: "fish", vendor: "fish", base: 13.8, counted: true },
    tofu: { name: "Firm Tofu", unit: "lb", category: "dry", subcategory: "legumes", vendor: "broad", base: 2.2 },
    avocados: { name: "Hass Avocados", unit: "each", category: "produce", subcategory: "fruit", vendor: "depot", base: 1.05 },
    cucumber: { name: "English Cucumbers", unit: "lb", category: "produce", subcategory: "vegetables", vendor: "depot", base: 0.9 },
    scallions: { name: "Scallions", unit: "bunch", category: "produce", subcategory: "vegetables", vendor: "depot", base: 0.85 },
    onion: { name: "Sweet Onions", unit: "lb", category: "produce", subcategory: "vegetables", vendor: "depot", base: 0.75 },
    rice: { name: "Sushi Rice (50 lb)", unit: "lb", category: "dry", subcategory: "rice_grains", vendor: "depot", base: 1.1 },
    vinegar: { name: "Seasoned Rice Vinegar", unit: "gal", category: "dry", subcategory: "oil_vinegar", vendor: "depot", base: 9.5 },
    sugar: { name: "Cane Sugar", unit: "lb", category: "dry", subcategory: "sweeteners", vendor: "depot", base: 0.64 },
    shoyu: { name: "Shoyu", unit: "gal", category: "dry", subcategory: "sauces", vendor: "depot", base: 12 },
    sesame: { name: "Toasted Sesame Oil", unit: "gal", category: "dry", subcategory: "oil_vinegar", vendor: "depot", base: 28 },
    mayo: { name: "Mayonnaise", unit: "gal", category: "dry", subcategory: "sauces", vendor: "depot", base: 15.9 },
    sriracha: { name: "Sriracha", unit: "gal", category: "dry", subcategory: "sauces", vendor: "depot", base: 22 },
    seaweed: { name: "Seaweed Salad (frozen)", unit: "lb", category: "seafood", subcategory: null, vendor: "broad", base: 6.5 },
    spam: { name: "Spam (12 oz can)", unit: "each", category: "meat", subcategory: "pork", vendor: "broad", base: 3.2 },
    nori: { name: "Nori Sheets", unit: "each", category: "dry", subcategory: null, vendor: "broad", base: 0.12 },
    passion: { name: "Passion Fruit Purée", unit: "gal", category: "beverage", subcategory: "juice", vendor: "broad", base: 18 },
    // Packaging is a cost of the bowl (persona gap #3): bought with the food.
    bowls: { name: "Kraft Poke Bowl + Lid", unit: "each", category: "cleaning", subcategory: "paper_disposables", vendor: "depot", base: 0.32 },
    labels: { name: "Grab-and-Go Labels", unit: "each", category: "cleaning", subcategory: "paper_disposables", vendor: "depot", base: 0.06 },
  },
  dishes: [
    // Sides first: the bowls build on them.
    { key: "sushi_rice", name: "Sushi Rice (side)", price: 3, target: 85, avg: 4,
      recipe: { rice: 5, vinegar: 0.6, sugar: 0.2 } },
    { key: "spicy_mayo", name: "Spicy Mayo (side)", price: 1, target: 80, avg: 6,
      recipe: { mayo: 1, sriracha: 0.25 } },
    { key: "salmon_bowl", name: "Spicy Salmon Poke Bowl", price: 14.5, target: 68, avg: 42,
      recipe: { salmon: 4, avocados: [0.5, "each"], cucumber: 1.5, scallions: [0.05, "bunch"], shoyu: 0.5, bowls: [1, "each"] },
      subs: { sushi_rice: 1, spicy_mayo: 1 } },
    { key: "ahi_bowl", name: "Classic Ahi Poke Bowl", price: 15.5, target: 68, avg: 30,
      recipe: { ahi: 4, avocados: [0.5, "each"], cucumber: 1.5, onion: 1, shoyu: 0.6, sesame: 0.15, bowls: [1, "each"] },
      subs: { sushi_rice: 1 } },
    { key: "tofu_bowl", name: "Tofu Poke Bowl", price: 12, target: 75, avg: 10,
      recipe: { tofu: 6, avocados: [0.5, "each"], cucumber: 1.5, scallions: [0.05, "bunch"], shoyu: 0.6, sesame: 0.15, bowls: [1, "each"] },
      subs: { sushi_rice: 1 } },
    // The side line: same fish, a café's price — the margin the persona asks about.
    { key: "wholesale_bowl", name: "Grab-and-Go Salmon Bowl (café wholesale)", price: 8.5, target: 58, avg: 14,
      recipe: { salmon: 3.5, avocados: [0.25, "each"], cucumber: 1, shoyu: 0.4, bowls: [1, "each"], labels: [1, "each"] },
      subs: { sushi_rice: 1 } },
    { key: "seaweed_salad", name: "Seaweed Salad", price: 4.5, target: 65, avg: 12,
      recipe: { seaweed: 3, sesame: 0.05 } },
    { key: "musubi", name: "Spam Musubi", price: 4, target: 70, avg: 16,
      recipe: { spam: [0.25, "each"], nori: [0.5, "each"], shoyu: 0.2, sugar: 0.1 },
      subs: { sushi_rice: 0.5 } },
    { key: "lemonade", name: "Passion Fruit Lemonade", price: 3.5, target: 85, avg: 25,
      recipe: { passion: 1.5, sugar: 0.6 } },
  ],
  hero: "salmon_bowl",
  sales: {
    // Lunch counter, closed Sundays, Friday the peak; logged after close.
    dayFactor: [0, 0.85, 0.9, 1.0, 1.0, 1.25, 1.15],
    trendPerWeek: 0.015,
    qtyJitter: [0.82, 1.18],
    extras: [1.1, 1.18],
    hour: 16,
  },
  purchaseJitter: [1.06, 1.16],
  purchaseHorizon: "last-week",
  stock: { daysBase: 2.5, daysJitter: 2, countedDaysAgo: 5 },
  expenses: [
    [50, "Staff", 1450, "Part-time line cooks"],
    [44, "Utilities", 380, "LG&E electric & gas"],
    [37, "Marketing", 60, "Canva Pro + Instagram boost"],
    [30, "Staff", 1450, "Part-time line cooks"],
    [23, "Utilities", 395, "LG&E electric & gas"],
    [16, "Maintenance", 210, "Walk-in cooler service"],
    [9, "Staff", 1450, "Part-time line cooks"],
    [3, "Utilities", 405, "LG&E electric & gas"],
  ],
  // Rendered receipts (scripts/demo-receipts) — the printed lines ARE these lines.
  pending: [
    {
      // The cash-and-carry run, snapped in the parking lot. No hike on it.
      id: "depot", photo: "receipt-demo-poke-depot.jpg", rendered: true, minutesAgo: 35, vendor: "depot", docDate: "2026-11-09",
      print: { invoiceNo: "BCC-118204", customer: "Ohana Poke Co.", address: "4400 Produce Row · Louisville, KY 40218", tagline: "Wholesale for food businesses", tax: 0 /* resale: no sales tax on food for resale */ },
      lines: [
        { key: "rice", name: "Sushi Rice (50 lb)", qty: 50, unit: "lb", unitPrice: 1.1, total: 55 },
        { key: "avocados", name: "Hass Avocados", qty: 48, unit: "each", unitPrice: 1.05, total: 50.4 },
        { key: "cucumber", name: "English Cucumbers", qty: 18, unit: "lb", unitPrice: 0.9, total: 16.2 },
        { key: "scallions", name: "Scallions", qty: 6, unit: "bunch", unitPrice: 0.85, total: 5.1 },
        { key: "bowls", name: "Kraft Poke Bowl + Lid", qty: 300, unit: "each", unitPrice: 0.32, total: 96 },
      ],
    },
    {
      // Fish without salmon on purpose: approving it must not roll the
      // salmon price again and wipe the alert the seeded hike raised.
      id: "fish", photo: "receipt-demo-poke-fish.jpg", rendered: true, minutesAgo: 12, vendor: "fish", docDate: "2026-11-10",
      print: { invoiceNo: "OVS-55127", customer: "Ohana Poke Co.", address: "1300 River Road · Louisville, KY 40206", tagline: "Fresh fish, river to counter", note: "Keep refrigerated · Received by: ______" },
      lines: [
        { key: "ahi", name: "Ahi Tuna Loin", qty: 12, unit: "lb", unitPrice: 13.8, total: 165.6 },
        { key: null, name: "Hamachi Loin", qty: 4, unit: "lb", unitPrice: 15.25, total: 61, category: "seafood", subcategory: "fish" },
      ],
    },
  ],
};
