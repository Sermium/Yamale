import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { x25519 } from '@noble/curves/ed25519.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';

import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  newXWingSeed,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingPublicKey,
  xwingX25519Part,
  xwingX25519Private,
} from './xwing.ts';

const vectors = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../testdata/vectors/xwing-draft.json', import.meta.url)), 'utf8'),
) as Array<{ seed: string; eseed: string; ss: string; sk: string; pk: string; ct: string }>;

const fromHex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

// The library under the SDK, held to the draft's own vectors at the pinned
// version, so an upgrade that changed the construction fails here.
test('the X-Wing library matches the draft vectors', () => {
  assert.ok(vectors.length > 0, 'no vectors');
  for (const v of vectors) {
    assert.equal(toHex(xwingPublicKey(fromHex(v.seed))), v.pk);
    const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(fromHex(v.pk), fromHex(v.eseed));
    assert.equal(toHex(cipherText), v.ct);
    assert.equal(toHex(sharedSecret), v.ss);
    assert.equal(toHex(xwingDecapsulate(fromHex(v.ct), fromHex(v.seed))), v.ss);
  }
});

// One seed holds both halves: the X25519 private key we derive must be the one
// whose public key is the last 32 bytes of the X-Wing key, as in Go's X25519().
test('the derived X25519 key is the X25519 half of the public key', () => {
  for (const v of vectors) {
    const seed = fromHex(v.seed);
    assert.equal(toHex(x25519.getPublicKey(xwingX25519Private(seed))), toHex(xwingX25519Part(fromHex(v.pk))));
  }
});

test('a fresh seed round-trips', () => {
  const seed = newXWingSeed();
  const pk = xwingPublicKey(seed);
  assert.equal(pk.length, XWING_PUBLIC_KEY_BYTES);
  const { cipherText, sharedSecret } = xwingEncapsulate(pk);
  assert.equal(cipherText.length, XWING_CIPHERTEXT_BYTES);
  assert.equal(toHex(xwingDecapsulate(cipherText, seed)), toHex(sharedSecret));
});
