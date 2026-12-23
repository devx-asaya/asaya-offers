/**
 * Tiered bundle pricing with free gifts.
 *
 * Configuration comes from the discount's `bundle-offers.function-configuration`
 * JSON metafield (synced from `bundle_offer` metaobjects):
 *
 * {
 *   "offerCollectionIds": ["gid://shopify/Collection/1"],   // union of every offer's collections (feeds $offerCollectionIds)
 *   "offers": [{
 *     "handle": "monsoon-bundle",
 *     "title": "Buy 2 @ ₹699",
 *     "active": true,
 *     "startsAt": "2026-07-01",                             // optional, shop-timezone date, inclusive
 *     "endsAt": "2026-07-31",                               // optional, inclusive
 *     "scope": "collection",                                // "all" | "collection" | "products"
 *     "collectionIds": ["gid://shopify/Collection/1"],
 *     "eligibleVariantIds": ["gid://shopify/ProductVariant/9"], // scope "products": only these variants count
 *     "restrictedProductIds": ["gid://shopify/Product/2"],  // max 1 unit per product (across variants)
 *     "restrictedRebundle": false,                          // true: the max-1 cap is per bundle instance (leftovers can stack); false/absent: per cart
 *     "stackTiers": false,                                  // true: tiers repeat/combine on overflow; false: highest tier once
 *     "giftMessage": "FREE GIFT",
 *     "tiers": [
 *       { "quantity": 2, "price": 699, "freebieVariantIds": [] },
 *       { "quantity": 3, "price": 999, "freebieVariantIds": ["gid://shopify/ProductVariant/3"] }
 *     ]
 *   }]
 * }
 *
 * App offers sit in the same JSON under "app": { "offers": [...] }, because a
 * second metafield would put the input query over Shopify's cost limit (30).
 * Carts with the `_channel=mobile_app` attribute (set by the mobile app) follow
 * the custom.app_offer_engine shop metafield:
 * - BUNDLE_APP or empty: app offers. Without app offers, or while all of them
 *   are testMode, the web offers apply.
 * - BUNDLE: web offers.
 * - GWP, GWP_APP: no bundle price.
 *
 * Behavior:
 * - Highest reached tier applies once per offer; units beyond it stay full price.
 * - The cheapest eligible units form the bundle (merchant-protective overflow).
 * - Restricted products contribute at most 1 unit per product — per BUNDLE
 *   INSTANCE when the offer's restrictedRebundle toggle is on (a product can
 *   never bundle with itself, but when tiers stack, leftover units of
 *   different restricted products can form the next instance together), or
 *   per CART when it's off/absent (the default: leftovers always stay full
 *   price). Units no instance can seat stay full price either way.
 * - Freebie variants never count as bundle units and are only discounted
 *   (100%, quantity 1) when their tier is reached and the line is in the cart.
 * - When offers overlap, the offer with the larger discount claims its units
 *   first; a unit is never counted by two offers.
 *
 * All money math is done in paise to avoid float drift.
 */

/**
 * @typedef {import("../generated/api").CartInput} RunInput
 * @typedef {import("../generated/api").CartLinesDiscountsGenerateRunResult} CartLinesDiscountsGenerateRunResult
 */

/**
 * @param {RunInput} input
 * @returns {CartLinesDiscountsGenerateRunResult}
 */
