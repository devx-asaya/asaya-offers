import { describe, it, expect } from 'vitest';
import { cartLinesDiscountsGenerateRun } from './cart_lines_discounts_generate_run';

const COLLECTION = 'gid://shopify/Collection/100';
const OTHER_COLLECTION = 'gid://shopify/Collection/200';
const NLG_MINI = 'gid://shopify/ProductVariant/9001';
const SLSS_MINI = 'gid://shopify/ProductVariant/9002';

let lineCounter = 0;

function line({ productId, variantId, price, quantity = 1, collections = [COLLECTION], isGiftCard = false, bundleExcluded = false }) {
  lineCounter += 1;
  return {
    id: `gid://shopify/CartLine/${lineCounter}`,
    quantity,
    cost: { amountPerQuantity: { amount: price.toFixed(2) } },
    merchandise: {
      __typename: 'ProductVariant',
      id: variantId || `gid://shopify/ProductVariant/${lineCounter}`,
      bundleExcluded: bundleExcluded ? { value: 'true' } : null,
      product: {
        id: productId,
        isGiftCard,
        inCollections: [COLLECTION, OTHER_COLLECTION].map((collectionId) => ({
          collectionId,
          isMember: collections.includes(collectionId),
        })),
      },
    },
  };
}

const PROTOTYPE_OFFER = {
  handle: 'prototype',
  title: 'Bundle offer',
  active: true,
  scope: 'collection',
  collectionIds: [COLLECTION],
  restrictedProductIds: ['gid://shopify/Product/1'],
  giftMessage: 'FREE GIFT',
  tiers: [
    { quantity: 2, price: 699, freebieVariantIds: [] },
    { quantity: 3, price: 999, freebieVariantIds: [NLG_MINI] },
    { quantity: 4, price: 1399, freebieVariantIds: [NLG_MINI, SLSS_MINI] },
  ],
};

function input({ lines, offers = [PROTOTYPE_OFFER], discountClasses = ['PRODUCT'], date = '2026-07-06', saleMode = 'true', allowedCountries, country, deliveryCountries }) {
  const result = {
    cart: { lines },
    shop: { localTime: { date }, saleMode: saleMode === null ? null : { value: saleMode } },
    discount: {
      discountClasses,
      metafield: { jsonValue: { offerCollectionIds: [COLLECTION], offers } },
    },
  };
  if (allowedCountries !== undefined) {
    result.shop.allowedCountries = allowedCountries === null ? null : { jsonValue: allowedCountries };
  }
  if (country !== undefined) {
    result.localization = country === null ? null : { country: { isoCode: country } };
  }
  if (deliveryCountries !== undefined) {
    result.cart.deliveryGroups = deliveryCountries.map((code) => ({
      deliveryAddress: code === null ? null : { countryCode: code },
    }));
  }
  return result;
}

function run(args) {
  lineCounter = 0;
  return cartLinesDiscountsGenerateRun(input(args));
}

function candidatesOf(result) {
  expect(result.operations).toHaveLength(1);
  return result.operations[0].productDiscountsAdd.candidates;
}

