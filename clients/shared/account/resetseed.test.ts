import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pqKeys } from '../../sdk/src/pqbinding.ts';
import { finishReset } from './reset.ts';
import { forgetResetSeed, loadResetSeed, seedForReset, seedItemName, sealSeed, storeResetSeed, unsealSeed } from './resetseed.ts';

const ID = '0123456789abcdef0123456789abcdef';
const key = () => new Uint8Array(32).fill(7);
const seed = () => new Uint8Array(32).fill(9);

function memory() {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, removeItem: (k: string) => { m.delete(k); } };
}

test('a sealed seed opens again under the same key and reset id', () => {
  assert.deepEqual(unsealSeed(sealSeed(seed(), key(), ID), key(), ID), seed());
});

test('another key, another reset id, or a tampered blob opens nothing', () => {
  const blob = sealSeed(seed(), key(), ID);
  assert.equal(unsealSeed(blob, new Uint8Array(32).fill(8), ID), null);
  assert.equal(unsealSeed(blob, key(), 'f'.repeat(32)), null);
  const raw = Uint8Array.from(atob(blob.slice(3)), (c) => c.charCodeAt(0));
  raw[raw.length - 1]! ^= 1;
  assert.equal(unsealSeed('v1.' + btoa(String.fromCharCode(...raw)), key(), ID), null);
  assert.equal(unsealSeed('v2.' + blob.slice(3), key(), ID), null);
  assert.equal(unsealSeed('v1.!!!', key(), ID), null);
  assert.equal(unsealSeed('v1.', key(), ID), null);
});

test('store, load and forget go through the storage under the reset\'s own name', () => {
  const s = memory();
  assert.equal(loadResetSeed(s, ID, key()), null);
  assert.equal(storeResetSeed(s, ID, key(), seed()), true);
  assert.deepEqual([...s.m.keys()], [`yamale.reset.pqseed.${ID}`]);
  assert.equal(seedItemName(ID), `yamale.reset.pqseed.${ID}`);
  assert.deepEqual(loadResetSeed(s, ID, key()), seed());
  forgetResetSeed(s, ID);
  assert.equal(s.m.size, 0);
  assert.equal(loadResetSeed(s, ID, key()), null);
});

test('a stored blob that does not open is replaced by a new seed', () => {
  const s = memory();
  s.setItem(seedItemName(ID), 'garbage');
  const got = seedForReset(s, ID, key());
  assert.equal(got.length, 32);
  assert.deepEqual(loadResetSeed(s, ID, key()), got);
});

test('a second finish with fresh state but the same storage claims the same binding', async () => {
  const s = memory();
  const claims: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (url.endsWith('/v1/pq/binding')) {
      claims.push(JSON.parse(String(init.body)).mldsa65_public_key);
      return new Response('{}', { status: claims.length === 1 ? 500 : 200 });
    }
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  const services = { custodianUrl: 'http://custodian', recoveryUrl: 'http://recovery' };
  const reset = { email: 'a@b.c', id: ID, readyAt: 0 };
  const tickets = { custodian: 'tc', recovery: 'tr' };
  const attempt = async () => {
    const seed1 = seedForReset(s, reset.id, key());
    return finishReset(services, reset, key(), tickets, 'the new long password', { chainId: 'yamale-devnet-2', seed: seed1, fetchImpl });
  };
  assert.equal((await attempt()).ok, false);
  assert.equal((await attempt()).ok, true);
  assert.equal(claims.length, 2);
  assert.equal(claims[0], claims[1]);
  assert.equal(claims[0], btoa(String.fromCharCode(...pqKeys(loadResetSeed(s, ID, key())!).mldsaPublicKey)));
});
