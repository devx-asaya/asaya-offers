#!/usr/bin/env node
/**
 * One-time OAuth (authorization code grant) to obtain a permanent Admin API
 * token for this app on the store. Use when the store is NOT in the same
 * organization as the app (client-credentials grant not permitted).
 *
 *   node scripts/get-token.mjs
 *
 * Prints an authorize URL — open it in a browser where you're logged in to
 * the store admin, approve, and the token is saved to .env as
 * SHOPIFY_ADMIN_TOKEN automatically.
 *
 * Requires "http://localhost:3456/callback" in shopify.app.toml
 * [auth].redirect_urls, deployed via `shopify app deploy`.
 */

import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const PORT = 3456;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;
const SCOPES = 'write_discounts,read_products,read_metaobjects';

const envPath = join(dirname(dirname(fileURLToPath(import.meta.url))), '.env');
loadDotEnv(envPath);

const store = requireEnv('SHOPIFY_STORE_DOMAIN');
const clientId = requireEnv('SHOPIFY_CLIENT_ID');
const clientSecret = requireEnv('SHOPIFY_CLIENT_SECRET');
const state = randomBytes(16).toString('hex');

const authorizeUrl =
  `https://${store}/admin/oauth/authorize` +
  `?client_id=${clientId}` +
  `&scope=${encodeURIComponent(SCOPES)}` +
  `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
  `&state=${state}`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname !== '/callback') {
    res.writeHead(404).end();
    return;
  }
  try {
    if (url.searchParams.get('state') !== state) {
      throw new Error('State mismatch — restart the script and use the freshly printed URL.');
    }
    const code = url.searchParams.get('code');
    if (!code) throw new Error(`No code in callback: ${url.search}`);

    const response = await fetch(`https://${store}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    });
    if (!response.ok) {
      throw new Error(`Token exchange failed (${response.status}): ${await response.text()}`);
    }
    const payload = await response.json();
    saveToken(payload.access_token);

    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h2>Token saved to .env — you can close this tab.</h2>');
    console.log(`\nAccess token saved to .env as SHOPIFY_ADMIN_TOKEN (scopes: ${payload.scope}).`);
    console.log('You can now run: node scripts/offers.mjs setup');
    setTimeout(() => process.exit(0), 100);
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end(`Error: ${error.message}`);
    console.error(`\nError: ${error.message}`);
    setTimeout(() => process.exit(1), 100);
  }
});

server.listen(PORT, () => {
  console.log('Open this URL in a browser where you are logged in to the store admin:\n');
  console.log(authorizeUrl);
  console.log('\nWaiting for the callback on ' + REDIRECT_URI + ' ...');
});

function saveToken(token) {
  let content = readFileSync(envPath, 'utf8');
  if (/^#?\s*SHOPIFY_ADMIN_TOKEN=.*$/m.test(content)) {
    content = content.replace(/^#?\s*SHOPIFY_ADMIN_TOKEN=.*$/m, `SHOPIFY_ADMIN_TOKEN=${token}`);
  } else {
    content += `\nSHOPIFY_ADMIN_TOKEN=${token}\n`;
  }
  writeFileSync(envPath, content);
}

function loadDotEnv(path) {
  let content;
  try {
    content = readFileSync(path, 'utf8');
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
  if (!value) {
    console.error(`Missing required env var ${name} (set it in .env).`);
    process.exit(1);
  }
  return value;
}
