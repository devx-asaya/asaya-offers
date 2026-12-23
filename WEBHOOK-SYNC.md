# Automatic offers sync (metaobject webhooks → Vercel)

Editing a **Bundle offer** or **Bundle offer tier** metaobject in Admin does not
reach the discount function by itself — the function reads a flattened JSON
copy from the discount's `bundle-offers.function-configuration` metafield.
This setup re-runs that sync automatically on every metaobject save:

```
Admin save (bundle_offer / bundle_offer_tier)
  → Shopify webhook  metaobjects/create|update|delete  (filter: type:…)
  → POST https://<vercel-app>/api/webhooks/metaobjects   (HMAC-verified)
  → runSync()  — same code as `node scripts/offers.mjs sync`
  → discount metafield updated  +  code-stacking toggle re-applied
```

Still **live without any sync** (unchanged): `custom.sale_cart_enabled`,
`custom.sale_code_stacking`, collection membership, `custom.bundle_excluded`.

## Pieces

| File | Role |
|---|---|
| `scripts/offers.mjs` | exports `runSync()`; CLI `sync` calls the same function |
| `api/webhooks/metaobjects.mjs` | Vercel endpoint: raw body → HMAC check → `runSync()` |
| `scripts/offers.mjs register-webhooks` | registers the 9 subscriptions (3 topics × 3 types, includes `bundle_offer_app`) via `webhookSubscriptionCreate` with `filter: "type:bundle_offer"` / `"type:bundle_offer_tier"` |

Notes:
- HMAC = base64 HMAC-SHA256 of the **raw** request body with the app client
  secret, compared with `timingSafeEqual`. Mismatch → 401. This is the sole
  auth — don't add a shop-domain check: Shopify's `X-Shopify-Shop-Domain` is
  the canonical domain (`b1d470.myshopify.com`), not the `worldofasaya` alias.
- Handler answers **after** the sync (no `waitUntil`): failure → 500 → Shopify
  retries automatically. `runSync` is idempotent, so retries/overlaps are safe.
- A save that touches several fields can fire more than one webhook; each run
  writes the same final state, so duplicates are harmless (just extra calls).
- The `read_metaobjects` scope is already in `shopify.app.toml` **and already
  granted** on the store — no re-install or re-auth needed.

## Environment variables

On **Vercel** (Project → Settings → Environment Variables, Production):

| Var | Value | Used for |
|---|---|---|
| `SHOPIFY_STORE_DOMAIN` | `worldofasaya.myshopify.com` | Admin API host for runSync |
| `SHOPIFY_CLIENT_SECRET` | app client secret (`shpss_…`) | webhook HMAC verification |
| `SHOPIFY_ADMIN_TOKEN` | app Admin API token (`shpca_…`, from `scripts/get-token.mjs`) | Admin API auth — required; client-credentials grant is not permitted for this store's org |

Locally (already in `.env`): the same three, plus `WEBHOOK_ENDPOINT_URL` for
the registration step below.

## Deploy checklist (in order)

1. **Deploy to Vercel** from this repo root (`vercel --prod`, or connect the
   Git repo in the Vercel dashboard). No `vercel.json` needed — `api/` is
   auto-detected; the endpoint is `/api/webhooks/metaobjects`.
2. **Set the three env vars** above in the Vercel project (Production scope),
   then redeploy so they take effect.
3. **Negative test** — endpoint rejects unsigned calls:
   `curl -s -o /dev/null -w '%{http_code}' -X POST https://<vercel-app>/api/webhooks/metaobjects -d '{}'`
   → must print `401`.
4. **Register the webhooks** (one-time, from this repo):
   ```sh
   WEBHOOK_ENDPOINT_URL=https://<vercel-app>/api/webhooks/metaobjects \
     node scripts/offers.mjs register-webhooks
   ```
   Expect six `+` lines (create/update/delete × bundle_offer/bundle_offer_tier).
   Safe to re-run: existing subscriptions are kept, URLs updated if changed.
5. **End-to-end test** — edit any field of the *Bundle offer* metaobject in
   Admin (e.g. tweak `gift_message`), save, then check:
   - Vercel logs show `metaobjects/update` + `sync complete`;
   - `node scripts/offers.mjs sync --dry-run` output matches what the webhook
     wrote (or just verify the change is live in the cart with `?bundle_test=1`).
6. Revert the test edit (webhook syncs it back automatically — that *is* the
   feature).

After this, `node scripts/offers.mjs sync` is only a manual fallback.

## Troubleshooting

- **401 in Vercel logs on real saves** → `SHOPIFY_CLIENT_SECRET` doesn't match
  the app that owns the subscriptions (they must be created with this app's
  token, and signed with this app's secret).
- **Webhook fires but nothing changes** → check the log for `sync failed`;
  most likely `SHOPIFY_ADMIN_TOKEN` missing/expired on Vercel. Shopify keeps
  retrying for ~48h, so fixing the env var usually self-heals.
- **Subscriptions listed nowhere in Admin** → API-created subscriptions are
  app-owned and don't appear under Settings → Notifications; inspect them with
  the `webhookSubscriptions` query or re-run `register-webhooks`.
