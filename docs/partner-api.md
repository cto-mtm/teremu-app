# Partner API

How the MTM partner hub (`../mtmcya-partners-app`, the Associate Desk) works with
Teremu, server to server: it opens a restaurant for a customer a partner brought,
sends that customer a checkout link, and reads which attributed restaurants exist
and what they paid. Partners never hold a Teremu credential and never see a
restaurant's data: the API answers ids, the business name and billing, nothing else.

The contract is the hub's: `../mtmcya-partners-app/docs/partner-api-contract.md`.
Its section 5 (wire format) and section 6 (module layout) are binding and are the
same for every MTM product, so the hub talks to all of them with one adapter. This
document is Teremu's side: what the module is and the choices that are ours.

## The module

Everything lives in `firebase/functions/src/partners/`:

| File | Holds |
|---|---|
| `index.ts` | The `partnerApi` function |
| `auth.ts` | Who may call it |
| `routes.ts` | The seven routes: parse, call, answer in the `{ error, code }` envelope |
| `accounts.ts` | Opening a restaurant with its attribution, the owner invite, the accounts feed |
| `payments.ts` | The payment record, refunds, the payments feed |
| `checkout.ts` | A checkout link for a restaurant the caller does not own |
| `hooks.ts` | **The only file the rest of Teremu imports**: what Teremu tells the module when something happens |

The rest of Teremu calls hooks from four files and nothing else: a new restaurant
and an accepted owner invite (`tenancy.ts`), an approved document and a rename
(`api.ts`, `listing/commit.ts`), and the Stripe webhook (`billing.ts`). The wire
shapes and the stored blocks are in `models.ts` ("Partner API"). The public `api`
function has no partner route.

## The function and who may call it

`partnerApi` is its own function, apart from `api`, because it is private:
invoker = the hub's runtime account only, region `us-east1` like every Teremu function (`region.ts`; the
contract's example says `us-central1`, the hub's URL for Teremu says otherwise).

```
https://us-east1-teremu-app.cloudfunctions.net/partnerApi/partner/accounts
```

Two checks, both required:

1. **Cloud Run IAM** refuses any caller without `roles/run.invoker` on the function's
   service. The function names the hub's runtime account as its invoker in code, so
   every deploy writes that binding (with `invoker: 'private'` a deploy reset it and the
   hub got 403). To restore it by hand if it is ever lost:

   ```bash
   gcloud run services add-iam-policy-binding partnerapi \
     --project teremu-app --region us-east1 \
     --member serviceAccount:856021254395-compute@developer.gserviceaccount.com \
     --role roles/run.invoker
   ```

2. **The code** (`auth.ts`) verifies the Google ID token (signature, expiry,
   audience, Google as issuer, a verified email) and looks the email up in the
   allow-list. IAM says "you may call this"; the token says who you are.

| Env (plain, not secret; prod values in `firebase/functions/.env.teremu-app`) | |
|---|---|
| `PARTNER_API_AUDIENCE` | The function's URL as the hub dials it. Comma-separated if the hub ever uses the `run.app` URL too: a token's audience is the URL it was minted for |
| `PARTNER_API_CALLERS` | Service-account emails allowed in, comma-separated. Today the hub's runtime account |

With either unset the API answers `503 not_configured`: it fails closed. In the
emulator there is no IAM and no Google token, so the check is skipped there (and
only there: `FUNCTIONS_EMULATOR`). The deny paths (401, 403, 503) are unit-tested on
the check itself, `test/partners-auth.test.ts`.

## Routes

Paths, bodies, status codes and error codes are the contract's section 5. What is
particular to Teremu:

