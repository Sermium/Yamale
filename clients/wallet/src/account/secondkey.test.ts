import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../../sdk/src/accountsecret.ts';
import { signBinding } from '../../../sdk/src/pqbinding.ts';
import { adoptKey, readAccount, type KeyStore } from '../../../shared/account/device.ts';
import { handoffUrl, readHandoffRequest, sealForApp } from '../../../shared/account/handoff.ts';
import { forgetSeed, keepsKeyOf, keepSeed, openSeed, readArrival, seedFrom } from './secondkey.ts';

const fill = (b: number) => new Uint8Array(32).fill(b);
const KEY = fill(0x11);
const SEED = fill(0x22);
const binding = signBinding(KEY, SEED, { deterministic: true });
const WALLET = 'https://wallet.yamaletech.com';
const ACCOUNT_PASSWORD = 'the account password';

function memory(): KeyStore & { kept: Map<string, string> } {
  const kept = new Map<string, string>();
  return { kept, getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); }, removeItem: (k) => { kept.delete(k); } };
}

/** The whole trip: the Wallet asks, the accounts page seals what it holds, the Wallet opens it. */
async function arrive(secret: Uint8Array, openKey: Uint8Array | null) {
  const session = memory();
  const url = new URL(handoffUrl(`${WALLET}/wallet/account`, session));
  const request = readHandoffRequest(url.search);
  assert.ok(request && request !== 'invalid');
  const there = memory();
  await adoptKey(secret, 'a@b.c', ACCOUNT_PASSWORD, there);
  const fragment = sealForApp(readAccount(there)!, request.appKey, request.origin, request.state, undefined, openKey);
  return readArrival(`#${fragment}`, WALLET, session);
}

test('the seed arrives sealed and opens with the account password', async () => {
  const { outcome, arrival } = await arrive(secretV2(KEY, SEED), null);
  assert.equal(outcome, 'imported');
  assert.deepEqual(await seedFrom(arrival!, binding, 'another password'), { refused: 'password' });
  assert.deepEqual(await seedFrom(arrival!, binding, ACCOUNT_PASSWORD), { seed: SEED });
});

test('just signed in there, no second password is asked', async () => {
  const { arrival } = await arrive(secretV2(KEY, SEED), secretV2(KEY, SEED));
  assert.deepEqual({ opened: arrival!.opened, seed: arrival!.seed }, { opened: true, seed: SEED });
  assert.ok(!JSON.stringify(arrival).includes('key'), 'and the classic key does not wait with it');
  assert.deepEqual(await seedFrom(arrival!, binding, ''), { seed: SEED });
});

test('only the key the chain knows for this very account is taken', async () => {
  const refused = async (secret: Uint8Array) => seedFrom((await arrive(secret, secret)).arrival!, binding, '');
  assert.deepEqual(await refused(secretV2(fill(0x33), SEED)), { refused: 'other-account' });
  assert.deepEqual(await refused(KEY), { refused: 'no-key' });
  assert.deepEqual(await refused(secretV2(KEY, fill(0x44))), { refused: 'other-key' });
});

test('a box this tab did not ask for is not opened', () => {
  assert.deepEqual(readArrival(`#yamale-handoff=AAAA&state=${'0'.repeat(32)}`, WALLET, memory()), { outcome: 'failed', arrival: null });
});

test('the seed is kept under the Wallet password, for one account and one key', async () => {
  const store = memory();
  assert.equal(await openSeed(binding.address, 'pw', store), null);
  await keepSeed(binding, SEED, 'the wallet password', store);
  assert.equal(keepsKeyOf(binding, store), true);
  assert.deepEqual(await openSeed(binding.address, 'the wallet password', store), SEED);
  assert.equal(await openSeed(binding.address, 'wrong', store), null);
  assert.equal(await openSeed('yml1other', 'the wallet password', store), null);
  assert.equal(keepsKeyOf(signBinding(KEY, fill(0x44), { deterministic: true }), store), false, 'the chain has another key now');
  assert.ok(![...store.kept.values()].join().includes(Buffer.from(SEED).toString('base64url')));
  forgetSeed(store);
  assert.equal(keepsKeyOf(binding, store), false);
});
