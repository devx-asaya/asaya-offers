#!/usr/bin/env node
/**
 * Admin-side management for the bundle-discount function.
 *
 * Usage:
 *   node scripts/offers.mjs setup            Create bundle_offer_tier + bundle_offer metaobject definitions
 *   node scripts/offers.mjs create-discount  Create the "Bundle offers" automatic app discount (once, after deploy)
 *   node scripts/offers.mjs sync [--dry-run] Compose config JSON from bundle_offer metaobjects and write it
 *                                            to the discount's bundle-offers.function-configuration metafield
 *   node scripts/offers.mjs register-webhooks  Subscribe metaobjects/create|update|delete (filtered to
 *                                            bundle_offer + bundle_offer_tier) to WEBHOOK_ENDPOINT_URL
 *
 * Also importable as a module (used by api/webhooks/metaobjects.mjs):
 *   import { runSync } from './scripts/offers.mjs'
 *
 * Auth (via .env in the app root or exported env vars):
 *   SHOPIFY_STORE_DOMAIN=your-store.myshopify.com
 *   SHOPIFY_CLIENT_ID=...        app client ID (Dev Dashboard)
 *   SHOPIFY_CLIENT_SECRET=...    app client secret — used for a client-credentials token
 *   SHOPIFY_ADMIN_TOKEN=...      optional: a ready Admin API token, skips client-credentials
 *
 * create-discount and sync MUST run with this app's identity (client credentials),
 * because the discount references this app's function.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const API_VERSION = '2026-07';
const METAFIELD_NAMESPACE = 'bundle-offers';
const METAFIELD_KEY = 'function-configuration';
const APP_METAFIELD_KEY = 'function-configuration-app';
const OFFER_TYPE = 'bundle_offer';
const APP_OFFER_TYPE = 'bundle_offer_app';
// Shopify gives a function `null` for a larger metafield value.
const MAX_CONFIG_BYTES = 10000;
const DISCOUNT_TITLE = 'Bundle offers';
const FUNCTION_HANDLE = 'bundle-discount';

loadDotEnv();

// Resolved lazily (not at import time) so importing runSync in a serverless
// function can't crash the module load before the handler gets to respond.
function storeDomain() {
  return requireEnv('SHOPIFY_STORE_DOMAIN');
}

// ---------------------------------------------------------------- commands

async function setup() {
  const tierDefinition = await ensureDefinition({
    type: 'bundle_offer_tier',
    name: 'Bundle offer tier',
    displayNameKey: 'label',
    fieldDefinitions: [
      { key: 'label', name: 'Label', type: 'single_line_text_field', required: true },
      { key: 'stage_subtext', name: 'Stage sub-text (below label on progress bar; blank = nothing)', type: 'single_line_text_field' },
      { key: 'top_message_for_stage', name: 'Top message (while this tier is next) — [[COUNT]] [[DEAL]] [[PRICE]]', type: 'single_line_text_field' },
      { key: 'applied_message', name: 'Cart item message (when this tier applied) — [[DEAL]] [[PRICE]]', type: 'single_line_text_field' },
      { key: 'quantity', name: 'Buy quantity', type: 'number_integer', required: true },
      { key: 'price', name: 'Bundle price', type: 'number_decimal', required: true },
      { key: 'freebies', name: 'Free products (variants)', type: 'list.variant_reference' },
      { key: 'value_freebies', name: 'Value gifts (₹0 variants) — added when cart value reaches this tier price', type: 'list.variant_reference' },
    ],
  });

  await ensureDefinition({
    type: 'bundle_offer',
    name: 'Bundle offer',
    displayNameKey: 'title',
    fieldDefinitions: [
      { key: 'title', name: 'Title', type: 'single_line_text_field', required: true },
      { key: 'active', name: 'Active', type: 'boolean' },
      { key: 'starts_at', name: 'Starts at', type: 'date' },
      { key: 'ends_at', name: 'Ends at', type: 'date' },
      {
        key: 'scope',
        name: 'Scope (all, collection or products)',
        type: 'single_line_text_field',
        validations: [{ name: 'choices', value: JSON.stringify(['all', 'collection', 'products']) }],
      },
      { key: 'trigger_collection', name: 'Eligible collection', type: 'collection_reference' },
      { key: 'eligible_variants', name: 'Eligible products (variants, scope=products)', type: 'list.variant_reference' },
      { key: 'restricted_products', name: 'Restricted products (max 1 counts)', type: 'list.product_reference' },
      { key: 'stack_tiers', name: 'Stack tiers (repeat bundles on overflow)', type: 'boolean' },
      { key: 'restricted_rebundle', name: 'Restricted leftovers form extra bundles (needs Stack tiers)', type: 'boolean' },
      { key: 'quantity_based_gifting', name: 'Quantity based gifting (cart item count also unlocks tier value-gifts)', type: 'boolean' },
      { key: 'gift_message', name: 'Gift message', type: 'single_line_text_field' },
      { key: 'top_message_after_stage_achieved', name: 'Top message (all tiers achieved) — [[DEAL]]', type: 'single_line_text_field' },
      { key: 'teaser_message', name: 'Teaser (no eligible items in cart) — [[DEAL]] [[PRICE]]', type: 'single_line_text_field' },
      { key: 'restricted_message', name: 'Restricted product strip (qty above 1 added) — [[PRODUCT]]', type: 'single_line_text_field' },
      { key: 'show_applied_tier', name: 'Show applied tier on cart items', type: 'boolean' },
      {
        key: 'tiers',
        name: 'Tiers',
        type: 'list.metaobject_reference',
        required: true,
        validations: [{ name: 'metaobject_definition_id', value: tierDefinition.id }],
      },
      { key: 'visible_tier_count', name: 'Progress stages to show (first N tiers; blank = all — hidden tiers still price)', type: 'number_integer' },
    ],
  });

  console.log('Metaobject definitions ready. Add offers in Admin → Content → Metaobjects → Bundle offer.');
}

async function createDiscount() {
  const existing = await findBundleDiscount();
  if (existing) {
    console.log(`Discount already exists: ${existing.id} ("${existing.title}")`);
    return;
  }

  const functions = await gql(`
    query {
      shopifyFunctions(first: 50) {
        nodes { id title apiType }
      }
    }
  `);
  const fn = functions.shopifyFunctions.nodes.find((node) => node.apiType === 'discount');
  if (!fn) {
    throw new Error(
      'No discount function found on this app. Run `shopify app deploy` first, and make sure ' +
        'the token belongs to the asaya-offers app (client credentials).'
    );
  }

  const result = await gql(
    `
    mutation CreateBundleDiscount($discount: DiscountAutomaticAppInput!) {
      discountAutomaticAppCreate(automaticAppDiscount: $discount) {
        automaticAppDiscount { discountId title }
        userErrors { field message }
      }
    }
  `,
    {
      discount: {
        title: DISCOUNT_TITLE,
        functionId: fn.id,
        startsAt: new Date().toISOString(),
        discountClasses: ['PRODUCT'],
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
      },
    }
  );
  assertNoUserErrors(result.discountAutomaticAppCreate.userErrors, 'discountAutomaticAppCreate');
  console.log(`Created discount: ${result.discountAutomaticAppCreate.automaticAppDiscount.discountId}`);
  console.log('Now run: node scripts/offers.mjs sync');
}

/**
 * Compose config from bundle_offer metaobjects and write it to the discount's
 * function-configuration metafield, then re-apply the code-stacking toggle.
 * Idempotent: every step sets absolute values, so re-runs (or two overlapping
 * runs from webhook retries) converge on the same state. Exported for the
 * Vercel webhook handler; the CLI `sync` command calls it too.
 */
