import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { publicKeyFromRust, verifyIndex } from './verify-index.mjs';
import { PUBLIC_KEY_B64, rawPublicKeyB64, signIndex } from './sign-index.mjs';

function throwawayKey() {
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
}

test('a signature made by sign-index verifies; another key or other bytes do not', () => {
  const pem = throwawayKey();
  const data = Buffer.from('{"plugins":[]}\n');
  const sig = signIndex(data, pem) + '\n';
  const pub = rawPublicKeyB64(pem);
  assert.equal(verifyIndex(data, sig, pub), true);
  assert.equal(verifyIndex(Buffer.from('{"plugins":[1]}\n'), sig, pub), false);
  assert.equal(verifyIndex(data, sig, rawPublicKeyB64(throwawayKey())), false);
  assert.equal(verifyIndex(data, 'not a signature', pub), false);
});

test('the public key is read from the Rust source and matches the signing script', () => {
  const src = readFileSync(new URL('../../rust-server/src/plugins.rs', import.meta.url), 'utf8');
  assert.equal(publicKeyFromRust(src), PUBLIC_KEY_B64);
  assert.equal(publicKeyFromRust('nothing here'), null);
});
