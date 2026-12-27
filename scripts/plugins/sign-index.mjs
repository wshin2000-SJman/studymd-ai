// Signs plugins-index.json with ed25519 so the app can trust it (see rust-server/src/plugins.rs).
// CLI: node scripts/plugins/sign-index.mjs <plugins-index.json>
//   reads the private key (PEM pkcs8) from the environment variable PLUGIN_INDEX_SIGNING_KEY,
//   sets "generated_at" (now, RFC 3339) in the list, rewrites it, and
//   writes <plugins-index.json>.sig = base64 of the 64-byte signature over the exact file bytes.
// The app refuses a list whose generated_at is older than 180 days or more than a day ahead
// (rust-server/src/plugins.rs check_index_fresh), so an old signed list cannot be replayed.
// The key must match the public key built into the app (PUBLIC_KEY_B64, or PLUGIN_INDEX_PUBKEY for
// tests); otherwise nothing is written. The key itself is never printed.
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Same value as INDEX_PUBLIC_KEY_B64 in rust-server/src/plugins.rs. */
export const PUBLIC_KEY_B64 = 'zdH+O29kW0zF3DPnjjYKxec630n7P6OmRvJGMZ82aX0=';

/** Base64 of the ed25519 signature over `data` (a Buffer). */
export function signIndex(data, pem) {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('the key is not ed25519');
  return sign(null, data, key).toString('base64');
}

/** The list text with "generated_at" set to `now` (other fields and every plugin kept). */
export function stampIndex(text, now = new Date()) {
  const index = JSON.parse(text);
  if (!index || typeof index !== 'object' || Array.isArray(index) || !Array.isArray(index.plugins ?? [])) {
    throw new Error('the list must be an object with a plugins array');
  }
  const { generated_at: _old, ...rest } = index;
  return JSON.stringify({ generated_at: now.toISOString(), ...rest }, null, 2) + '\n';
}

/** The raw 32-byte public key (base64) of a private key PEM. */
export function rawPublicKeyB64(pem) {
  const der = createPublicKey(pem).export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32).toString('base64');
}

function fail(msg) {
  console.error(`sign-index: ${msg}`);
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [indexPath] = process.argv.slice(2);
  if (!indexPath) fail('usage: sign-index.mjs <plugins-index.json>');
  const vars = process.env;
  const pem = vars.PLUGIN_INDEX_SIGNING_KEY;
  if (!pem || !pem.trim()) fail('PLUGIN_INDEX_SIGNING_KEY is not set; add the secret before releasing a plugin');
  const expected = vars.PLUGIN_INDEX_PUBKEY || PUBLIC_KEY_B64;
  let sig;
  let pub;
  let data;
  try {
    pub = rawPublicKeyB64(pem);
    data = Buffer.from(stampIndex(readFileSync(indexPath, 'utf8')), 'utf8');
    sig = signIndex(data, pem);
    if (!verify(null, data, createPublicKey(pem), Buffer.from(sig, 'base64'))) throw new Error('self-check failed');
  } catch (e) {
    // Never print the error object itself: it could quote the key.
    fail(`could not sign (${e && e.code ? e.code : 'bad key or file'})`);
  }
  if (pub !== expected) fail(`the signing key does not match the public key built into the app (${expected})`);
  writeFileSync(indexPath, data);
  writeFileSync(`${indexPath}.sig`, sig + '\n');
  console.log(`signed ${indexPath} -> ${indexPath}.sig`);
}