export async function runSync({ dryRun = false } = {}) {
  const config = await composeConfig(OFFER_TYPE);
  const appConfig = await composeConfig(APP_OFFER_TYPE);
  // The input query takes its collection IDs from the web metafield only.
  config.offerCollectionIds = [...new Set([...config.offerCollectionIds, ...appConfig.offerCollectionIds])];
  // The function reads the app offers from here. The separate app metafield is
  // still written for asaya-offers-16 and older, so that a rollback works.
  if (appConfig.offers.length) config.app = { offers: appConfig.offers };
  console.log(JSON.stringify(config, null, 2));

  const toMetafieldValue = (value) => {
    const json = JSON.stringify(value);
    if (Buffer.byteLength(json) > MAX_CONFIG_BYTES) {
      throw new Error(`Offer config is over ${MAX_CONFIG_BYTES} bytes. Remove unused offers.`);
    }
    return json;
  };
  const entries = [[METAFIELD_KEY, toMetafieldValue(config)]];
  if (appConfig.offers.length) entries.push([APP_METAFIELD_KEY, toMetafieldValue(appConfig)]);

  if (dryRun) {
    console.log('\n--dry-run: metafield not written.');
    return { dryRun: true, offers: config.offers.length };
  }

  const discount = await findBundleDiscount();
  if (!discount) {
    throw new Error('Bundle offers discount not found. Run `node scripts/offers.mjs create-discount` first.');
  }

  const result = await gql(
    `
    mutation SyncOffers($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields { id updatedAt }
        userErrors { field message }
      }
    }
  `,
    {
      metafields: entries.map(([key, value]) => ({
        ownerId: discount.id,
        namespace: METAFIELD_NAMESPACE,
        key,
        type: 'json',
        value,
      })),
    }
  );
  assertNoUserErrors(result.metafieldsSet.userErrors, 'metafieldsSet');

  // No app offers at all: remove the app metafield so app carts use the web
  // offers. To give app carts no offer, set the app offers to inactive.
  if (!appConfig.offers.length) {
    const removed = await gql(
      `
      mutation DeleteAppOffers($metafields: [MetafieldIdentifierInput!]!) {
        metafieldsDelete(metafields: $metafields) {
          userErrors { field message }
        }
      }
    `,
      { metafields: [{ ownerId: discount.id, namespace: METAFIELD_NAMESPACE, key: APP_METAFIELD_KEY }] }
    );
    assertNoUserErrors(removed.metafieldsDelete.userErrors, 'metafieldsDelete');
  }

  // Sale-code-stacking master toggle (custom.sale_code_stacking shop
  // metafield, default false). OFF: codes can never stack with bundle pricing
  // regardless of per-code Combinations settings — Shopify then applies
  // whichever single discount saves the customer more. ON: codes whose own
  // Combinations allow product discounts stack on top of bundle pricing.
  const shopData = await gql(`
    query {
      shop { metafield(namespace: "custom", key: "sale_code_stacking") { value } }
    }
  `);
  const stacking = shopData.shop.metafield?.value === 'true';
  const combineResult = await gql(
    `
    mutation SetCombining($id: ID!, $discount: DiscountAutomaticAppInput!) {
      discountAutomaticAppUpdate(id: $id, automaticAppDiscount: $discount) {
        automaticAppDiscount { combinesWith { productDiscounts orderDiscounts shippingDiscounts } }
        userErrors { field message }
      }
    }
  `,
    {
      id: discount.id,
      discount: {
        combinesWith: {
          productDiscounts: stacking,
          orderDiscounts: stacking,
          shippingDiscounts: stacking,
        },
      },
    }
  );
  assertNoUserErrors(combineResult.discountAutomaticAppUpdate.userErrors, 'discountAutomaticAppUpdate');
  console.log(`Code stacking: ${stacking ? 'ON' : 'OFF'} (custom.sale_code_stacking).`);

  console.log(`\nSynced ${config.offers.length} offer(s) to discount ${discount.id}.`);
  return { offers: config.offers.length, discountId: discount.id, codeStacking: stacking };
}