describe('tier pricing', () => {
  it('applies tier 2: two items priced down to 699 total', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 450 }),
      ],
    });
    const candidates = candidatesOf(result);
    expect(candidates).toHaveLength(1);
    // 599 + 450 = 1049 → discount 350
    expect(candidates[0].value.fixedAmount.amount).toBe('350.00');
    expect(candidates[0].targets).toHaveLength(2);
  });

  it('applies the highest reached tier (4 items → 1399)', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
        line({ productId: 'gid://shopify/Product/4', price: 599 }),
        line({ productId: 'gid://shopify/Product/5', price: 599 }),
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    // 4 × 599 = 2396 → discount 997
    expect(money.value.fixedAmount.amount).toBe('997.00');
  });

  it('gives no discount when only 1 eligible item is in the cart', () => {
    const result = run({
      lines: [line({ productId: 'gid://shopify/Product/2', price: 599 })],
    });
    expect(result.operations).toHaveLength(0);
  });

  it('never emits a negative discount when items are cheaper than the tier price', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 300 }),
        line({ productId: 'gid://shopify/Product/3', price: 300 }),
      ],
    });
    // 600 < 699 → tier reached but discount clamps to 0 → no candidates at all
    expect(result.operations).toHaveLength(0);
  });

  it('overflow: 5 items → tier 4 bundles the 4 cheapest, 5th stays full price', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 500 }),
        line({ productId: 'gid://shopify/Product/3', price: 550 }),
        line({ productId: 'gid://shopify/Product/4', price: 600 }),
        line({ productId: 'gid://shopify/Product/5', price: 650 }),
        line({ productId: 'gid://shopify/Product/6', price: 700 }),
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    // cheapest 4: 500+550+600+650 = 2300 → discount 901
    expect(money.value.fixedAmount.amount).toBe('901.00');
    const targetIds = money.targets.map((t) => t.cartLine.id);
    expect(targetIds).not.toContain('gid://shopify/CartLine/5'); // the ₹700 line
  });

  it('counts multiple units of a non-restricted product (2 units → tier 2)', () => {
    const result = run({
      lines: [line({ productId: 'gid://shopify/Product/2', price: 599, quantity: 2 })],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    // 1198 - 699 = 499
    expect(money.value.fixedAmount.amount).toBe('499.00');
    expect(money.targets[0].cartLine.quantity).toBe(2);
  });

  it('3 units of a non-restricted product reach tier 3', () => {
    const result = run({
      lines: [line({ productId: 'gid://shopify/Product/2', price: 599, quantity: 3 })],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    // 1797 - 999 = 798
    expect(money.value.fixedAmount.amount).toBe('798.00');
    expect(money.targets[0].cartLine.quantity).toBe(3);
  });
});

describe('restricted products', () => {
  it('2 units of a restricted product alone never qualify (no stealth BOGO)', () => {
    const result = run({
      lines: [line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 2 })],
    });
    expect(result.operations).toHaveLength(0);
  });

  it('restricted product + another product qualifies normally', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599 }),
        line({ productId: 'gid://shopify/Product/2', price: 450 }),
      ],
    });
    const candidates = candidatesOf(result);
    expect(candidates[0].value.fixedAmount.amount).toBe('350.00');
  });

  it('two variants of the same restricted product count as one unit', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/11', price: 599 }),
        line({ productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/12', price: 599 }),
      ],
    });
    expect(result.operations).toHaveLength(0);
  });

  it('extra restricted unit stays full price while the rest bundle', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 2 }),
        line({ productId: 'gid://shopify/Product/2', price: 450 }),
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    // counted: 1 × 599 (restricted, cap 1) + 450 = 1049 → discount 350
    expect(money.value.fixedAmount.amount).toBe('350.00');
    const restrictedTarget = money.targets.find((t) => t.cartLine.id === 'gid://shopify/CartLine/1');
    expect(restrictedTarget.cartLine.quantity).toBe(1);
  });
});

describe('freebies', () => {
  it('tier 3 with the NLG mini in cart: bundle price + mini 100% off', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
        line({ productId: 'gid://shopify/Product/4', price: 599 }),
        line({ productId: 'gid://shopify/Product/90', variantId: NLG_MINI, price: 199, collections: [] }),
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    const gift = candidates.find((c) => c.value.percentage);
    expect(money.value.fixedAmount.amount).toBe('798.00'); // 1797 - 999
    expect(gift.value.percentage.value).toBe(100);
    expect(gift.targets[0].cartLine.quantity).toBe(1);
    expect(gift.message).toBe('FREE GIFT');
  });

  it('freebie variant in cart never counts toward the tier', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/90', variantId: NLG_MINI, price: 199 }),
      ],
    });
    // mini is excluded → only 1 countable unit → no tier reached
    expect(result.operations).toHaveLength(0);
  });

  it('tier reached but freebie absent from cart: bundle price still applies', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
        line({ productId: 'gid://shopify/Product/4', price: 599 }),
      ],
    });
    const candidates = candidatesOf(result);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].value.fixedAmount.amount).toBe('798.00');
  });

  it('tier 4 grants both minis when present', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
        line({ productId: 'gid://shopify/Product/4', price: 599 }),
        line({ productId: 'gid://shopify/Product/5', price: 599 }),
        line({ productId: 'gid://shopify/Product/90', variantId: NLG_MINI, price: 199, collections: [] }),
        line({ productId: 'gid://shopify/Product/91', variantId: SLSS_MINI, price: 249, collections: [] }),
      ],
    });
    const candidates = candidatesOf(result);
    const gifts = candidates.filter((c) => c.value.percentage);
    expect(gifts).toHaveLength(2);
  });
});

