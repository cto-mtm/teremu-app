# Outlets plan (shared pantry, several places to sell)

Status: **discovery** (2026-11-12). Nothing is built. This is the record of the design conversation and of a read-only sweep of the code for edge cases. The customer questions in §8 come before any build; several answers could change the design.

Companion docs: `multi-location-plan.md` (restaurant = location, already built), `pos.md` (one POS location per restaurant today), `prep-recipes.md` (the one costing walk), `persona-owner-chef.md` (no counting, no daily logging).

## 1. Where this came from

Field visits on 2026-11-12 (about ten restaurants). Several sell through more than one avenue while buying groceries together:

- a coffee shop and a restaurant that buy for both and move stock between them as needed;
- restaurants with a few food trucks, or a catering business, on combined groceries;
- one group with four locations and a central kitchen that preps ingredients and distributes them, each location finishing the dish.

Today the app gives these owners two wrong choices. Two locations means each combined invoice must land in one pantry or the other. One location means the sales of every avenue blur into one number.

## 2. Vocabulary

| Word | Meaning |
|---|---|
| **Restaurant / location** | `restaurants/{rid}`: one pantry, one invoice inbox, one menu. Unchanged. |
| **Outlet** | A place that sells out of that pantry: dining room, café, truck, catering, a site fed by the central kitchen. New. |
| **Channel** | *How* a sale happened (counter, delivery app, online order). Not an outlet. Kept as a separate dimension so a delivery app's commission never gets modelled as a place. Out of scope here. |
| **Shared** | A cost that belongs to no single outlet. The default for every cost. |

The dividing line between an outlet and a location is the pantry: **shared pantry = outlets of one restaurant; separate pantry = separate locations.**

## 3. The structures to design for

| # | Structure | What it needs |
|---|---|---|
| A | One kitchen, one till (café + dining room on the same POS) | Nothing, or outlets mapped from POS categories or devices |
| B | One kitchen, several tills or POS brands (restaurant + truck) | Outlet on each sale; several POS sources per restaurant |
| C | One kitchen plus an avenue with no till (catering, events) | A manual sale for one outlet on a day the POS covers the others |
| D | Central kitchen feeding N sites | B, plus per-outlet dish prices and availability; possibly per-outlet logins |
| E | Outlets that are separate legal entities (two tax ids, one pantry) | An entity on documents; possibly per-entity bank accounts and tax totals |
| F | Separate kitchens, same owner | Already built (locations). Only lacks a combined view |
| G | Delivery apps out of the same kitchen | A channel, not an outlet (see §2) |

## 4. Core principle: split usage, not purchases

Purchases stay pooled. Nobody is asked to split an invoice or log a transfer.

1. **Each outlet's food cost is theoretical:** what it sold × the recipes, preps expanded to raw ingredients by the existing walk (`expandUsage` in `shared/src/cost.ts`). If site 1's account buys everything and 20% is cooked at site 2, site 2 is still charged for what it sold.
2. **What is bought but not explained by sales is "shared":** waste, staff meals, over-portioning, items with no recipe, stock building up. Shown as its own bucket, or spread by one restaurant-wide rule (by sales or by usage). Never decided per invoice.
3. **Non-food costs carry an optional outlet tag:** truck fuel, a site's rent. Default "shared", remembered per vendor, so triage gains one chip that nobody is forced to touch.

The limit, stated plainly: a per-outlet food cost is only as good as recipe coverage and per-dish sales. Real waste at one outlet cannot be seen without counting stock per outlet, which the persona rules out.

## 5. Decisions so far

- **Outlets live inside one restaurant** (2026-11-12). Linking separate restaurants to one pantry was rejected: every pantry path assumes one owner restaurant.
- **An outlet is billed like a location** (2026-11-12, owner decision), to avoid a four-site group paying one subscription. Reasoning: an outlet with its own POS and inbox costs us what a location costs. How it is charged is open (§9).
- **No per-outlet stock, no transfer logging.** Follows from the persona.

## 6. What the code does today

Items marked ✔ were re-read while writing this. The rest come from the sweep and should be confirmed when the work starts.

### 6.1 Sales and POS

