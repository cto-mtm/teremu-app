# Prep recipes (preparaciones)

Status: **built 2026-10-19**, with the unused-ingredient warning (§ Unused ingredients). A *prep* is a recipe the kitchen makes in batches and
uses inside other recipes — a stock, a sauce, a dough, a pico de gallo. It is not
sold, so it has a **yield** instead of a price.

## Why

Sub-recipes already exist (`recipeLine.subItemId`, expanded recursively for costing
and stock depletion), but the thing a line points at must be a *dish*: it has a menu
price and a target margin, it shows up in the margin list, the Pulse sales sheet, the
menu-engineering matrix, the POS matcher and the assistant's "least profitable dish".
And its quantity is "portions", so "50 ml of demi-glace from a 2 L batch" has to be
typed as `0.025` portions. Kitchens think in batches and yields, not in portions of a
fake dish.

## Model

One collection, `restaurants/{rid}/menuItems` — a prep is a menu item with a kind:

| Field | Dish | Prep |
|---|---|---|
| `kind` | `"dish"` or absent | `"prep"` |
| `price`, `targetMarginPct` | as today | stored as `0` (the API forces it) |
| `yield` | absent | `{ qty, unit }` — what one batch makes (`2` `L`, `24` `each`) — **required** |
| `prepMinutes` | per plate | per batch |
| `recipe` | per plate | per batch |

`kind` is shared vocabulary (`MENU_ITEM_KINDS` in `shared/src/vocab.ts`); the entity
schemas stay mirrored (`models.ts` strict, `schemas.ts` lenient). One collection,
not a new one, because everything that walks recipes (costing, depletion, cycle
guard, the editor's picker) already resolves `subItemId` against `menuItems`.

### Lines that use a sub-recipe

A recipe line pointing at a sub-recipe gets an optional `unit`:

- **with `unit`, sub has a `yield`** → the line uses `qty unit` of the batch:
  `multiplier = convert(qty, unit → yield.unit) / yield.qty`. 50 ml of a 2 L
  demi-glace = 0.025 batches.
- **without `unit`** → `qty` is batches / portions, exactly as today
  (`multiplier = qty`). Every existing line keeps its meaning.
- **incompatible unit** (g of something yielding L) → the line is uncostable:
  `plateCost` flags `missing`, depletion skips it. The editor only offers units
  compatible with the yield (`compatibleUnits`), so this needs a hand-edited doc.

That rule lives once, in `subMultiplier()` in `shared/src/cost.ts`, used by
`plateCost` and by a shared `expandUsage()` — which replaces the two copies that
existed (app `domain.ts` and API `pipeline.ts`). The demo engine keeps its own
twin on purpose (spec keys, pinned numbers; `docs/demo-profiles.md`) and its subs
are unit-less portions, so its numbers do not move.

Cost of a prep = `plateCost(prep)` = one batch (ingredients + prep labor). Cost per
yield unit = batch cost / `yield.qty`, shown as "€2.10 / L".

## Estimated prices (before the first receipt)

A new owner's dishes come from the menu import with AI recipe drafts, but the
pantry has no prices yet — every plate used to cost 0 and show a 100 % margin.
Now:

- The recipe drafts (`menuscan.ts draftRecipes`, one `llm.ts` call) also return,
  per line, `estPrice` per `estPriceUnit`: what a small restaurant in the
  location's country typically pays its supplier, in the base currency
  (`MARKET` line in the prompt, from `planInfo.country` / `currency`).
- When the wizard creates a new ingredient it stores that as
  `estUnitPrice` (per stock unit) next to `lastUnitPrice: null`
  (`models.ts` strict / `schemas.ts` lenient, `POST /ingredients`).
- **One rule, in `costPrice()` (`shared/src/cost.ts`):** the receipt price
  when there is one, else the estimate. `plateCost` reports `estimated`
  (some line used an estimate) and `unknown` (no line could be priced at
  all). The first approved invoice that prices the ingredient wins; the
  estimate is never written over and never read again for it.
- Every surface says so: the menu list ("estimated prices", "est." next to
  the margin), the dish page ("From estimated prices…", "est." per
  breakdown row), the assistant's `getDishCosts` (`estimated`, a null
  margin when `unknown`). An `unknown` cost shows "prices needed", never 0.
