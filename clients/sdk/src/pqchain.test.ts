import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { toHex } from './jewel.ts';
import { signBinding } from './pqbinding.ts';
import { BIND_PQ_GAS, bindMessage, readChainBinding } from './pqchain.ts';
import { chainRegistry } from './registry.ts';

const FILE = fileURLToPath(new URL('../../../testdata/vectors/pq-bind-message.json', import.meta.url));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const registry = chainRegistry();

function built() {
  const binding = signBinding(fill(32, 0x11), fill(32, 0x22), { deterministic: true });
  const msg = bindMessage(binding, binding.address);
  return {
    note: 'Written by clients/sdk/src/pqchain.test.ts with YAMALE_WRITE_VECTORS=1. Read by x/alias/types/pq_binding_vectors_test.go (the encoded MsgBindPQKeys decodes in Go and its binding verifies); regenerate deliberately or both suites go red.',
    address: binding.address,
    type_url: msg.typeUrl,
    value_hex: toHex(registry.encode(msg as never)),
  };
}

test('the encoded MsgBindPQKeys is what Go decodes and verifies', () => {
  const b = built();
  if (process.env.YAMALE_WRITE_VECTORS === '1') writeFileSync(FILE, JSON.stringify(b, null, 2) + '\n');
  assert.deepEqual(JSON.parse(readFileSync(FILE, 'utf8')), b);
  assert.equal(b.type_url, '/blockchain.alias.v1.MsgBindPQKeys');
});

test('bindMessage round-trips through the registry with every field', () => {
  const binding = signBinding(fill(32, 0x11), fill(32, 0x22), { deterministic: true });
  const msg = bindMessage(binding, binding.address);
  const back = registry.decode({ typeUrl: msg.typeUrl, value: registry.encode(msg as never) }) as any;
  assert.equal(back.signer, binding.address);
  assert.equal(back.xwingPublicKey.length, 1216);
  assert.equal(back.mldsa65PublicKey.length, 1952);
  assert.equal(back.mldsa65Signature.length, 3309);
  assert.equal(back.secp256k1PublicKey.length, 33);
  assert.equal(back.secp256k1Signature.length, 64);
  assert.throws(() => bindMessage(binding, 'yml1someoneelse'));
  assert.ok(BIND_PQ_GAS > 400_000);
});

test('readChainBinding parses the chain answer, and null on 404', async () => {
  const binding = signBinding(fill(32, 0x11), fill(32, 0x22), { deterministic: true });
  let asked = '';
  const ok = (async (u: string) => {
    asked = u;
    return new Response(JSON.stringify({ binding: { ...binding, bound_height: '123' } }), { status: 200 });
  }) as unknown as typeof fetch;
  assert.deepEqual(await readChainBinding('http://node:1317/', binding.address, ok), binding);
  assert.equal(asked, `http://node:1317/yamale/blockchain/alias/v1/pq_binding/${binding.address}`);
  const none = (async () => new Response('{"code":5}', { status: 404 })) as unknown as typeof fetch;
  assert.equal(await readChainBinding('http://node:1317', binding.address, none), null);
  const down = (async () => new Response('x', { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(readChainBinding('http://node:1317', binding.address, down));
});