describe('scope and scheduling', () => {
  it('ignores products outside the offer collection', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599, collections: [OTHER_COLLECTION] }),
      ],
    });
    expect(result.operations).toHaveLength(0);
  });

  it('scope "products": only hand-picked variants count', () => {
    const offer = {
      ...PROTOTYPE_OFFER,
      scope: 'products',
      collectionIds: [],
      restrictedProductIds: [],
      eligibleVariantIds: ['gid://shopify/ProductVariant/21', 'gid://shopify/ProductVariant/31'],
    };
    const result = run({
      offers: [offer],
      lines: [
        line({ productId: 'gid://shopify/Product/2', variantId: 'gid://shopify/ProductVariant/21', price: 599, collections: [] }),
        line({ productId: 'gid://shopify/Product/3', variantId: 'gid://shopify/ProductVariant/31', price: 450, collections: [] }),
        // same product 3 but a variant NOT in the eligible list
        line({ productId: 'gid://shopify/Product/3', variantId: 'gid://shopify/ProductVariant/32', price: 450, collections: [] }),
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    // only variants 21 + 31 count → tier 2, not tier 3: 1049 - 699 = 350
    expect(money.value.fixedAmount.amount).toBe('350.00');
    const targetIds = money.targets.map((t) => t.cartLine.id);
    expect(targetIds).not.toContain('gid://shopify/CartLine/3');
  });

  it('scope "all" includes every non-freebie product', () => {
    const result = run({
      offers: [{ ...PROTOTYPE_OFFER, scope: 'all', collectionIds: [] }],
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599, collections: [] }),
        line({ productId: 'gid://shopify/Product/3', price: 599, collections: [OTHER_COLLECTION] }),
      ],
    });
    const candidates = candidatesOf(result);
    expect(candidates[0].value.fixedAmount.amount).toBe('499.00');
  });

  it('skips inactive offers', () => {
    const result = run({
      offers: [{ ...PROTOTYPE_OFFER, active: false }],
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
      ],
    });
    expect(result.operations).toHaveLength(0);
  });

  it('respects start and end dates (shop-local, inclusive)', () => {
    const dated = { ...PROTOTYPE_OFFER, startsAt: '2026-07-01', endsAt: '2026-07-31' };
    const lines = () => [
      line({ productId: 'gid://shopify/Product/2', price: 599 }),
      line({ productId: 'gid://shopify/Product/3', price: 599 }),
    ];
    expect(run({ offers: [dated], lines: lines(), date: '2026-06-30' }).operations).toHaveLength(0);
    expect(run({ offers: [dated], lines: lines(), date: '2026-07-01' }).operations).toHaveLength(1);
    expect(run({ offers: [dated], lines: lines(), date: '2026-07-31' }).operations).toHaveLength(1);
    expect(run({ offers: [dated], lines: lines(), date: '2026-08-01' }).operations).toHaveLength(0);
  });
});

