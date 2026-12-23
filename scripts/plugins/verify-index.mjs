// Checks that plugins-index.json carries a signature the app accepts (see rust-server/src/plugins.rs).
// CLI: node scripts/plugins/verify-index.mjs <plugins-index.json> <plugins-index.json.sig> [plugins.rs]
//   reads the public key built into the app (INDEX_PUBLIC_KEY_B64 in rust-server/src/plugins.rs) and
//   exits 1 unless the .sig is a valid ed25519 signature over the exact index bytes.
// Used by the app release (release.yml) so an app that refuses unsigned lists never ships before a
// signed list exists, and by plugins.yml after signing. Needs no secret.
import { createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** SPKI DER header of a raw 32-byte ed25519 public key. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** The public key constant from the Rust source, or null. */
export function publicKeyFromRust(source) {
  const m = /INDEX_PUBLIC_KEY_B64:\s*&str\s*=\s*"([A-Za-z0-9+/=]+)"/.exec(source);
  return m ? m[1] : null;
}

/** True when `sigText` (base64, as in the .sig file) signs `data` for `publicKeyB64`. */
export function verifyIndex(data, sigText, publicKeyB64) {
  const raw = Buffer.from(publicKeyB64, 'base64');
  const sig = Buffer.from(String(sigText).trim(), 'base64');
  if (raw.length !== 32 || sig.length !== 64) return false;
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  return verify(null, data, key, sig);
}

function fail(msg) {
  console.error(`verify-index: ${msg}`);
  process.exit(1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const [indexPath, sigPath, rustPath = resolve(here, '../../rust-server/src/plugins.rs')] = process.argv.slice(2);
  if (!indexPath || !sigPath) fail('usage: verify-index.mjs <plugins-index.json> <plugins-index.json.sig> [plugins.rs]');
  const pub = publicKeyFromRust(readFileSync(rustPath, 'utf8'));
  if (!pub) fail(`INDEX_PUBLIC_KEY_B64 not found in ${rustPath}`);
  let ok = false;
  try {
    ok = verifyIndex(readFileSync(indexPath), readFileSync(sigPath, 'utf8'), pub);
  } catch (e) {
    fail(`could not check (${e && e.code ? e.code : 'unreadable file'})`);
  }
  if (!ok) fail(`${sigPath} is not a valid signature of ${indexPath} for the app's key (${pub})`);
  console.log(`ok: ${indexPath} is signed with the app's key`);
}