| Route | Teremu |
|---|---|
| `POST /partner/accounts` | A restaurant on the **Free** plan with no owner, the attribution frozen on it, and an owner invite. `plan` must be `pro` or `max` (else `422 unsupported`): it is the plan the partner is selling, stored and reported until the restaurant pays. `ownerName` and `whatsapp` are accepted and not kept. So is `country` (the seller's country, ISO alpha-2 or null, a default for products that need one at creation): a restaurant needs none to exist, and gets its own, with its base currency, from the owner's device at first sign-in, so the seller's is never applied. `409 email_exists` as below |
| `POST /partner/accounts/:id/invite` | Sends the owner invite again. `204` also when the owner has already accepted (nothing is sent) |
| `POST /partner/accounts/:id/checkout` | Teremu's own Stripe Checkout for that restaurant. `409 conflict` when it already has a paid plan; `503 not_configured` when Stripe is not set up |
| `GET /partner/accounts?since=` | Restaurants with a `partner` block, by `partner.updatedAt` |
| `GET /partner/payments?since=` | Payments on those restaurants, by `updatedAt` |
| `POST /partner/payments`, `…/:id/confirm`, `…/:id/reject` | `422 unsupported`: Teremu has no manual rail. Card only |

`:id` is the restaurant id. An id that is not in the accounts feed is `404
not_found`, so the API cannot be pointed at a restaurant it was never told about.
`since` is inclusive, pages are 500 rows in ascending `updatedAt`, and a missing
`since` starts from the beginning.

## Teremu's own choices

- **No trial.** A partner-opened restaurant starts on Free like any signup.
- **Plan ids** on the wire are Teremu's, and they equal the hub's catalog ids: `pro`
  and `max`. The entry paid plan is `pro`. `ProductAccount.plan` is the plan last paid
  for, else the plan the partner opened the account for, else `pro` for a link signup
  that has not paid. Free is never reported.
- **"Email already exists"** (`409 email_exists`): the email belongs to someone who
  is a member of any restaurant, or already has a pending owner invite that has not
  lapsed. An owner invite nobody accepted in 14 days lapses: it stops counting, and it
  is removed when an account is opened for that email again (the hub's decision 72). Its
  restaurant lapses with it then (decision 89): the feed reports it with `canceledAt` and
  `updatedAt` set to that moment and `ownerAcceptedAt` still null; the hub counts only
  accepted accounts. Until someone opens that email again, the lapsed invite's restaurant stays
  in the feed unaccepted, and a late acceptance is still honoured (the contract's section 3
  allows it). A person who only has a sign-in, or a pending staff invite, is not a customer yet.
  A restaurant that has paid counts as accepted (decision 89) and never lapses: its invite
  keeps holding the email, and it is never reported canceled by a lapse.
- **Activation moment**: the first approved document in the restaurant
  (`docs/business-model.md` §6), stamped once as `activatedAt`.
- **Partner links** stay in `signupSource`: a restaurant that signs up with
  `?src=p-<code>` is reported as `source: "link"` with `partnerCode` = the code
  (lowercased, as every source slug is) and `attributedAt` = the day it signed up.
  There is no `?c=` capture: `campaign` is always null.
- **New customers only** (the hub's decision 88). The app sends its kept `?src=` on
  `/me`, and the API writes it only when that call bootstraps a brand-new user's first
  restaurant (`tenancy.ts`). An existing user is never attributed, and an extra location
  (`POST /restaurants`) never carries `signupSource` or a `partner` block.
- **The link is sticky on the device for 90 days** (`app/src/lib/signupSource.ts`). The
  app keeps `{ value, at }`. A partner code (`p-<code>`) replaces a kept non-partner source;
  within the 90 days the first partner code wins and a non-partner source never replaces
  it; between non-partner sources the first wins. A kept value older than 90 days reads as
  none and is cleared. A value stored by an older build (a bare string, age unknown) is
  dropped on read.
- **Money is net of sales tax.** Prices are tax-exclusive and Stripe adds the tax on
  top, so a $39 plan may charge $41.34. The record keeps what was charged and the
  tax; the feed reports `amountCents` without the tax, and each refund as its share
  of that. A payment refunded in full reports refunds that add up to exactly its
  `amountCents`.
- **A full refund ends the paid period** in the feed (`periodEnd` and `canceledAt`
  become now) when the refunded payment is the one that bought the current period.
  It does **not** cancel the Stripe subscription: whoever refunds also cancels in
  Stripe, and the webhook then drops the plan. A lost dispute counts like a refund.
- **The emulator** is recognised by `FUNCTIONS_EMULATOR === "true"` and nothing
  else (the functions emulator sets `K_SERVICE` too). There the caller check is
  skipped, checkout answers a stand-in link, and no mail leaves (`MAILER_URL` is
  unset): creating an account and resending its invite still answer 201 and 204.
- **Ownerless restaurants.** Until the invite is accepted the restaurant has
  `ownerUid: null` and no members. Nobody can sign in to it, and nothing is sent to it.

## The owner invite

`POST /partner/accounts` writes an `invites` document like a staff invite's, with
`role: "owner"`. `tenancy.ts` attaches it at sign-in, as it does every invite, and
for this role makes the person the owner (`ownerUid`, owner member, owner
membership) and stamps `ownerAcceptedAt` in the same batch. Differences from a staff
invite:

- It attaches only to a **verified** email. A restaurant is not handed to an address
  nobody proved; until then the invite stays pending.
- Its email (`ownerInviteEmail` in `mail.ts`, kind `owner-invite`) is fixed copy plus
  the business name, in the default language (nobody has chosen one yet), and links
  to `/login?invite=owner`, where the login page says which address to sign in with.
- Its mail draws on the restaurant's and the recipient's daily caps
  (`consumeMailQuota`; there is no sending user). A send over a cap is skipped and
  logged, and the route still answers: the invite exists either way.

## Checkout

The link is a normal Checkout Session made by `createCheckoutSession` in
`billing.ts`, the same function `POST /billing/checkout` uses: same prices, one
subscription per location, quantity 1, tax and address collection, and the same
return pages (`/settings?billing=success`, `/pricing?billing=cancelled` on
`APP_URL`). The email is prefilled with the owner's, or with the invited address
while the invite is pending. The subscription metadata carries `rid`, `interval`
and, for a partner-opened restaurant, `partnerId`; Stripe copies it onto every
invoice, so renewals carry it too. Whoever opens the link pays; the webhook does
the rest, as for any subscription.

In the emulator and the tests Stripe is not configured, and the route answers a
stand-in URL on the app's pricing page (`?billing=emulator`) so the hub's flow has a
link to show. Nothing is charged; to move money locally, post a signed
`invoice.paid` to the `stripeWebhook` function (`test/partners-payments.test.ts`).

## What is stored

On `restaurants/{rid}`:

| Field | |
|---|---|
| `attribution` | `source`, `partnerId`, `managerId`, `partnerCode`, `campaign`, `attributedAt`. Written once by `POST /partner/accounts`, never changed. Absent on a link signup, whose attribution is derived from `signupSource` |
| `partner` | What the feed needs and the restaurant does not already hold: `plan` (opened for), `paidPlan`, `ownerEmailHash` (sha256 hex of the trimmed, lowercased email), `ownerAcceptedAt`, `activatedAt`, `firstPaidAt`, `interval`, `periodEnd`, `canceledAt`, `updatedAt`. **A restaurant is in the feed if and only if it has this block** |
| `planPeriodEnd` | Every restaurant: where the paid period ends (epoch ms), beside `planInterval`. Written by the subscription webhook; null on Free |
| `ownerUid` | Now nullable: null until the owner invite is accepted |

`payments/{stripe invoice id}`, a top-level collection: one document per collected
payment of **any** restaurant, with `rid`, `plan`, `interval`, `amountCents` and
`taxCents` (as charged), `currency: "USD"`, `rail: "card"`, `paidAt`, `periodEnd`,
`refunds[]`, the Stripe charge and payment-intent ids (how a refund finds it),
`updatedAt`, and `attributed`, copied from the restaurant when it paid. The feed
reports the attributed ones. Clients cannot read it (`firestore.rules` denies
everything; `test/rules.test.ts`).

`partner.updatedAt` moves with every change to a reported field: the invite
accepted, activation, a payment, a refund, a plan or interval switch, a
cancellation, a rename, an unaccepted account lapsing. Timestamps are epoch ms in Firestore and ISO strings on
the wire.

Indexes: the payments feed needs `payments (attributed, updatedAt)` in
`firestore.indexes.json`. The accounts feed filters and orders on one field
(`partner.updatedAt`), which Firestore indexes by itself.

## The Stripe webhook

`handleWebhook` (`billing.ts`) keeps deciding the plan from subscription events
only. It now also records money, and those events never touch the plan:

| Event | Does |
|---|---|
| `invoice.paid` | A `payments` document, once per invoice (redeliveries add nothing). Skipped when nothing was collected or it is not USD. The restaurant comes from the invoice's copy of the subscription metadata, else from its Stripe customer |
| `charge.refunded` | A refund entry per refund on that payment |
| `charge.dispute.closed`, lost | A refund entry with reason `dispute` |
| `customer.subscription.*` | As before, plus `planPeriodEnd`, and for a restaurant in the feed: plan or interval switch, cancellation |

**The Stripe endpoint must be subscribed to `invoice.paid`, `charge.refunded` and
`charge.dispute.closed`** besides the events it already receives. Until it is, no
payment is recorded.

A refund finds its payment by the invoice id on the charge, else by the charge or
payment-intent id stored with the payment. Stripe API versions from
`2025-03-31.basil` no longer put those ids on the invoice or the charge; the
account's pinned version is older (`billing.ts` does not set one). If it is ever
moved past basil, refund matching needs Stripe's invoice-payments lookup first.

## Limits worth knowing

- Restaurants that signed up from a partner link **before** this shipped have no
  `partner` block and are not in the feed. None are known; a one-off backfill would
  add the block.
- A deleted restaurant leaves the accounts feed silently (its payments stay in the
  payments feed). Only an owner can delete, and never their last location.
- Two simultaneous `POST /partner/accounts` for one email can both pass the
  `email_exists` check. The hub sends one at a time per partner, and holds the
  email itself.
- The owner invite is written in Spanish (the default language): the contract's
  request has no language.

## Tests

`firebase/functions/test/partners.test.ts` (accounts, the owner invite, checkout,
the accounts feed, activation, link signups and first-restaurant-only attribution,
the lapse of an unaccepted account, the manual rail's 422),
`partners-payments.test.ts` (the webhook's payment and refund recording, the
payments feed, the net-of-tax conversion) and `partners-auth.test.ts` (the caller
check). The pure readers of Stripe objects are in `billing-units.test.ts`, the app's
90-day sticky rule in `app/src/lib/signupSource.test.ts`. The hub
runs its own conformance suite against this emulator
(`../mtmcya-partners-app/docs/testing.md`).