describe('tier stacking', () => {
  const STACKED = { ...PROTOTYPE_OFFER, restrictedProductIds: [], stackTiers: true };

  function eligibleLines(count) {
    const lines = [];
    for (let i = 0; i < count; i++) {
      lines.push(line({ productId: `gid://shopify/Product/${i + 2}`, price: 599 }));
    }
    return lines;
  }

  it('default OFF: 6 items → one tier-4 bundle, 2 items full price', () => {
    const result = run({
      offers: [{ ...PROTOTYPE_OFFER, restrictedProductIds: [] }],
      lines: eligibleLines(6),
    });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    expect(money).toHaveLength(1);
    expect(money[0].value.fixedAmount.amount).toBe('997.00'); // 2396 - 1399
  });

  it('stack ON: 6 items → 4 + 2 (two bundle instances)', () => {
    const result = run({ offers: [STACKED], lines: eligibleLines(6) });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    expect(money.map((c) => c.value.fixedAmount.amount).sort()).toEqual(['499.00', '997.00']);
  });

  it('stack ON: 7 items → 4 + 3, freebies capped at 1 per variant', () => {
    const result = run({
      offers: [STACKED],
      lines: [
        ...eligibleLines(7),
        line({ productId: 'gid://shopify/Product/90', variantId: NLG_MINI, price: 199, collections: [] }),
        line({ productId: 'gid://shopify/Product/91', variantId: SLSS_MINI, price: 249, collections: [] }),
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.filter((c) => c.value.fixedAmount);
    const gifts = candidates.filter((c) => c.value.percentage);
    // 4×599 = 2396 → −997; 3×599 = 1797 → −798
    expect(money.map((c) => c.value.fixedAmount.amount).sort()).toEqual(['798.00', '997.00']);
    // tier 4 grants NLG+SLSS, tier 3 grants NLG again → still exactly 2 gift lines
    expect(gifts).toHaveLength(2);
  });

  it('stack ON: restricted leftovers may join later instances (max 1 per instance)', () => {
    const result = run({
      offers: [
        {
          ...PROTOTYPE_OFFER,
          stackTiers: true,
          restrictedRebundle: true,
          tiers: [{ quantity: 2, price: 699, freebieVariantIds: [] }],
        },
      ],
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 2 }), // restricted
        line({ productId: 'gid://shopify/Product/2', price: 599, quantity: 2 }),
      ],
    });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    // Instance 1: restricted + normal @699; instance 2: the leftover restricted
    // unit pairs with the leftover normal unit — the per-INSTANCE cap allows it.
    expect(money.map((c) => c.value.fixedAmount.amount).sort()).toEqual(['499.00', '499.00']);
  });

  it('rebundle OFF (default): restricted leftovers never seed a second instance', () => {
    const result = run({
      offers: [
        {
          ...PROTOTYPE_OFFER,
          stackTiers: true,
          tiers: [{ quantity: 2, price: 699, freebieVariantIds: [] }],
        },
      ],
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 2 }), // restricted
        line({ productId: 'gid://shopify/Product/2', price: 599, quantity: 2 }),
      ],
    });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    // No restrictedRebundle flag → cart-wide cap: one bundle (restricted +
    // normal), the leftover restricted unit can't seed a second instance and
    // the leftover normal unit alone is below tier 2.
    expect(money).toHaveLength(1);
    expect(money[0].value.fixedAmount.amount).toBe('499.00');
  });

  it('stack ON: a restricted product alone can never bundle with itself', () => {
    const result = run({
      offers: [
        {
          ...PROTOTYPE_OFFER,
          stackTiers: true,
          restrictedRebundle: true,
          tiers: [{ quantity: 2, price: 699, freebieVariantIds: [] }],
        },
      ],
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 4 }), // restricted, nothing else
      ],
    });
    // Every instance can seat at most 1 unit of the product, and tier 2 needs
    // 2 units — no bundle ever forms. The anti-BOGO guarantee survives stacking.
    expect(result.operations).toEqual([]);
  });

  it('stack ON: two restricted products ×2 + two normals → 4 @ 1399 then leftovers 2 @ 699', () => {
    const result = run({
      offers: [
        {
          ...PROTOTYPE_OFFER,
          stackTiers: true,
          restrictedRebundle: true,
          restrictedProductIds: ['gid://shopify/Product/1', 'gid://shopify/Product/2'],
        },
      ],
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 2 }), // restricted
        line({ productId: 'gid://shopify/Product/2', price: 499, quantity: 2 }), // restricted
        line({ productId: 'gid://shopify/Product/3', price: 699 }),
        line({ productId: 'gid://shopify/Product/4', price: 499 }),
      ],
    });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    // Instance 1 (tier 4, cheapest with ≤1 per restricted product):
    // 499 + 499 + 599 + 699 = 2296 → −897. Instance 2 (tier 2, leftovers of the
    // two restricted products): 499 + 599 = 1098 → −399.
    expect(money.map((c) => c.value.fixedAmount.amount).sort()).toEqual(['399.00', '897.00']);
  });

  it('restriction is product-level: two variants of a restricted product seat 1 unit per instance', () => {
    const result = run({
      offers: [
        {
          ...PROTOTYPE_OFFER,
          stackTiers: true,
          restrictedRebundle: true,
          tiers: [{ quantity: 2, price: 699, freebieVariantIds: [] }],
        },
      ],
      lines: [
        line({ productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/11', price: 599 }), // restricted, variant A
        line({ productId: 'gid://shopify/Product/1', variantId: 'gid://shopify/ProductVariant/12', price: 399 }), // restricted, variant B
        line({ productId: 'gid://shopify/Product/2', price: 499, quantity: 2 }),
      ],
    });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    // Instance 1 seats the CHEAPEST unit of Product/1 (variant B, 399) + one
    // normal (499) → −199. Instance 2: variant A (599) + the other normal
    // (499) → −399. The two variants never share an instance.
    expect(money.map((c) => c.value.fixedAmount.amount).sort()).toEqual(['199.00', '399.00']);
  });

  it('stack ON: a restricted-only cart stacks across instances, one unit each per product', () => {
    const result = run({
      offers: [
        {
          ...PROTOTYPE_OFFER,
          stackTiers: true,
          restrictedRebundle: true,
          restrictedProductIds: [
            'gid://shopify/Product/1',
            'gid://shopify/Product/2',
            'gid://shopify/Product/3',
          ],
        },
      ],
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 2 }),
        line({ productId: 'gid://shopify/Product/2', price: 599, quantity: 2 }),
        line({ productId: 'gid://shopify/Product/3', price: 599, quantity: 2 }),
      ],
    });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    // Only 3 distinct products → tier 4 can never fill (an instance seats max
    // 3 units here). Two tier-3 instances instead: 3×599 = 1797 → −798 each.
    expect(money.map((c) => c.value.fixedAmount.amount).sort()).toEqual(['798.00', '798.00']);
  });

  it('stack OFF: restricted leftovers stay full price (single instance unchanged)', () => {
    const result = run({
      offers: [
        {
          ...PROTOTYPE_OFFER,
          stackTiers: false,
          restrictedProductIds: ['gid://shopify/Product/1', 'gid://shopify/Product/2'],
        },
      ],
      lines: [
        line({ productId: 'gid://shopify/Product/1', price: 599, quantity: 2 }), // restricted
        line({ productId: 'gid://shopify/Product/2', price: 499, quantity: 2 }), // restricted
        line({ productId: 'gid://shopify/Product/3', price: 699 }),
        line({ productId: 'gid://shopify/Product/4', price: 499 }),
      ],
    });
    const money = candidatesOf(result).filter((c) => c.value.fixedAmount);
    expect(money).toHaveLength(1);
    expect(money[0].value.fixedAmount.amount).toBe('897.00');
  });
});