// ---------------------------------------------------------------- webhooks

const WEBHOOK_TOPICS = ['METAOBJECTS_CREATE', 'METAOBJECTS_UPDATE', 'METAOBJECTS_DELETE'];
const WEBHOOK_METAOBJECT_TYPES = [OFFER_TYPE, APP_OFFER_TYPE, 'bundle_offer_tier'];

/**
 * Subscribe the app to metaobject events for the bundle types, pointed at the
 * Vercel endpoint (api/webhooks/metaobjects.mjs), so every admin save of an
 * offer/tier triggers runSync automatically. Metaobject topics carry the type
 * in the subscription's `filter` field ("type:bundle_offer") — there is no
 * subTopic argument. Idempotent: existing topic+filter pairs are kept (URL
 * updated if it changed), missing ones created.
 */
async function registerWebhooks() {
  const endpoint = requireEnv('WEBHOOK_ENDPOINT_URL');

  const existing = await gql(`
    query {
      webhookSubscriptions(first: 100) {
        nodes {
          id
          topic
          filter
          endpoint {
            __typename
            ... on WebhookHttpEndpoint { callbackUrl }
          }
        }
      }
    }
  `);
  const nodes = existing.webhookSubscriptions.nodes;

  for (const topic of WEBHOOK_TOPICS) {
    for (const type of WEBHOOK_METAOBJECT_TYPES) {
      const filter = `type:${type}`;
      const match = nodes.find((node) => node.topic === topic && node.filter === filter);

      if (match) {
        const currentUrl =
          match.endpoint.__typename === 'WebhookHttpEndpoint' ? match.endpoint.callbackUrl : null;
        if (currentUrl === endpoint) {
          console.log(`= ${topic} (${filter}) already registered`);
          continue;
        }
        const result = await gql(
          `
          mutation UpdateWebhook($id: ID!, $webhookSubscription: WebhookSubscriptionInput!) {
            webhookSubscriptionUpdate(id: $id, webhookSubscription: $webhookSubscription) {
              webhookSubscription { id }
              userErrors { field message }
            }
          }
        `,
          { id: match.id, webhookSubscription: { callbackUrl: endpoint } }
        );
        assertNoUserErrors(result.webhookSubscriptionUpdate.userErrors, `update ${topic} ${filter}`);
        console.log(`~ ${topic} (${filter}) URL updated -> ${endpoint}`);
        continue;
      }

      const result = await gql(
        `
        mutation CreateWebhook($topic: WebhookSubscriptionTopic!, $webhookSubscription: WebhookSubscriptionInput!) {
          webhookSubscriptionCreate(topic: $topic, webhookSubscription: $webhookSubscription) {
            webhookSubscription { id }
            userErrors { field message }
          }
        }
      `,
        { topic, webhookSubscription: { callbackUrl: endpoint, format: 'JSON', filter } }
      );
      assertNoUserErrors(result.webhookSubscriptionCreate.userErrors, `create ${topic} ${filter}`);
      console.log(`+ ${topic} (${filter}) -> ${endpoint}`);
    }
  }

  console.log('\nWebhooks registered. Saving a Bundle offer/tier in Admin now triggers an automatic sync.');
}

