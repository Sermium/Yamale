import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { secretV2 } from './accountsecret.ts';
import { fromHex, toHex } from './jewel.ts';
import { NoPqSeed, PQ_SIGNATURE_HEADER } from './pqsign.ts';
import { traceabilitySignBytes, sha256Hex, signedHeaders } from './traceabilityauth.ts';

const vectors = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../../tools/traceabilityapi/testdata/vectors.json', import.meta.url)), 'utf8'));

test('signed requests match traceability-api byte for byte', () => {
  for (const v of vectors) {
    const bytes = traceabilitySignBytes(v.purpose, v.chain_id, v.subject, v.issued);
    assert.equal(new TextDecoder().decode(bytes), v.sign_bytes);
    const h = signedHeaders(secretV2(fromHex(v.priv_key), new Uint8Array(32).fill(0x07)), v.purpose, v.chain_id, v.subject, v.issued);
    assert.equal(toHex(Uint8Array.from(atob(h['X-Yamale-Key']!), (c) => c.charCodeAt(0))), v.pub_key);
    assert.equal(toHex(Uint8Array.from(atob(h['X-Yamale-Signature']!), (c) => c.charCodeAt(0))), v.signature);
    assert.equal(h['X-Yamale-Issued'], String(v.issued));
    assert.equal(Uint8Array.from(atob(h[PQ_SIGNATURE_HEADER]!), (c) => c.charCodeAt(0)).length, 3309);
  }
});

test('the fingerprint is lowercase hex SHA-256', () => {
  assert.equal(sha256Hex(new TextEncoder().encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('a version 1 secret has no post-quantum key and cannot sign a request', () => {
  assert.throws(() => signedHeaders(new Uint8Array(32).fill(0x11), 'file', 'yamale-test-1', 'abc', 1790000000), NoPqSeed);
});