describe('multiple offers', () => {
  it('the offer with the larger discount claims overlapping units first', () => {
    const cheapOffer = {
      ...PROTOTYPE_OFFER,
      handle: 'small',
      title: 'Small deal',
      restrictedProductIds: [],
      tiers: [{ quantity: 2, price: 1000, freebieVariantIds: [] }],
    };
    const bigOffer = {
      ...PROTOTYPE_OFFER,
      handle: 'big',
      title: 'Big deal',
      restrictedProductIds: [],
      tiers: [{ quantity: 2, price: 699, freebieVariantIds: [] }],
    };
    const result = run({
      offers: [cheapOffer, bigOffer],
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
      ],
    });
    const candidates = candidatesOf(result);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].message).toBe('Big deal');
    expect(candidates[0].value.fixedAmount.amount).toBe('499.00');
  });

  it('two offers on disjoint collections both apply to one cart', () => {
    const offerA = { ...PROTOTYPE_OFFER, handle: 'a', title: 'Offer A', restrictedProductIds: [] };
    const offerB = {
      ...PROTOTYPE_OFFER,
      handle: 'b',
      title: 'Offer B',
      restrictedProductIds: [],
      collectionIds: [OTHER_COLLECTION],
      tiers: [{ quantity: 2, price: 899, freebieVariantIds: [] }],
    };
    const result = run({
      offers: [offerA, offerB],
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
        line({ productId: 'gid://shopify/Product/4', price: 599, collections: [OTHER_COLLECTION] }),
        line({ productId: 'gid://shopify/Product/5', price: 599, collections: [OTHER_COLLECTION] }),
      ],
    });
    const candidates = candidatesOf(result);
    expect(candidates.map((c) => c.message).sort()).toEqual(['Offer A', 'Offer B']);
  });
});