- ✔ A POS day is one revenue doc per **provider and date**: `pos_{provider}_{date}` (`pos/days.ts:47`). The stock ledger `posDays/{provider}_{date}` uses the same key. Two tills of the same brand on one date would overwrite each other.
- ✔ `POST /revenue` answers `409 pos_covers_date` when any provider reported that date (`api.ts:1360`). The block covers the whole restaurant, so structure C (catering beside a POS) is refused today.
- ✔ One location per integration: orders from any other location are dropped at ingest and at projection (`pos/orders.ts:105`, `pos/project.ts:124`), and Square is asked for one location (`providers/square/orders.ts:77`).
- The integration doc `restaurants/{rid}/integrations/{provider}` holds one location, one cursor, one epoch, one manual-sync allowance. Binding a location removes the restaurant's other binding on that merchant (`pos/connections.ts:364`).
- Manual revenue docs have no `source`, no outlet, and any number can share a date. `PUT /revenue/:id` does not re-check the POS collision.
- The only per-order field kept that could identify an outlet is `locationExternalId`. Square's source name, device and dining option are not read.

### 6.2 Catalog and menu

- Links are `posLinks/{provider}_{externalId}`, one price and one `removedAt` each, not keyed by location. Square catalog ids are shared across a merchant's locations.
- A product missing from the bound location's read is marked removed; a dish is archived when all its links are removed. A second location read through the same code would archive what only the first one sells (unless the mass-removal guard trips).
- "Price follows the POS" writes a price only when all linked products agree; a disagreement releases the dish to the owner. Two locations with different prices would do exactly that.
- Two providers have unrelated ids: the same dish is imported twice. The beverage retag is per provider and clears tags it does not vouch for, so two providers would undo each other.

### 6.3 Calculations