- Margin **alerts** (Pulse) ignore estimated costs: an alert is about real
  prices moving. The menu-engineering matrix leaves `unknown` dishes out.
- Pantry value and price history read only real prices.

## Where preps are excluded

Preps are never sold, so every surface about **sales, prices or margins** reads
*dishes* (`active && kind !== "prep"`):

| Surface | File | Behaviour |
|---|---|---|
| Menu list (margin cards) | `MenuPage.vue` | Two tabs: *Platos* and *Preparaciones* |
| Margin alerts, sales sheet, menu-engineering matrix | `PulsePage.vue`, `domain.ts` `menuEngineering` | dishes only |
| Production planner | `PantryPage.vue` | dishes only (planning by batch is a follow-up) |
| Imported dishes still without recipe | `MenuPage.vue` | dishes only (imports are dishes) |
| POS catalog matching, link confirm, daily projection | `pos/catalog.ts`, `pos/project.ts` | dishes only; confirming a prep → `dish_not_found`; a POS-linked dish turned into a prep sends its product back to the import (it becomes a dish of its own) and loses its POS price (`priceSource`) |
| Listing menu matching and price updates | `listing/jobs.ts`, `listing/commit.ts` | dishes only; `update_price` on a prep → `unknown_menu_item` |
| Assistant `getDishCosts`, dish counts | `assistant/code/dishCost.ts`, `counts.ts` | dishes only |

