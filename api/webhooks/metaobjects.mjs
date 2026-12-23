/**
 * Vercel serverless endpoint for Shopify metaobject webhooks.
 *
 * metaobjects/create|update|delete (filtered to bundle_offer +
 * bundle_offer_tier by scripts/offers.mjs register-webhooks) land here; each
 * event re-runs the full offers sync so the discount's function-configuration
 * metafield always mirrors the metaobjects the merchant just saved.
 *
 * Web-handler signature (Node.js runtime): request.text() hands us the raw,
 * unparsed body — required, because the HMAC is computed over the exact bytes
 * Shopify sent. A framework-parsed body would break verification.
 *
 * Sync execution (not waitUntil): runSync is ~4 sequential Admin API calls
 * (~1–3s), comfortably inside Shopify's 5s ack window, and answering AFTER the
 * sync preserves retry semantics — a failed sync returns 500 and Shopify
 * redelivers (19 retries over ~48h). With waitUntil we'd ack 200 before
 * knowing the outcome and a failure would be silently dropped. runSync is
 * idempotent, so redeliveries and overlapping deliveries converge on the same
 * state.
 *
 * Env vars required on Vercel:
 *   SHOPIFY_STORE_DOMAIN   worldofasaya.myshopify.com
 *   SHOPIFY_CLIENT_SECRET  app client secret — HMAC key for webhook signatures
 *   SHOPIFY_ADMIN_TOKEN    app Admin API token (client-credentials grant is
 *                          not permitted for this store's org, so the token
 *                          must be provided)
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import { runSync } from '../../scripts/offers.mjs';

export async function POST(request) {
  const rawBody = await request.text();

  const secret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!secret) {
    console.error('[webhook] SHOPIFY_CLIENT_SECRET is not set');
    return new Response('Server misconfigured', { status: 500 });
  }

  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  const given = Buffer.from(request.headers.get('x-shopify-hmac-sha256') || '', 'base64');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    console.error('[webhook] HMAC verification failed');
    return new Response('Unauthorized', { status: 401 });
  }

  const topic = request.headers.get('x-shopify-topic');
  const shop = request.headers.get('x-shopify-shop-domain');
  // No shop-domain check: the HMAC already proves Shopify signed this with OUR
  // app's secret, and Shopify reports the canonical domain (b1d470.myshopify.com),
  // not the worldofasaya alias — equality against SHOPIFY_STORE_DOMAIN rejected
  // genuine deliveries. runSync always targets SHOPIFY_STORE_DOMAIN regardless
  // of the sender, so any authenticated delivery just re-syncs idempotently.
  console.log(`[webhook] ${topic} from ${shop}`);

  try {
    const summary = await runSync();
    console.log(`[webhook] sync complete: ${JSON.stringify(summary)}`);
    return Response.json({ ok: true, ...summary });
  } catch (error) {
    console.error(`[webhook] sync failed: ${error.message}`);
    return new Response('Sync failed', { status: 500 }); // 500 => Shopify retries
  }
}
