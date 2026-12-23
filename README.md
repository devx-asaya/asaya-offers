# asaya-offers

Shopify Function app powering tiered bundle offers for the asaya store, e.g.:

- Buy 2 @ ₹699
- Buy 3 @ ₹999 + Free NLG mini
- Buy 4 @ ₹1,399 + Free NLG mini + Free SLSS mini

Tiers, prices, freebies, eligibility, and restricted products are all dynamic —
admin manages them as **Bundle offer** metaobject entries. Multiple offers can
run concurrently.

## How it works

```
Admin edits bundle_offer metaobjects (Admin → Content → Metaobjects)
        │
        │  node scripts/offers.mjs sync
        ▼
JSON metafield on the "Bundle offers" automatic discount
(namespace bundle-offers, key function-configuration)
        │
        ▼
bundle-discount function (this repo) prices the cart at checkout
        +
asaya theme reads the SAME metaobjects to render offer UI and auto-add freebies
```

The function config metafield also feeds the input query's
`$offerCollectionIds` variable ([extensions.input.variables] in the extension
toml), so collection eligibility is evaluated live by Shopify — adding a product
to the collection needs no re-sync. **Any other offer edit requires re-running
`sync`.**

## Pricing rules

- The **highest reached tier** applies once per offer; units beyond it stay
  full price. The **cheapest eligible units** form the bundle.
- The bundle price is a **fixed total**: discount = (sum of counted unit
  prices) − tier price, never negative.
- **Restricted products** (per-offer picker): at most 1 unit per product
  (across variants) counts toward a tier. Extra units stay full price — no
  stealth BOGO. The product still participates with 1 unit.
- **Freebies** are product variants listed on a tier. They never count as
  bundle units. When the tier is reached and the freebie line is in the cart
  (auto-added by the theme), it's discounted 100%, quantity capped at 1.
  Freebie products must be **published to the Online Store channel** (hidden
  from search/collections is fine, unpublished is not — cart add would fail).
- **Overlapping offers**: the offer with the larger discount claims its units
  first; a unit is never counted by two offers.
- Offers have an active toggle plus optional start/end dates (shop timezone,
  inclusive), checked inside the function via `shop.localTime`.
- The discount does **not combine** with codes or other automatic discounts.
- Single currency (INR). Multi-currency would need per-market tier prices.

## Deployment runbook (first time)

1. Link and deploy (interactive — needs your Dev Dashboard login):

   ```sh
   shopify app config link     # pick org, create app "asaya-offers"
   shopify app deploy
   ```

2. Install the app on the store from the Dev Dashboard (Distribution → custom
   distribution → install link), and grant the scopes.

3. Copy `.env.example` to `.env`, fill in the store domain and the app's
   client ID/secret (Dev Dashboard → asaya-offers → Settings). The scripts mint
   an Admin token via the client-credentials grant (store must be in the same
   organization as the app).

4. Create the metaobject definitions, then the discount, then sync:

   ```sh
   node scripts/offers.mjs setup
   # ...create Bundle offer entries in Admin → Content → Metaobjects...
   node scripts/offers.mjs create-discount
   node scripts/offers.mjs sync
   ```

## Day-to-day

After adding or editing Bundle offer metaobjects in admin:

```sh
node scripts/offers.mjs sync            # or --dry-run to preview the JSON
```

(Optional later: a Shopify Flow automation on "metaobject entry updated" can
call the Admin API to remove even this step.)

## Development

```sh
npm test                                              # unit tests (vitest)
cd extensions/bundle-discount
npm run build                                         # compile to wasm
npm exec -- shopify app function run \
  --input fixtures/tier3-with-gift.json \
  --export cart-lines-discounts-generate-run --json   # run wasm on a fixture cart
```

## Metaobject model

`bundle_offer` (display name: title)
| field | type | notes |
|---|---|---|
| title | text, required | shown as the discount message in cart/checkout |
| active | boolean | |
| starts_at / ends_at | date | optional, inclusive, shop timezone |
| scope | text: `all` \| `collection` | |
| trigger_collection | collection reference | used when scope = collection |
| restricted_products | product list | max 1 unit each counts toward a tier |
| gift_message | text | discount message on the freebie line |
| tiers | list of `bundle_offer_tier` | required |

`bundle_offer_tier` (display name: label)
| field | type | notes |
|---|---|---|
| label | text, required | e.g. "Buy 3 @ 999 + NLG mini" |
| quantity | integer, required | units needed to reach the tier |
| price | decimal, required | fixed bundle total in ₹ |
| freebies | variant list | free gift variants granted at this tier |

## Still to do

- Theme integration in the `asaya` theme repo: extend the existing
  metaobject-driven cart-offers engine (`snippets/cart-offers-config-json.liquid`,
  `assets/section-cart-offers.js`) with tier progress UI and freebie
  auto-add/removal handling reading `bundle_offer` metaobjects.
- Optional: Shopify Flow auto-sync; discount admin UI extension.