Everywhere a recipe is **walked** (costing, depletion, the grocery list, "dishes using
this ingredient"), preps are included — that is the point.

## UI

- **Menu → Preparaciones tab**: each prep card shows its yield, batch cost, cost per
  yield unit and how many dishes use it. "+ Nueva preparación" opens the editor in
  prep mode.
- **Editor**: a *Plato / Preparación* switch at the top. Prep mode swaps price and
  target margin for *Rinde* (qty + unit), labels say "per batch". The component picker
  (`RecipePickerSheet.vue` over `IngredientPicker.vue`, full height on phones) is
  searchable and lists *Sugerencias* on top (ingredients sharing a word with the
  recipe's name, then the most used — `recipeSuggestions`), then *Preparaciones*, then
  other dishes, then ingredients; the item being edited and anything that already uses
  it (`recipeDependents`, so no cycle) are left out. "+ Añadir ingredientes" is
  tap-to-add: tap any number of rows, "N seleccionados · Continuar" adds one line each
  with the stock / yield unit preselected and focus on the first qty. Tapping a line's
  name opens the same picker in *change* mode (one tap swaps the component and resets
  its unit). "Crear «…»" (a new pantry ingredient) sits under a search with no exact
  match. A line with a component but no qty blocks Save until filled or removed. A line on a prep
  gets a unit select (units compatible with the yield, defaulting to it); a line on a
  dish keeps "portions".
- **Detail page** for a prep: yield, batch cost, cost per unit, the dishes that use it
  (linked), and the cost breakdown. No price, margin or sales cards.
- **No recipe yet** (dish or prep): the list rows carry a quiet "sin ingredientes" tag and
  a dish shows no margin (the cost is unknown, not zero). On the detail page the
  breakdown card says so, right under the header, and for `menu: edit` members builds
  the recipe in place (`RecipeBuilder.vue`, 2026-11-06):
  - **Sugerencia**: a recipe drafted by `POST /menu/draft-recipes` (the menu wizard's
    route — its per-member 5 s cooldown, waited out twice at most, and the daily
    `menuAi` cap), only lines matched to a live pantry ingredient (others are named in
    a quiet line, never created), each qty / unit editable or removable, with the live
    plate cost and margin; **Usar esta receta** saves it. Asked once per dish: the reply
    is kept by the kitchen store for the session and on the device
    (`lib/recipeDraft.ts`, `teremu-recipe-suggestion:<rid>:<id>`, dropped on rename or
    once the dish has a recipe) — a throwaway hint, so no field on the dish doc.
    Capped, failed or an empty pantry: no block, just the list.
  - **The pantry list** (`IngredientPicker` with `ranked`): ingredients and preps,
    never the item or anything using it; name matches and the most used first, then
    preps, then the rest last-bought first (`rankRecipeComponents`); 8 rows until
    "Ver todos", a search, "Crear «…»" under it. Tapping a row adds a line with the
    stock / yield unit and focuses its qty; tapping again or × removes it. A sticky
    **Guardar · N ingredientes · cost** saves (a picked row without qty blocks it).
  - Both save through `kitchen.saveMenuItem`; the lines are `useRecipeDraft`
    (`app/src/composables/`), the same state, units, qty rule and saved shape as the
    Menu editor. Once saved the page shows the breakdown and margin in place.
  An empty pantry gets a short line, "Crear ingrediente" and links to the pantry and
  the scanner. With a recipe, the card header carries "Editar receta"
  (`/menu?edit=<id>&from=dish`; `from=dish` sends the editor back to the detail page when
  it closes; `add=1` also opens the picker on arrival, for any other caller).

## Migration

None. `kind` absent = dish, a unit-less sub line = batches, so every existing doc reads
as before. A dish that is really a prep (price 0, used as a sub-recipe) is converted by
the owner with the editor's switch: its existing usages stay unit-less (= batches)
until a line is edited to use a unit.

## Tests

- Unit (`shared/src/cost.test.ts`): yield multiplier, unit-less legacy portions,
  incompatible unit → missing, `expandUsage` through a prep.
- Integration (`firebase/functions/test/menu.test.ts`): a prep is stored with price 0,
  a prep without `yield` is 400, selling a dish that uses 50 ml of a 2 L prep depletes
  the prep's ingredients by 1/40 of a batch; POS matching and `getDishCosts` skip preps.
- E2E (`e2e/tests/menu/prep-recipe.spec.ts`): create a prep, use it in a dish by ml,
  see the dish cost.

## Unused ingredients

An ingredient that no active recipe uses never reaches a plate cost, so a margin
that leaves it out is wrong without anyone noticing. The pantry flags it
(`unusedIngredients()` in `app/src/lib/domain.ts`, `kitchen.unused`):

- **Used** = some active dish *or prep* has a line on it. An ingredient inside a prep
  counts as used: the prep is a recipe, and a prep nobody uses shows "Sin usar" on its
  own card.
- **Never flagged**: `cleaning` category, and ingredients the owner marked
  `notInRecipes` (packaging, a bottle sold as it is). Nothing is flagged while the
  restaurant has no recipe at all.
- **Pantry list**: a banner with the count and a *Ver* filter, plus a *Sin receta* chip
  per row.
- **Ingredient page**: a warning with the two fixes — *Añadir a una receta* opens
  `LinkToRecipeSheet.vue` (pick a dish or prep, amount per plate / per batch in any
  unit compatible with the stock unit; the line is appended through the normal
  `PUT /menu-items/:id`), and *No va en recetas* sets the flag
  (`PUT /ingredients/:id/recipe-use` `{ notInRecipes }`, pantry edit; undoable).

Linking needs `menu` edit; dismissing needs `pantry` edit — each button shows only
to whoever can use it.

## Not built (follow-ups)

- Planning production by batches of a prep (the Pantry planner lists dishes only).
- Stocking preps (a counted quantity of demi-glace on hand). Today a prep's
  ingredients deplete when a dish using it sells, as if it were made to order.
- Free-form recipe categories beyond *dish / prep* (the printed `section` already
  groups imported dishes).
