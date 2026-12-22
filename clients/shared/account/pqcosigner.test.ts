import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { signBinding, type Binding } from '../../sdk/src/pqbinding.ts';
import { NoPqSeed } from '../../sdk/src/pqsign.ts';
import { pqCosigner, type WithSecret } from './pqcosigner.ts';

const fill = (b: number) => new Uint8Array(32).fill(b);
const KEY = fill(0x11);
const binding = signBinding(KEY, fill(0x22), { deterministic: true });
const holding = (secret: Uint8Array): WithSecret => async (use) => use(secret);
const chain = (value: Binding | null) => async () => ({ ok: true as const, height: 1, value });

test('signs twice only with the seed the account bound', async () => {
  const ready = (secret: WithSecret, bound: Binding | null) => pqCosigner(secret, chain(bound)).ready(binding.address);
  assert.equal(await ready(holding(secretV2(KEY, fill(0x22))), binding), true);
  assert.equal(await ready(holding(secretV2(KEY, fill(0x33))), binding), false, 'another seed');
  assert.equal(await ready(holding(KEY), binding), false, 'a key without a seed');
  assert.equal(await ready(async () => { throw new NoPqSeed(); }, binding), false, 'a phrase account');
  assert.equal(await ready(holding(secretV2(KEY, fill(0x22))), null), false, 'nothing bound');
});

test('a node that does not answer is not an account with nothing bound', async () => {
  const c = pqCosigner(holding(secretV2(KEY, fill(0x22))), async () => ({ ok: false, reason: 'unreachable', detail: 'http 502' }));
  await assert.rejects(c.ready(binding.address), /network request failed/);
});

test('keys being bound right now are waited for', async () => {
  let bound: Binding | null = null;
  const secret = secretV2(KEY, fill(0x22));
  const c = pqCosigner(async (use) => { bound = binding; return use(secret); }, async () => ({ ok: true, height: 1, value: bound }));
  assert.equal(await c.ready(binding.address), true);
});

test('a locked app says so rather than sending with one signature', async () => {
  const c = pqCosigner(async () => { throw new Error('locked'); }, chain(binding));
  await assert.rejects(c.ready(binding.address), /locked/);
});