// ---------------------------------------------------------------- config

async function composeConfig(type) {
  const data = await gql(`
    query Offers($type: String!) {
      metaobjects(type: $type, first: 50) {
        nodes {
          handle
          fields {
            key
            value
            reference {
              __typename
              ... on Collection { id }
            }
            references(first: 50) {
              nodes {
                __typename
                ... on Product { id }
                ... on ProductVariant { id }
                ... on Metaobject {
                  id
                  fields {
                    key
                    value
                    references(first: 20) {
                      nodes {
                        __typename
                        ... on ProductVariant { id }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  `, { type });

  const offers = data.metaobjects.nodes.map((node) => {
    const fields = fieldMap(node.fields);
    const collectionId = fields.trigger_collection?.reference?.id || null;
    const scope = fields.scope?.value || (collectionId ? 'collection' : 'all');

    const tiers = (fields.tiers?.references?.nodes || [])
      .filter((ref) => ref.__typename === 'Metaobject')
      .map((tier) => {
        const tierFields = fieldMap(tier.fields);
        return {
          quantity: parseInt(tierFields.quantity?.value, 10) || 0,
          price: parseFloat(tierFields.price?.value) || 0,
          freebieVariantIds: (tierFields.freebies?.references?.nodes || [])
            .filter((ref) => ref.__typename === 'ProductVariant')
            .map((ref) => ref.id),
        };
      })
      .filter((tier) => tier.quantity > 0 && tier.price > 0)
      .sort((a, b) => a.quantity - b.quantity);

    return {
      handle: node.handle,
      title: fields.title?.value || node.handle,
      active: fields.active?.value !== 'false',
      testMode: fields.test_mode?.value === 'true',
      stackTiers: fields.stack_tiers?.value === 'true',
      restrictedRebundle: fields.restricted_rebundle?.value === 'true',
      startsAt: fields.starts_at?.value || null,
      endsAt: fields.ends_at?.value || null,
      scope,
      collectionIds: collectionId ? [collectionId] : [],
      eligibleVariantIds: (fields.eligible_variants?.references?.nodes || [])
        .filter((ref) => ref.__typename === 'ProductVariant')
        .map((ref) => ref.id),
      restrictedProductIds: (fields.restricted_products?.references?.nodes || [])
        .filter((ref) => ref.__typename === 'Product')
        .map((ref) => ref.id),
      giftMessage: fields.gift_message?.value || 'FREE GIFT',
      tiers,
    };
  });

  const offerCollectionIds = [...new Set(offers.flatMap((offer) => offer.collectionIds))];
  return { offerCollectionIds, offers };
}

function fieldMap(fields) {
  const map = {};
  for (const field of fields) map[field.key] = field;
  return map;
}

// ---------------------------------------------------------------- helpers