export function cartLinesDiscountsGenerateRun(input) {
  const noDiscounts = { operations: [] };

  // Master switch: the custom.sale_cart_enabled shop metafield turns the whole
  // bundle system on/off instantly (no sync, no deploy). The theme reads the
  // same metafield to decide which cart experience renders.
  const saleMode = (input.shop && input.shop.saleMode && input.shop.saleMode.value) === 'true';
  if (!saleMode) return noDiscounts;

  // Country allow-list: the custom.bundle_allowed_countries shop metafield
  // (list of ISO codes, e.g. ["IN"]) limits bundle pricing to buyers whose
  // cart country AND every entered delivery-address country are listed —
  // everyone else pays the regular Admin price. The address check matters:
  // at checkout a US address switches currency, but localization can still
  // report the storefront country (IN). Missing/empty list = no restriction
  // (pre-allow-list behavior). An unknown country (missing or "ZZ") is
  // treated as not listed.
  if (!isCountryAllowed(input)) return noDiscounts;

  const isAppCart = (input.cart.channel && input.cart.channel.value) === 'mobile_app';
  const engine =
    (input.shop && input.shop.appOfferEngine && input.shop.appOfferEngine.value) || 'BUNDLE_APP';
  if (isAppCart && (engine === 'GWP' || engine === 'GWP_APP')) return noDiscounts;

  // Offers flagged testMode only apply to carts carrying the _bundle_test=1
  // attribute — lets a live store trial an offer invisibly to customers.
  const testCart =
    (input.cart.testModeAttribute && input.cart.testModeAttribute.value) === '1';
  // While the app config holds only testMode offers, real app customers keep
  // the web offers; only test carts see the app config.
  const webConfig = input.discount.metafield && input.discount.metafield.jsonValue;
  const appConfig = webConfig && webConfig.app;
  const useAppConfig =
    isAppCart &&
    engine !== 'BUNDLE' &&
    appConfig &&
    (testCart || (appConfig.offers || []).some((offer) => !offer.testMode));
  const config = useAppConfig ? appConfig : webConfig;
  const offers = config && Array.isArray(config.offers) ? config.offers : [];
  if (offers.length === 0) return noDiscounts;
  if (!input.discount.discountClasses.includes('PRODUCT')) return noDiscounts;

  const today = (input.shop && input.shop.localTime && input.shop.localTime.date) || null;
  const activeOffers = offers.filter(
    (offer) => isOfferActive(offer, today) && (!offer.testMode || testCart)
  );
  if (activeOffers.length === 0) return noDiscounts;

  const freebieVariantIds = new Set();
  for (const offer of activeOffers) {
    for (const tier of offer.tiers || []) {
      for (const variantId of tier.freebieVariantIds || []) {
        freebieVariantIds.add(variantId);
      }
    }
  }

  const pool = buildUnitPool(input.cart.lines, freebieVariantIds);
  if (pool.length === 0) return noDiscounts;

  const candidates = [];
  const claimedFreebieLineIds = new Set();
  let remainingOffers = activeOffers.slice();

  while (remainingOffers.length > 0) {
    let best = null;
    for (const offer of remainingOffers) {
      const result = evaluateOffer(offer, pool);
      if (result && (!best || result.discountCents > best.result.discountCents)) {
        best = { offer, result };
      }
    }
    if (!best) break;

    for (const pick of best.result.chosen) {
      pick.entry.available -= pick.quantity;
    }

    for (const instance of best.result.instances) {
      if (instance.discountCents <= 0) continue;
      candidates.push({
        message: best.offer.title || 'BUNDLE OFFER',
        targets: instance.chosen.map((pick) => ({
          cartLine: { id: pick.entry.lineId, quantity: pick.quantity },
        })),
        value: {
          fixedAmount: {
            amount: centsToAmount(instance.discountCents),
            appliesToEachItem: false,
          },
        },
      });
    }

    for (const variantId of best.result.freebieVariantIds) {
      const freebieLine = pool.find(
        (entry) =>
          entry.isFreebieVariant &&
          entry.variantId === variantId &&
          !claimedFreebieLineIds.has(entry.lineId)
      );
      if (freebieLine) {
        claimedFreebieLineIds.add(freebieLine.lineId);
        candidates.push({
          message: best.offer.giftMessage || 'FREE GIFT',
          targets: [{ cartLine: { id: freebieLine.lineId, quantity: 1 } }],
          value: { percentage: { value: 100 } },
        });
      }
    }

    remainingOffers = remainingOffers.filter((offer) => offer !== best.offer);
  }

  if (candidates.length === 0) return noDiscounts;

  return {
    operations: [
      {
        productDiscountsAdd: {
          candidates,
          selectionStrategy: 'ALL',
        },
      },
    ],
  };
}