- ✔ **Food cost % is purchases ÷ sales** (`app/src/lib/domain.ts:612-639`). There is no theoretical food cost in money, and no actual-versus-theoretical or waste figure anywhere. §4.1 and §4.2 are new calculations, not filters on existing ones.
- Margin is per plate and theoretical: (net price − plate cost) ÷ net price.
- Every figure is computed on read from whole documents. The exception is `theoreticalQty`, written when a sale is recorded. No stored summaries.
- A day with an `amount` and no `itemsSold` is common (typed-in totals, the CSV import, the assistant's `proposeRevenue`). It counts in sales and in nothing per dish. POS days also carry `unattributed` sales that matched no dish.
- Usage is recomputed from the **current** recipes and priced at the **current** `lastUnitPrice`.
- The same figure is computed in more than one place: the sales total (Pulse, `assistant/code/foodBeverage.ts`, `insights.ts`), the food-cost numerator (Pulse and `foodBeverage.ts`), vendor spend (the assistant's `vendors.ts` uses printed totals; the app uses `foodSpend`), units sold per dish (three places), and the demo engine's own food-cost maths.
- Single values that an outlet could want to differ on: a dish's `price`, `active`, `targetMarginPct`, `section`; the restaurant's `salesTaxRate`, `pricesIncludeTax`, `laborRatePerHour`, `timezone`, `name`, `listing`.
- Pinned numbers: the Harbor Bistro food-cost card (28.9%, `test/demo-profiles.test.ts`) and `getFoodBeverageCost` outputs in `test/assistant.test.ts`.

### 6.4 Documents, costs and money

- An invoice carries no uploader, no buyer name and no delivery address. OCR reads the buyer block only to un-swap the vendor, then discards it. `source` is `scan` or `email`; emailed documents keep `email.connectionId`.
- `buyerTaxIds` learns up to ten of the restaurant's own tax ids so they are never mistaken for a vendor's. Which id a given document was billed to is not kept.
- Expenses: `{date, amount, tag, vendorName, note, invoiceId?, period?}`. No outlet-like field. Tags are free text and Free allows three, so tags must not be bent into outlets. Payslips are a strict schema with one total per period.
- Vendor contacts (`vendorContacts/{vendorKey}`) are the natural home for a per-vendor default outlet.
- Several inboxes per restaurant already work (Max allows three); one inbox cannot feed two restaurants.
- Bank accounts are per restaurant and match against the one pool of invoices and expenses. Nothing ties an account to an entity.
- Near-duplicate check: same vendor, same date, total within 2% warns `possible_duplicate`. Delivery notes are pooled by vendor in a date window, with no site.

### 6.5 Tenancy, permissions, billing

- ✔ One subscription per restaurant, `quantity: 1`, and the webhook reads only the first subscription item (`billing.ts:117`, `:193`). No add-on or quantity anywhere.
- `PLAN_LIMITS` are per restaurant: scans, members, inboxes, bank accounts, POS sync cadence. Free locations are capped at three per owner.
- Permissions are per restaurant. Nothing scopes a member to part of a restaurant's data; about 65 route checks and every list route would be involved.
- Demo profiles are each one location. Exports have fixed headers. The planned MCP server is one location per connection.

## 7. Edge cases

"Ours" = we can settle it from the code or the provider's docs. "Ask" = needs an owner's answer (§8).

### Sales

| Case | Why it bites | Who |
|---|---|---|
| Two tills, same brand, same day | Revenue and ledger keys collide (§6.1) | Ours: the key gains the outlet or location |
| Catering sale on a POS day | Refused restaurant-wide today | Ours: the collision rule becomes per outlet |
| One till, two outlets (structure A) | Outlet must come from a POS category, device or source, which we do not read | Ours for what Square exposes; ask whether owners care |
| Sales recorded before outlets existed | No outlet on old docs | Ours: absent = the restaurant's first outlet |
| A total with no dishes | No usage to attribute: the outlet shows sales and no food cost | Ask (catering): is there any record of what was served? |
| POS sales that match no dish | Same, silently | Ours: show coverage per outlet |
| Refunds | Reduce sales, not stock | Ours: unchanged, noted |
| Outlets with different closing hours | Business-day cutoff is per integration already | Ours |
| Outlet in another currency or country | Base currency is one per restaurant | Ours: that is a location, not an outlet |

### Menu

| Case | Why it bites | Who |
|---|---|---|
| Same dish, different price per outlet | One `price` per dish; POS pricing lets go on disagreement | Ours for the model; ask how common |
| Dish sold at some outlets only | One `active` flag; a product absent at one site archives the dish | Ours |
| Same dish, different recipe or portion per outlet | One recipe per dish | Ask. If common, it is two dishes |
| Two POS brands | Dish imported twice; beverage tags fight | Ours |
| Different sales tax per outlet (a truck in another county) | One rate per restaurant | Ask (US) |
| Menu engineering matrix | Uses all loaded sales, not the selected range | Ours |

### Food cost

| Case | Why it bites | Who |
|---|---|---|
| Two food-cost numbers on one screen | Restaurant-wide is purchases ÷ sales; per outlet is usage ÷ sales. They will not add up | Ours: name them differently; the difference *is* the shared bucket |
| Shared bucket over a short range | A big delivery makes it huge; a quiet week makes it negative | Ours: only shown on ranges of a month or more, or smoothed |
| Low recipe coverage at one outlet | It looks cheap because half its dishes cost nothing | Ours: coverage shown beside the number |
| History restated | Past usage is costed with today's recipe and today's price | Ours: accept, or price at the sale date |
| Central kitchen labour | Prep minutes already ride along through sub-recipes | Ours: confirm in a test |
| "How do you want to divide shared cost?" | One rule, by sales or by usage, or leave it shared | Ask |
| One outlet sells to another (separate entities) | An internal sale is neither a purchase nor revenue for the group | Ask (structure E) |

### Documents and costs

| Case | Why it bites | Who |
|---|---|---|
| Guessing an invoice's outlet | We keep no delivery address, buyer name or uploader | Ours: check the real corpus for whether these are printed; the inbox id is a free hint |
| Two legal entities | Both tax ids are learned, but not which one a document names | Ask whether the split matters for tax, then keep the id on the document |
| Identical bills for two outlets | Flagged as possible duplicates | Ours |
| Delivery notes per site, one invoice | Pooled by vendor: fine while costs are pooled | Ours |
| Shared staff on one payslip | One total per period | Ask how they think about staff per outlet |
| A bank account per outlet | All match one pool; works, but the account says nothing | Ours |
| Outlets trading under different names | The restaurant name is fed to OCR as the buyer | Ours: feed outlet names too |

### People, plan and lifecycle

| Case | Why it bites | Who |
|---|---|---|
| A site manager who should see one outlet | No scoping below the restaurant. The largest single piece of work on this list | Ask first |
| Billing an outlet | Checkout is `quantity: 1`; limits are per restaurant | Ours for the mechanism; owner for whether limits scale |
| A seasonal truck | Outlets need archiving with history kept | Ours |
| Two existing locations that should have been outlets | Merging two pantries, menus and histories | Ours, later: hard; start with new accounts |
| An outlet that grows its own kitchen | Splitting into a location | Later |
| Google listing | One place per restaurant; four sites have four | Ours, later |
| Assistant | Sales, cost and revenue tools need an outlet; "truck vs restaurant" is the headline question | Ours |
| Exports, demo profile, MCP | Outlet column; a profile with outlets; one location per connection still holds | Ours |

## 8. Customer discovery

Four or five owners, including the central-kitchen group, with a paper mock of a "by outlet" card and the shared bucket. Questions 1, 2 and 4 can change the design.

1. **What decision would a per-outlet number change?** Closing the truck, pricing catering, paying a manager's bonus. Sets the precision needed: sales only, food cost %, or a full profit view.
2. **Do you split shared costs today, and how?** A fixed percentage from the accountant, by sales, or not at all.
3. **Are the outlets separate companies?** Who are invoices addressed to, where do vendors deliver, and does the split matter for tax.
4. **Does each site have someone who should see only their own numbers?**
5. **Same menu, recipes and prices everywhere?** Where they differ, is it price, portion or the dish itself.
6. **How do you record a catering job?** A quote, an invoice, nothing. Do you know what was served.
7. **Which tills where?** One account with several locations, different brands, none.
8. **Is "roughly right" enough?** Shown with the mock, not asked. Watch the reaction to "shared: 1,240 €".
9. **Do you ever need to know what is physically at each site?** Hoping for no.
10. **Is staff shared between outlets?**

## 9. Open decisions

- **Billing mechanics.** A quantity on the restaurant's subscription, or an add-on price. Whether the first outlet is included. Whether scans, members and inboxes scale with outlets. What Free allows.
- **Shared bucket.** Shown as its own line, or spread by a rule, and which rule is the default.
- **Outlet from a single till** (structure A): supported at all, and from which POS field.
- **Per-outlet permissions:** only if question 4 says so.
- **Historic prices** for theoretical cost.

## 10. Modularity

The aim: an outlet is a dimension passed in once, not a branch inside every calculation.

1. **Consolidate first.** Move the figures computed twice (§6.3) into `shared/`, so Pulse and the assistant call the same functions. Worth doing even if outlets never ship.
2. **Filter, then calculate.** One selector narrows sales, expenses and tagged invoices to an outlet; the existing functions run on the result unchanged. "All outlets" is no filter, and must reproduce today's pinned numbers exactly.
3. **One new module for what is new** (next to `cost.ts`): theoretical cost of a set of sales, recipe coverage, and the shared bucket with its spreading rule. Pure functions, unit tested, imported by app and server.
4. **One place decides a sale's outlet.** POS source → outlet mapping on the server at projection; absent = the first outlet. Nothing downstream guesses.
5. **Stock stays pooled.** The decrement target does not change; only the ledger key does.

Data sketch, not final: `restaurants/{rid}/outlets/{outletId}` (`name`, `kind`, `archived`); optional `outletId` on revenue, expenses and invoices; per-outlet overrides on a dish (`price`, `active`); `defaultOutletId` on a vendor contact; a POS source per outlet in place of one integration per provider. Vocabulary (outlet kinds) goes in `shared/src/vocab.ts`; entity shapes in both `models.ts` and `schemas.ts`, as usual.

## 11. Dashboard

Pulse stays as it is. An outlet picker sits beside the range tabs (same pattern as `useRange`), and one new card compares outlets: sales, theoretical food cost %, coverage, and the shared line. Restaurants with one outlet see no change at all.

## 12. Phases (tentative, after discovery)

0. Discovery (§8).
1. Consolidate duplicated calculations into `shared/`.
2. Outlets, manual sales per outlet, the Pulse picker and comparison card (sales only), the assistant's sales tools. Needs at least a plan cap from day one.
3. Theoretical food cost per outlet, coverage, the shared bucket.
4. Outlet tag on expenses and invoices, with the per-vendor default.
5. Several POS sources per restaurant; per-outlet price and availability.
6. Billing per outlet.
7. Per-outlet permissions, only if discovery asks for them.