describe('test mode', () => {
  const lines = () => [
    line({ productId: 'gid://shopify/Product/2', price: 599 }),
    line({ productId: 'gid://shopify/Product/3', price: 599 }),
  ];

  function runWithAttribute(attributeValue) {
    lineCounter = 0;
    const base = input({ offers: [{ ...PROTOTYPE_OFFER, testMode: true }], lines: lines() });
    base.cart.testModeAttribute = attributeValue === undefined ? null : { value: attributeValue };
    return cartLinesDiscountsGenerateRun(base);
  }

  it('testMode offer does nothing for a normal cart', () => {
    expect(runWithAttribute(undefined).operations).toHaveLength(0);
    expect(runWithAttribute('0').operations).toHaveLength(0);
  });

  it('testMode offer applies when the cart carries _bundle_test=1', () => {
    const result = runWithAttribute('1');
    const candidates = candidatesOf(result);
    expect(candidates[0].value.fixedAmount.amount).toBe('499.00');
  });

  it('non-testMode offers are unaffected by the attribute', () => {
    const result = run({ lines: lines() });
    expect(candidatesOf(result)).toHaveLength(1);
  });
});

describe('sale mode master switch', () => {
  const lines = () => [
    line({ productId: 'gid://shopify/Product/2', price: 599 }),
    line({ productId: 'gid://shopify/Product/3', price: 599 }),
  ];

  it('no discounts when the shop metafield is off or missing', () => {
    expect(run({ lines: lines(), saleMode: 'false' }).operations).toHaveLength(0);
    expect(run({ lines: lines(), saleMode: null }).operations).toHaveLength(0);
  });

  it('discounts apply when the shop metafield is "true"', () => {
    const result = run({ lines: lines(), saleMode: 'true' });
    expect(candidatesOf(result)).toHaveLength(1);
  });
});