function isCountryAllowed(input) {
  const list = input.shop && input.shop.allowedCountries && input.shop.allowedCountries.jsonValue;
  if (!Array.isArray(list) || list.length === 0) return true;
  const allowed = new Set(list.map((code) => String(code).trim().toUpperCase()));
  const country =
    input.localization && input.localization.country && input.localization.country.isoCode;
  if (!country || country === 'ZZ' || !allowed.has(country)) return false;
  // Delivery addresses exist only once the buyer enters one (checkout).
  for (const group of input.cart.deliveryGroups || []) {
    const addressCountry = group.deliveryAddress && group.deliveryAddress.countryCode;
    if (addressCountry && !allowed.has(addressCountry)) return false;
  }
  return true;
}

function isOfferActive(offer, today) {
  if (offer.active === false) return false;
  if (!Array.isArray(offer.tiers) || offer.tiers.length === 0) return false;
  if (today) {
    if (offer.startsAt && today < offer.startsAt) return false;
    if (offer.endsAt && today > offer.endsAt) return false;
  }
  return true;
}

// Lines priced at or below this (in paise) are gift lines from the theme's
// existing GWP/claim system (products priced ₹0 or ₹1). They must not count
// toward tiers: they'd inflate the unit count while adding nothing to the
// bundle value, clamping the discount to zero. Mirrors the theme's
// gift_price_markers convention (default "0:100").
const GIFT_MARKER_MAX_CENTS = 100;

function buildUnitPool(lines, freebieVariantIds) {
  const pool = [];
  for (const line of lines) {
    if (line.merchandise.__typename !== 'ProductVariant') continue;
    if (line.merchandise.product.isGiftCard) continue;
    if (amountToCents(line.cost.amountPerQuantity.amount) <= GIFT_MARKER_MAX_CENTS) continue;
    // Variants flagged custom.bundle_excluded (multipacks/combos — deals in
    // their own right) sit out entirely: they never count toward tiers and
    // never receive bundle pricing. Read live from the variant metafield.
    if (
      line.merchandise.bundleExcluded &&
      line.merchandise.bundleExcluded.value === 'true'
    ) continue;

    const isFreebieVariant = freebieVariantIds.has(line.merchandise.id);
    const memberCollectionIds = new Set();
    for (const membership of line.merchandise.product.inCollections || []) {
      if (membership.isMember) memberCollectionIds.add(membership.collectionId);
    }

    pool.push({
      lineId: line.id,
      variantId: line.merchandise.id,
      productId: line.merchandise.product.id,
      memberCollectionIds,
      unitPriceCents: amountToCents(line.cost.amountPerQuantity.amount),
      available: isFreebieVariant ? 0 : line.quantity,
      isFreebieVariant,
    });
  }
  return pool;
}

function matchesScope(offer, entry) {
  if (offer.scope === 'collection') {
    const ids = offer.collectionIds || [];
    return ids.some((id) => entry.memberCollectionIds.has(id));
  }
  if (offer.scope === 'products') {
    // Variant-level eligibility: only hand-picked variants count (Red can be
    // eligible while Blue of the same product is not).
    return (offer.eligibleVariantIds || []).some((id) => id === entry.variantId);
  }
  return true;
}

