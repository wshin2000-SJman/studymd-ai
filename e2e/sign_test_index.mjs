// Browser checks only: signs local plugin indexes with a throwaway ed25519 key, the way CI signs
// the real one (scripts/plugins/sign-index.mjs), so a debug app started with
// MTL_PLUGIN_INDEX_URL + MTL_PLUGIN_INDEX_PUBKEY=<keydir>/public.b64 trusts them.
// Usage: node e2e/sign_test_index.mjs <keydir> <plugins-index.json>...
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { rawPublicKeyB64, signIndex, stampIndex } from '../scripts/plugins/sign-index.mjs';

const [keyDir, ...indexes] = process.argv.slice(2);
if (!keyDir || indexes.length === 0) {
  console.error('usage: sign_test_index.mjs <keydir> <plugins-index.json>...');
  process.exit(2);
}
mkdirSync(keyDir, { recursive: true });
const keyFile = join(keyDir, 'test-key.pem');
if (!existsSync(keyFile)) {
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
}
const pem = readFileSync(keyFile, 'utf8');
writeFileSync(join(keyDir, 'public.b64'), rawPublicKeyB64(pem) + '\n');
for (const index of indexes) {
  const data = Buffer.from(stampIndex(readFileSync(index, 'utf8')), 'utf8');
  writeFileSync(index, data);
  writeFileSync(`${index}.sig`, signIndex(data, pem) + '\n');
}
