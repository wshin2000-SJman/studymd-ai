import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify, createPublicKey } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { signIndex, rawPublicKeyB64, PUBLIC_KEY_B64, stampIndex } from './sign-index.mjs';

// A throwaway key made for each test; the real signing key is never needed here.
const throwaway = () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  return privateKey.export({ type: 'pkcs8', format: 'pem' });
};
const script = join(dirname(fileURLToPath(import.meta.url)), 'sign-index.mjs');

const newIndex = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sign-'));
  const index = join(dir, 'plugins-index.json');
  writeFileSync(index, '{"plugins":[]}\n');
  return index;
};

// Only PATH and the given variables reach the child process.
const run = (args, vars) =>
  spawnSync(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, ...vars }, encoding: 'utf8' });

test('the signature is base64 of 64 bytes and verifies over the exact bytes', () => {
  const pem = throwaway();
  const data = Buffer.from('{"plugins":[]}\n');
  const sig = signIndex(data, pem);
  const raw = Buffer.from(sig, 'base64');
  assert.equal(raw.length, 64);
  assert.ok(verify(null, data, createPublicKey(pem), raw));
  assert.ok(!verify(null, Buffer.from('{"plugins":[] }\n'), createPublicKey(pem), raw));
});

test('the raw public key is 32 bytes and the built-in one is too', () => {
  assert.equal(Buffer.from(rawPublicKeyB64(throwaway()), 'base64').length, 32);
  assert.equal(Buffer.from(PUBLIC_KEY_B64, 'base64').length, 32);
});

test('CLI writes <index>.sig with the key from the environment and never prints the key', () => {
  const index = newIndex();
  const pem = throwaway();
  const r = run([index], { PLUGIN_INDEX_SIGNING_KEY: pem, PLUGIN_INDEX_PUBKEY: rawPublicKeyB64(pem) });
  assert.equal(r.status, 0, r.stderr);
  const sig = readFileSync(index + '.sig', 'utf8');
  assert.match(sig, /^[A-Za-z0-9+/]{86}==\n$/);
  assert.ok(verify(null, readFileSync(index), createPublicKey(pem), Buffer.from(sig.trim(), 'base64')));
  const body = pem.split('\n')[1];
  assert.ok(!r.stdout.includes(body) && !r.stderr.includes(body));
});

test('CLI fails loudly without the key', () => {
  const index = newIndex();
  const r = run([index], {});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /PLUGIN_INDEX_SIGNING_KEY/);
  assert.ok(!existsSync(index + '.sig'));
});

test('CLI refuses a key that is not the one built into the app', () => {
  const index = newIndex();
  const pem = throwaway();
  const r = run([index], { PLUGIN_INDEX_SIGNING_KEY: pem });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does not match/);
  assert.ok(!existsSync(index + '.sig'));
  assert.ok(!r.stderr.includes(pem.split('\n')[1]));
});

test('CLI refuses a value that is not a key, without printing it', () => {
  const index = newIndex();
  const r = run([index], { PLUGIN_INDEX_SIGNING_KEY: 'not a key' });
  assert.notEqual(r.status, 0);
  assert.ok(!r.stderr.includes('not a key'));
  assert.ok(!existsSync(index + '.sig'));
});

test('stampIndex sets generated_at and keeps every plugin and other field', () => {
  const now = new Date('2027-01-02T03:04:05.678Z');
  const out = stampIndex('{"plugins":[{"id":"a","version":"1"}],"extra":1,"generated_at":"2020-01-01T00:00:00Z"}', now);
  assert.ok(out.endsWith('\n'));
  const parsed = JSON.parse(out);
  assert.equal(parsed.generated_at, '2027-01-02T03:04:05.678Z');
  assert.deepEqual(parsed.plugins, [{ id: 'a', version: '1' }]);
  assert.equal(parsed.extra, 1);
  assert.throws(() => stampIndex('not json', now));
  assert.throws(() => stampIndex('{"plugins":5}', now), /plugins/);
});

test('CLI stamps generated_at (now) into the list before signing it', () => {
  const index = newIndex();
  const pem = throwaway();
  const before = Date.now();
  const r = run([index], { PLUGIN_INDEX_SIGNING_KEY: pem, PLUGIN_INDEX_PUBKEY: rawPublicKeyB64(pem) });
  assert.equal(r.status, 0, r.stderr);
  const bytes = readFileSync(index);
  const at = Date.parse(JSON.parse(bytes.toString('utf8')).generated_at);
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, `generated_at ${at}`);
  const sig = readFileSync(index + '.sig', 'utf8');
  assert.ok(verify(null, bytes, createPublicKey(pem), Buffer.from(sig.trim(), 'base64')));
});

test('CLI leaves the list untouched when the key is wrong', () => {
  const index = newIndex();
  const r = run([index], { PLUGIN_INDEX_SIGNING_KEY: throwaway() });
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(index, 'utf8'), '{"plugins":[]}\n');
});
