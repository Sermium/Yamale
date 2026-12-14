import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DirectSecp256k1Wallet } from '@cosmjs/proto-signing';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { NoPqSeed } from '../../sdk/src/pqsign.ts';
import { Signer } from './account.ts';

const profile = { name: 'n', email: 'e@example.org' };
const key = () => Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const seed = (n: number) => new Uint8Array(32).fill(n);

async function signerWith(secret: Uint8Array | null, opening: Promise<Uint8Array | null> | null = null): Promise<Signer> {
  const k = key();
  return new Signer(profile, await DirectSecp256k1Wallet.fromKey(k, 'yml'), k, secret, opening);
}

test('a version 2 secret signs the request with both keys', async () => {
  const h = await (await signerWith(secretV2(key(), seed(7)))).apiHeaders('requests-read', 'addr');
  assert.ok(h['X-Yamale-PQ-Signature']);
});

test('a version 1 secret, or a phrase account, has no seed and is refused', async () => {
  await assert.rejects((await signerWith(key())).apiHeaders('requests-read', 'a'), NoPqSeed);
  await assert.rejects((await signerWith(null)).apiHeaders('requests-read', 'a'), NoPqSeed);
});

test('a request waits for the first open and signs with the secret it produced', async () => {
  let done!: (s: Uint8Array) => void;
  const opening = new Promise<Uint8Array | null>((r) => { done = r; });
  const signer = await signerWith(key(), opening);
  const pending = signer.apiHeaders('requests-read', 'a');
  done(secretV2(key(), seed(9)));
  assert.ok((await pending)['X-Yamale-PQ-Signature']);
});

test('a failed first open leaves the secret as it was', async () => {
  const signer = await signerWith(secretV2(key(), seed(3)), Promise.resolve(null));
  assert.ok((await signer.apiHeaders('requests-read', 'a'))['X-Yamale-PQ-Signature']);
});

test('withSecret waits for the first open and then signs with the version 2 secret', async () => {
  let done!: (s: Uint8Array) => void;
  const signer = await signerWith(key(), new Promise<Uint8Array | null>((r) => { done = r; }));
  const v2 = secretV2(key(), seed(5));
  let seen: Uint8Array | null = null;
  const call = signer.withSecret((s) => { seen = s.slice(); return 'ok'; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen, null); // still waiting
  done(v2.slice());
  assert.equal(await call, 'ok');
  assert.deepEqual(seen, v2);
});

test('dispose zeroes the secret and signing stops', async () => {
  const signer = await signerWith(secretV2(key(), seed(2)));
  signer.dispose();
  await assert.rejects(signer.withSecret(() => 1), NoPqSeed);
});

test('a stalled first open holds withSecret only until the wait runs out, then the held secret signs', async () => {
  const never = new Promise<Uint8Array | null>(() => { /* never settles */ });
  const k = key();
  const signer = new Signer(profile, await DirectSecp256k1Wallet.fromKey(k, 'yml'), k, secretV2(key(), seed(4)), never, 50);
  const started = Date.now();
  assert.equal(await signer.withSecret((s) => s.length), 65);
  assert.ok(Date.now() - started < 2_000, 'not held past the wait');
  // A version 1 secret held when the wait runs out gets the usual refusal when it signs.
  const k1 = key();
  const v1 = new Signer(profile, await DirectSecp256k1Wallet.fromKey(k1, 'yml'), k1, key(), never, 50);
  await assert.rejects(v1.apiHeaders('requests-read', 'a'), NoPqSeed);
});
