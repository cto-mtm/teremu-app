import { text, toolCall, type MockScript } from "@mtmcya/assistant/testing";

/**
 * What the scripted model does per prompt (case-insensitive substring;
 * longest key wins) when TEREMU_TEST_MOCKS is set. One script serves the
 * integration suite (test/assistant.test.ts) and the e2e smoke, so the
 * keys below are the prompts those tests send.
 */
const from30 = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

export const script: MockScript = {
  margen: [toolCall("getDishCosts", { order: "lowestMargin", limit: 5 }), text("Estos son los platos con **menor margen**. El primero está por debajo de su objetivo.")],
  margin: [toolCall("getDishCosts", { order: "lowestMargin", limit: 5 }), text("These are the dishes with the **lowest margin**. The first one is under its target.")],
  rentable: [toolCall("getDishCosts", { order: "highestMargin", limit: 5 }), text("Estos son los platos **más rentables**, de mayor margen a menor.")],
  "subido de precio": [toolCall("getPriceChanges", { from: from30, direction: "up", limit: 10 }), text("Estos ingredientes han **subido** de precio en los últimos 30 días.")],
  tomate: [toolCall("searchIngredients", { text: "tomate" }), text("El tomate está a su último precio registrado; ha **subido** respecto al anterior.")],
  vinos: [toolCall("listIngredientsByCategory", { subcategory: "wine" }), text("Tienes estos **vinos** en la despensa, con su stock y el valor total.")],
  wines: [toolCall("listIngredientsByCategory", { subcategory: "wine" }), text("These are the **wines** in your pantry, with stock and total value.")],
  // Category-only path (alcohol = wine + beer + spirits); the key is a prefix so the accent does not matter.
  "bebidas alcoh": [toolCall("listIngredientsByCategory", { category: "alcohol" }), text("Estas son tus **bebidas alcohólicas**: vinos, cervezas y destilados.")],
  "sin categor": [toolCall("listIngredientsByCategory", { category: "other" }), text("Estos ingredientes no tienen categoría (cuentan como «otros»).")],
  "toda la despensa": [toolCall("listIngredientsByCategory", {}), text("Esta es toda tu despensa, con el valor del stock.")],
  cervezas: [toolCall("listIngredientsByCategory", { subcategory: "beer", inStockOnly: true }), text("Estas son las **cervezas** que tienes en stock.")],
  facturas: [toolCall("getRecentInvoices", {}), text("Estas son las últimas facturas aprobadas.")],
  invoices: [toolCall("getRecentInvoices", {}), text("These are the latest approved invoices.")],
  // The invoice id is the one test/assistant.test.ts seeds on purpose.
  "lineas de la factura": [toolCall("getInvoiceLineItems", { id: "factura-iva" }), text("Estas son las líneas de esa factura, con neto e impuesto.")],
  "iva he pagado": [toolCall("getTaxSummary", { period: "quarter" }), text("Este es el **IVA soportado** de este trimestre, por tipo.")],
  "iva este año": [toolCall("getTaxSummary", { period: "year" }), text("Este es el IVA soportado del año, por tipo.")],
  // A past quarter: any day inside it names it.
  "iva del tercer trimestre": [toolCall("getTaxSummary", { period: "quarter", day: "2026-08-15" }), text("IVA soportado del tercer trimestre, por tipo.")],
  "tax have i paid": [toolCall("getTaxSummary", { period: "quarter" }), text("This is the **purchase tax** you paid this quarter, by rate.")],
  "beverage cost": [toolCall("getFoodBeverageCost", {}), text("Your **beverage cost** this month, beside food cost.")],
  "de bebida": [toolCall("getFoodBeverageCost", {}), text("Tu **costo de bebida** este mes, junto al costo de comida.")],
  // Fixed periods for the delivery-date and cap cases in test/assistant.test.ts.
  "comida de octubre": [toolCall("getFoodBeverageCost", { from: "2026-10-01", to: "2026-10-31" }), text("Costo de comida y bebida de octubre.")],
  "comida de noviembre": [toolCall("getFoodBeverageCost", { from: "2026-11-01", to: "2026-11-30" }), text("Costo de comida y bebida de noviembre.")],
  "comida desde 2020": [toolCall("getFoodBeverageCost", { from: "2020-01-01" }), text("Costo de comida desde 2020, hasta donde llega tu plan.")],
  "lineas del ticket": [toolCall("getInvoiceLineItems", { id: "ticket-bruto" }), text("Estas son las líneas del ticket, en neto.")],
  "bebida del trimestre": [toolCall("getFoodBeverageCost", { range: "quarter" }), text("Costo de bebida del trimestre, como en el Panel.")],
  "que se me acaba": [toolCall("getLowStock", { withinDays: 7, limit: 15 }), text("Esto se te acaba pronto, por los dias de stock que quedan.")],
  "pedido a pescados": [toolCall("getLowStock", { withinDays: 7, limit: 15, vendor: "Pescados Paco" }), text("Este es el pedido para Pescados Paco; lo envias desde la lista de compra.")],
  "que plato se vende": [toolCall("getSales", { by: "dish", limit: 15 }), text("Estos son tus platos mas vendidos.")],
  "mejor dia": [toolCall("getSales", { by: "weekday", limit: 7 }), text("Asi venden tus dias de la semana, en un dia medio.")],
  "mas barato el tomate": [toolCall("compareVendors", { ingredient: "tomate" }), text("Esto te ha cobrado cada proveedor por el tomate.")],
  "si el tomate sube": [toolCall("getCostImpact", { ingredient: "tomate", changePct: 10, limit: 10 }), text("Asi cambiarian tus platos si el tomate sube un 10 %.")],
  "por revisar": [toolCall("getTriageQueue", {}), text("Estos documentos esperan tu revision en Triaje.")],
  "como va el tpv": [toolCall("getPosStatus", {}), text("Este es el estado de tu TPV.")],
  "como va el banco": [toolCall("getBankStatus", {}), text("Asi esta la conciliacion del banco.")],
  "apunta ventas": [toolCall("proposeRevenue", { date: "2026-11-01", amount: 850 }), text("Te propongo apuntar 850 de ventas el 1 de noviembre; confirma la tarjeta.")],
  "apunta un gasto": [toolCall("proposeExpense", { date: "2026-11-01", amount: 120, tag: "Luz" }), text("Te propongo el gasto de luz; confirma la tarjeta.")],
  proveedores: [toolCall("getVendors", { limit: 10 }), text("Estos son tus proveedores por gasto total.")],
  "cuanto llevo": [toolCall("getCounts", {}), text("Esto es lo que llevas registrado.")],
  "escaneos me quedan": [text("Te quedan escaneos este mes según tu plan — mira el dato de arriba; al agotarlos, sube de plan en Ajustes.")],
  "que puedes hacer": [toolCall("getAppHelp", {}), text("Esto es lo que puedo hacer y dónde está cada cosa en la app.")],
  "como funciona triage": [toolCall("getAppHelp", { topic: "triage" }), text("Así funciona Triage.")],
  "lista de la compra": [toolCall("getAppHelp", { topic: "lista de la compra" }), toolCall("openScreen", { screen: "pantry", sheet: "grocery" }), text("Te abro la lista de compra: lo que toca pedir esta semana, por proveedor.")],
  "grocery list": [toolCall("getAppHelp", { topic: "grocery list" }), toolCall("openScreen", { screen: "pantry", sheet: "grocery" }), text("Opening your grocery list: what to order this week, by vendor.")],
  impuestos: [toolCall("getAppHelp", { topic: "impuestos" }), text("Teremu no lleva impuestos: solo sabe si tus precios de carta los incluyen, y descuenta esa parte al calcular el margen.")],
  taxes: [toolCall("getAppHelp", { topic: "taxes" }), text("Teremu does no tax work: it only knows whether your menu prices include tax, and nets that out of the margin.")],
  ventas: [toolCall("getRevenue", { from: from30 }), text("Ventas de los últimos 30 días, día a día.")],
  gastos: [toolCall("getExpenses", { from: from30 }), text("Gastos etiquetados de los últimos 30 días.")],
  escanear: [toolCall("openScanner", {}), text("Te abro el escáner.")],
  scan: [toolCall("openScanner", {}), text("Opening the scanner.")],
  "que dias abrimos": [toolCall("getRestaurantNotes", {}), text("Según las notas que guardaste, esto es lo que tengo sobre tus días de apertura.")],
  "what should you know": [toolCall("getRestaurantNotes", {}), text("These are the notes you saved about your restaurant.")],
  horario: [toolCall("getRestaurantListing", {}), text("Este es el horario que confirmaste, con la dirección y el teléfono.")],
  "opening hours": [toolCall("getRestaurantListing", {}), text("These are the hours you confirmed, with the address and phone.")],
  valoracion: [toolCall("getRestaurantListing", {}), text("Esta es tu valoración actual en Google y cuántas reseñas tienes.")],
  rating: [toolCall("getRestaurantListing", {}), text("This is your current Google rating and review count.")],
  // The Menu page's "Cuéntaselo al asistente" prompt (menu.interview.prompt).
  "platos y preparaciones": [toolCall("listMenuItems", {}), text("Esto es lo que ya tienes en la carta. ¿Qué preparas por adelantado: fondos, salsas, masas?")],
  ternera: [
    toolCall("proposeIngredient", { name: "Ternera", unit: "kg", category: "meat" }),
    text("Te propongo añadir la ternera a la despensa; confírmalo y la uso en la receta."),
  ],
  // The ingredient id is the one test/assistant.test.ts seeds on purpose.
  sofrito: [
    toolCall("proposeMenuItem", {
      kind: "prep",
      name: "Sofrito",
      price: 0,
      targetMarginPct: 0,
      yield: { qty: 2, unit: "L" },
      recipe: [{ ingredientId: "tomate-interview", name: "Tomate", qty: 3, unit: "kg" }],
      active: true,
    }),
    text("Te propongo el sofrito como preparación; confírmalo y lo guardo."),
  ],
  hola: [text("¡Hola! Puedo mirar precios de ingredientes, márgenes de platos, facturas, ventas y gastos de este restaurante.")],
};
