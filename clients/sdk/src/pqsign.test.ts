import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { secretV2 } from './accountsecret.ts';
import { fromHex, toHex } from './jewel.ts';
import { pqKeys } from './pqbinding.ts';
import { CUSTODIAN_CONTEXT, NoPqSeed, pqSign, REQUEST_CONTEXT } from './pqsign.ts';
import { traceabilitySignBytes } from './traceabilityauth.ts';

const FILE = fileURLToPath(new URL('../../../testdata/vectors/pq-requests.json', import.meta.url));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const utf8 = new TextEncoder();

interface Vector { seed_hex: string; mldsa65_public_key_hex: string; context: string; message_hex: string; signature_hex: string }
interface Vectors { note: string; requests: Vector[] }

function vector(seed: Uint8Array, context: string, msg: Uint8Array): Vector {
  const secret = secretV2(fill(32, 0x11), seed);
  return {
    seed_hex: toHex(seed), mldsa65_public_key_hex: toHex(pqKeys(seed).mldsaPublicKey), context,
    message_hex: toHex(msg), signature_hex: toHex(pqSign(secret, msg, context, { deterministic: true })),
  };
}

function build(): Vectors {
  return {
    note: 'Written by clients/sdk/src/pqsign.test.ts with YAMALE_WRITE_VECTORS=1. Read by it and by pqsig/vectors_test.go (each signature verifies under its context and under no other); regenerate deliberately or both suites go red.',
    requests: [
      vector(fill(32, 0x07), REQUEST_CONTEXT, traceabilitySignBytes('file', 'yamale-test-1', 'abc', 1790000000)),
      vector(fill(32, 0x08), CUSTODIAN_CONTEXT, fill(32, 0x42)),
    ],
  };
}

test('the request vectors are what this code computes', () => {
  const built = build();
  if (process.env.YAMALE_WRITE_VECTORS === '1') writeFileSync(FILE, JSON.stringify(built, null, 2) + '\n');
  assert.deepEqual(built, JSON.parse(readFileSync(FILE, 'utf8')));
});

test('each signature verifies under its context and under no other', () => {
  for (const v of (JSON.parse(readFileSync(FILE, 'utf8')) as Vectors).requests) {
    const pub = fromHex(v.mldsa65_public_key_hex);
    const sig = fromHex(v.signature_hex);
    const msg = fromHex(v.message_hex);
    const other = v.context === REQUEST_CONTEXT ? CUSTODIAN_CONTEXT : REQUEST_CONTEXT;
    assert.ok(ml_dsa65.verify(sig, msg, pub, { context: utf8.encode(v.context) }));
    assert.equal(ml_dsa65.verify(sig, msg, pub, { context: utf8.encode(other) }), false);
  }
});

test('a version 1 secret has no post-quantum key and refuses to sign', () => {
  assert.throws(() => pqSign(fill(32, 0x11), fill(4, 1), REQUEST_CONTEXT), NoPqSeed);
});