function evaluateOffer(offer, pool) {
  const tiers = (offer.tiers || [])
    .filter((tier) => Number(tier.quantity) > 0)
    .sort((a, b) => b.quantity - a.quantity);
  if (tiers.length === 0) return null;

  const restricted = new Set(offer.restrictedProductIds || []);
  const eligible = pool.filter((entry) => entry.available > 0 && matchesScope(offer, entry));
  if (eligible.length === 0) return null;

  // Per-entry take budget shared across instances. Restricted usage scope is
  // the offer's restrictedRebundle toggle:
  //  - ON: usage resets PER BUNDLE INSTANCE — a restricted product appears at
  //    most once inside any one bundle (anti-BOGO: it can never pair with
  //    itself), but its leftover units may join later stacked instances
  //    alongside other products' leftovers.
  //  - OFF (default): usage is CART-WIDE — a restricted product contributes
  //    max 1 unit to the whole cart; leftovers always stay full price.
  const remainingByEntry = new Map(eligible.map((entry) => [entry, entry.available]));
  const cartRestrictedUsed = {};
  const sorted = eligible.slice().sort((a, b) => a.unitPriceCents - b.unitPriceCents);

  // Units available to the NEXT instance: every unrestricted unit, plus 1 per
  // restricted product that still has stock left (and, when rebundling is
  // off, hasn't already been used by an earlier instance).
  const countRemaining = () => {
    let countable = 0;
    const restrictedSeen = new Set();
    for (const entry of eligible) {
      if (remainingByEntry.get(entry) <= 0) continue;
      if (restricted.has(entry.productId)) {
        if (offer.restrictedRebundle || (cartRestrictedUsed[entry.productId] || 0) < 1) {
          restrictedSeen.add(entry.productId);
        }
      } else {
        countable += remainingByEntry.get(entry);
      }
    }
    return countable + restrictedSeen.size;
  };

  const pickUnits = (need) => {
    const chosen = [];
    let bundleCents = 0;
    // Rebundle ON: a fresh cap per instance. OFF: the shared cart-wide map
    // persists across instances, so a product used once is used for good.
    const restrictedUsed = offer.restrictedRebundle ? {} : cartRestrictedUsed;
    for (const entry of sorted) {
      if (need === 0) break;
      let take = Math.min(remainingByEntry.get(entry), need);
      if (restricted.has(entry.productId)) {
        const used = restrictedUsed[entry.productId] || 0;
        take = Math.min(take, Math.max(0, 1 - used));
      }
      if (take <= 0) continue;
      if (restricted.has(entry.productId)) {
        restrictedUsed[entry.productId] = (restrictedUsed[entry.productId] || 0) + take;
      }
      remainingByEntry.set(entry, remainingByEntry.get(entry) - take);
      chosen.push({ entry, quantity: take });
      bundleCents += entry.unitPriceCents * take;
      need -= take;
    }
    return need === 0 ? { chosen, bundleCents } : null;
  };

  // Greedy fill: the largest tier that fits the remaining units, repeatedly
  // when stackTiers is on (smaller tiers pick up the remainder); exactly one
  // instance when off — the default "highest tier once" behavior.
  const instances = [];
  for (;;) {
    const tier = tiers.find((candidate) => candidate.quantity <= countRemaining());
    if (!tier) break;
    const picked = pickUnits(tier.quantity);
    if (!picked) break;
    const tierPriceCents = Math.round(Number(tier.price) * 100);
    instances.push({
      tier,
      chosen: picked.chosen,
      discountCents: Math.max(0, picked.bundleCents - tierPriceCents),
    });
    if (!offer.stackTiers) break;
  }

  if (instances.length === 0) return null;

  // Freebies capped at 1 per variant across all instances (a repeated gift
  // tier does not grant a second unit of the same gift).
  const freebieVariantIds = [];
  for (const instance of instances) {
    for (const vid of instance.tier.freebieVariantIds || []) {
      if (!freebieVariantIds.includes(vid)) freebieVariantIds.push(vid);
    }
  }

  return {
    instances,
    chosen: instances.flatMap((instance) => instance.chosen),
    discountCents: instances.reduce((sum, instance) => sum + instance.discountCents, 0),
    freebieVariantIds,
  };
}

function amountToCents(amount) {
  return Math.round(parseFloat(amount) * 100);
}

function centsToAmount(cents) {
  return (cents / 100).toFixed(2);
}