describe('country allow-list', () => {
  // 3 eligible units → tier 3 (999) + NLG mini freebie, so both the money
  // candidate and the gift candidate are covered by the gate.
  const lines = () => [
    line({ productId: 'gid://shopify/Product/2', price: 599 }),
    line({ productId: 'gid://shopify/Product/3', price: 450 }),
    line({ productId: 'gid://shopify/Product/4', price: 399 }),
    line({ productId: 'gid://shopify/Product/50', variantId: NLG_MINI, price: 299 }),
  ];
  const baseline = () => run({ lines: lines() });

  it('listed country (IN) gets exactly today\'s output', () => {
    const result = run({ lines: lines(), allowedCountries: ['IN'], country: 'IN' });
    expect(candidatesOf(result)).toHaveLength(2);
    expect(result).toEqual(baseline());
  });

  it('unlisted countries (US, GB, JP) get no discounts', () => {
    for (const country of ['US', 'GB', 'JP']) {
      expect(run({ lines: lines(), allowedCountries: ['IN'], country }).operations).toHaveLength(0);
    }
  });

  it('missing, null or empty list = no restriction (today\'s behavior)', () => {
    expect(run({ lines: lines(), country: 'US' })).toEqual(baseline());
    expect(run({ lines: lines(), allowedCountries: null, country: 'US' })).toEqual(baseline());
    expect(run({ lines: lines(), allowedCountries: [], country: 'US' })).toEqual(baseline());
  });

  it('unknown country (localization null or ZZ) gets no discounts when a list is set', () => {
    expect(run({ lines: lines(), allowedCountries: ['IN'], country: null }).operations).toHaveLength(0);
    expect(run({ lines: lines(), allowedCountries: ['IN'] }).operations).toHaveLength(0);
    expect(run({ lines: lines(), allowedCountries: ['IN'], country: 'ZZ' }).operations).toHaveLength(0);
  });

  it('multiple countries: every listed one qualifies, others do not', () => {
    expect(run({ lines: lines(), allowedCountries: ['IN', 'AE'], country: 'AE' })).toEqual(baseline());
    expect(run({ lines: lines(), allowedCountries: ['IN', 'AE'], country: 'IN' })).toEqual(baseline());
    expect(run({ lines: lines(), allowedCountries: ['IN', 'AE'], country: 'US' }).operations).toHaveLength(0);
  });

  it('list entries are matched case- and whitespace-insensitively', () => {
    expect(run({ lines: lines(), allowedCountries: [' in '], country: 'IN' })).toEqual(baseline());
  });

  it('listed storefront country but an unlisted delivery address gets no discounts', () => {
    // Checkout: cart created in IN context, buyer then enters a US address.
    expect(
      run({ lines: lines(), allowedCountries: ['IN'], country: 'IN', deliveryCountries: ['US'] }).operations
    ).toHaveLength(0);
  });

  it('a listed delivery address keeps today\'s output', () => {
    expect(
      run({ lines: lines(), allowedCountries: ['IN'], country: 'IN', deliveryCountries: ['IN'] })
    ).toEqual(baseline());
  });

  it('no address entered yet (no groups or null address) falls back to the storefront country', () => {
    expect(run({ lines: lines(), allowedCountries: ['IN'], country: 'IN', deliveryCountries: [] })).toEqual(baseline());
    expect(run({ lines: lines(), allowedCountries: ['IN'], country: 'IN', deliveryCountries: [null] })).toEqual(baseline());
  });

  it('any unlisted address among several delivery groups blocks the discount', () => {
    expect(
      run({ lines: lines(), allowedCountries: ['IN'], country: 'IN', deliveryCountries: ['IN', 'US'] }).operations
    ).toHaveLength(0);
  });

  it('a listed address does not rescue an unlisted storefront country', () => {
    expect(
      run({ lines: lines(), allowedCountries: ['IN'], country: 'US', deliveryCountries: ['IN'] }).operations
    ).toHaveLength(0);
  });

  it('no list = no restriction, even with a US address', () => {
    expect(run({ lines: lines(), country: 'IN', deliveryCountries: ['US'] })).toEqual(baseline());
  });

  it('the sale master switch still wins for a listed country', () => {
    expect(
      run({ lines: lines(), allowedCountries: ['IN'], country: 'IN', saleMode: 'false' }).operations
    ).toHaveLength(0);
  });
});

describe('bundle-excluded variants (multipacks/combos)', () => {
  it('excluded pack variants never count and never get discounted', () => {
    // 2× single (499) + 2× pack-of-2 variant (998, flagged excluded):
    // only the singles count → tier 2 on them; packs stay full price.
    const result = run({
      offers: [{ ...PROTOTYPE_OFFER, restrictedProductIds: [] }],
      lines: [
        line({ productId: 'gid://shopify/Product/5', variantId: 'gid://shopify/ProductVariant/51', price: 499, quantity: 2 }),
        line({ productId: 'gid://shopify/Product/5', variantId: 'gid://shopify/ProductVariant/52', price: 998, quantity: 2, bundleExcluded: true }),
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.filter((c) => c.value.fixedAmount);
    expect(money).toHaveLength(1);
    // 2×499 = 998 → tier 2 → −299
    expect(money[0].value.fixedAmount.amount).toBe('299.00');
    expect(money[0].targets).toHaveLength(1);
    expect(money[0].targets[0].cartLine.id).toBe('gid://shopify/CartLine/1');
  });

  it('a lone excluded pack + one single is NOT enough for tier 2', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', variantId: 'gid://shopify/ProductVariant/61', price: 998, bundleExcluded: true }),
      ],
    });
    expect(result.operations).toHaveLength(0);
  });
});