async function ensureDefinition(definition) {
  const existing = await gql(
    `
    query DefinitionByType($type: String!) {
      metaobjectDefinitionByType(type: $type) { id type }
    }
  `,
    { type: definition.type }
  );
  if (existing.metaobjectDefinitionByType) {
    console.log(`Definition ${definition.type} already exists (${existing.metaobjectDefinitionByType.id}).`);
    return existing.metaobjectDefinitionByType;
  }

  const result = await gql(
    `
    mutation CreateDefinition($definition: MetaobjectDefinitionCreateInput!) {
      metaobjectDefinitionCreate(definition: $definition) {
        metaobjectDefinition { id type }
        userErrors { field message code }
      }
    }
  `,
    {
      definition: {
        type: definition.type,
        name: definition.name,
        displayNameKey: definition.displayNameKey,
        access: { storefront: 'PUBLIC_READ' },
        fieldDefinitions: definition.fieldDefinitions.map((field) => ({
          key: field.key,
          name: field.name,
          type: field.type,
          required: Boolean(field.required),
          validations: field.validations || [],
        })),
      },
    }
  );
  assertNoUserErrors(result.metaobjectDefinitionCreate.userErrors, `create ${definition.type}`);
  const created = result.metaobjectDefinitionCreate.metaobjectDefinition;
  console.log(`Created definition ${created.type} (${created.id}).`);
  return created;
}

async function findBundleDiscount() {
  // automaticDiscountNodes does not return app-based discounts; discountNodes does.
  const data = await gql(
    `
    query FindDiscount($query: String!) {
      discountNodes(first: 50, query: $query) {
        nodes {
          id
          discount {
            __typename
            ... on DiscountAutomaticApp { title }
          }
        }
      }
    }
  `,
    { query: `title:'${DISCOUNT_TITLE}'` }
  );
  const node = data.discountNodes.nodes.find(
    (candidate) =>
      candidate.discount.__typename === 'DiscountAutomaticApp' &&
      candidate.discount.title === DISCOUNT_TITLE
  );
  return node ? { id: node.id, title: node.discount.title } : null;
}

let cachedToken = null;
async function adminToken() {
  if (cachedToken) return cachedToken;
  if (process.env.SHOPIFY_ADMIN_TOKEN) {
    cachedToken = process.env.SHOPIFY_ADMIN_TOKEN;
    return cachedToken;
  }
  const clientId = requireEnv('SHOPIFY_CLIENT_ID');
  const clientSecret = requireEnv('SHOPIFY_CLIENT_SECRET');
  const response = await fetch(`https://${storeDomain()}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  if (!response.ok) {
    throw new Error(
      `Client credentials token request failed (${response.status}): ${await response.text()}. ` +
        'Is the app installed on the store, and is the store in the same organization as the app?'
    );
  }
  const payload = await response.json();
  cachedToken = payload.access_token;
  return cachedToken;
}

async function gql(query, variables = {}) {
  const token = await adminToken();
  const response = await fetch(`https://${storeDomain()}/admin/api/${API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': token,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!response.ok) {
    throw new Error(`Admin API HTTP ${response.status}: ${await response.text()}`);
  }
  const payload = await response.json();
  if (payload.errors) {
    throw new Error(`GraphQL errors: ${JSON.stringify(payload.errors)}`);
  }
  return payload.data;
}

function assertNoUserErrors(userErrors, label) {
  if (userErrors && userErrors.length) {
    throw new Error(`${label} userErrors: ${JSON.stringify(userErrors)}`);
  }
}

function loadDotEnv() {
  const envPath = join(dirname(dirname(fileURLToPath(import.meta.url))), '.env');
  let content;
  try {
    content = readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var ${name} (set it in .env or the environment).`);
  return value;
}

// ---------------------------------------------------------------- dispatch

// Only dispatch when executed directly (node scripts/offers.mjs …), not when
// imported as a module by the webhook handler.
const isCli = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
  const [command, ...flags] = process.argv.slice(2);
  const dryRun = flags.includes('--dry-run');
  try {
    if (command === 'setup') await setup();
    else if (command === 'create-discount') await createDiscount();
    else if (command === 'sync') await runSync({ dryRun });
    else if (command === 'register-webhooks') await registerWebhooks();
    else {
      console.error('Usage: node scripts/offers.mjs <setup|create-discount|sync|register-webhooks> [--dry-run]');
      process.exit(1);
    }
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
}