describe('gift-marker lines', () => {
  it('₹0/₹1 gift lines (theme GWP system) never count toward tiers', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 450 }),
        line({ productId: 'gid://shopify/Product/70', price: 0 }), // GWP gift (₹0-priced product)
        line({ productId: 'gid://shopify/Product/71', price: 1 }), // claim gift (₹1-priced)
      ],
    });
    const candidates = candidatesOf(result);
    const money = candidates.find((c) => c.value.fixedAmount);
    // Only the two real items count → tier 2, not tier 4: 1049 - 699 = 350
    expect(money.value.fixedAmount.amount).toBe('350.00');
    expect(money.targets).toHaveLength(2);
  });
});

describe('app channel', () => {
  const APP_OFFER = { ...PROTOTYPE_OFFER, tiers: [{ quantity: 2, price: 599, freebieVariantIds: [] }] };

  function runChannel({ channel, appOffers, testCart = false, engine }) {
    lineCounter = 0;
    const data = input({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 450 }),
      ],
    });
    data.cart.channel = channel ? { value: channel } : null;
    data.cart.testModeAttribute = testCart ? { value: '1' } : null;
    if (appOffers) data.discount.metafield.jsonValue.app = { offers: appOffers };
    data.shop.appOfferEngine = engine === undefined ? null : { value: engine };
    return cartLinesDiscountsGenerateRun(data);
  }

  const amount = (result) => candidatesOf(result)[0].value.fixedAmount.amount;

  it('app cart uses the app offers', () => {
    expect(amount(runChannel({ channel: 'mobile_app', appOffers: [APP_OFFER] }))).toBe('450.00');
  });

  it('web cart ignores the app offers', () => {
    expect(amount(runChannel({ channel: null, appOffers: [APP_OFFER] }))).toBe('350.00');
  });

  it('app cart uses the web offers until the app config exists', () => {
    expect(amount(runChannel({ channel: 'mobile_app', appOffers: null }))).toBe('350.00');
  });

  it('test-only app offers: test app cart gets them, everyone else keeps the web offers', () => {
    const appOffers = [{ ...APP_OFFER, testMode: true }];
    expect(amount(runChannel({ channel: 'mobile_app', appOffers, testCart: true }))).toBe('450.00');
    expect(amount(runChannel({ channel: 'mobile_app', appOffers }))).toBe('350.00');
    expect(amount(runChannel({ channel: null, appOffers }))).toBe('350.00');
    expect(amount(runChannel({ channel: null, appOffers, testCart: true }))).toBe('350.00');
  });

  it('app cart gets nothing when every app offer is inactive', () => {
    const result = runChannel({ channel: 'mobile_app', appOffers: [{ ...APP_OFFER, active: false }] });
    expect(result.operations).toHaveLength(0);
  });

  it.each([
    ['BUNDLE_APP', '450.00'],
    ['BUNDLE', '350.00'],
    ['GWP', null],
    ['GWP_APP', null],
    ['', '450.00'],
    [undefined, '450.00'],
  ])('app_offer_engine %s: app cart discount is %s, web cart does not change', (engine, expected) => {
    const appCart = runChannel({ channel: 'mobile_app', appOffers: [APP_OFFER], engine });
    if (expected === null) expect(appCart.operations).toHaveLength(0);
    else expect(amount(appCart)).toBe(expected);
    expect(amount(runChannel({ channel: null, appOffers: [APP_OFFER], engine }))).toBe('350.00');
  });
});

describe('guard rails', () => {
  it('returns no operations when the metafield is missing', () => {
    lineCounter = 0;
    const result = cartLinesDiscountsGenerateRun({
      cart: { lines: [line({ productId: 'gid://shopify/Product/2', price: 599 })] },
      shop: { localTime: { date: '2026-07-06' } },
      discount: { discountClasses: ['PRODUCT'], metafield: null },
    });
    expect(result.operations).toHaveLength(0);
  });

  it('returns no operations without the PRODUCT discount class', () => {
    const result = run({
      discountClasses: ['ORDER'],
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/3', price: 599 }),
      ],
    });
    expect(result.operations).toHaveLength(0);
  });

  it('ignores gift card lines', () => {
    const result = run({
      lines: [
        line({ productId: 'gid://shopify/Product/2', price: 599 }),
        line({ productId: 'gid://shopify/Product/7', price: 599, isGiftCard: true }),
      ],
    });
    expect(result.operations).toHaveLength(0);
  });
});
