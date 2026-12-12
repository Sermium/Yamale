import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { addressOfPublicKey, compressedPublicKey, fromHex, toHex } from './jewel.ts';
import {
  BINDING_DOMAIN, bindingDigest, bindingMatchesSeed, bindingMessage, pqKeys, signBinding, verifyBinding, type Binding,
} from './pqbinding.ts';
import { openVaultBoxV2, sealVaultBoxV2, vaultBoxVersion, VAULT_BOX_V2_CHARS } from './vaultbox.ts';
import { usableXWingKey, xwingPublicKey } from './xwing.ts';

const FILE = fileURLToPath(new URL('../../../testdata/vectors/pq-account.json', import.meta.url));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

interface Vectors {
  note: string;
  keys: Array<{ seed_hex: string; xwing_seed_hex: string; xwing_public_key_hex: string; mldsa65_seed_hex: string; mldsa65_public_key_hex: string }>;
  binding: Array<{ secp256k1_private_key_hex: string; seed_hex: string; address: string; message_hex: string; digest_hex: string; binding: Binding }>;
  vault_box_v2: Array<{ member_seed_hex: string; member: string; jewel_id: string; card_secret_hex: string; encapsulation_randomness_hex: string; nonce_hex: string; box: string }>;
}

/** Everything the file pins, computed from fixed inputs. */
function build(): Vectors {
  const seed = fill(32, 0x07);
  const k = pqKeys(seed);
  const key = fill(32, 0x11);
  const bseed = fill(32, 0x22);
  const binding = signBinding(key, bseed, { deterministic: true });
  const bk = pqKeys(bseed);
  const memberSeed = fill(32, 0x33);
  const member = addressOfPublicKey(compressedPublicKey(fill(32, 0x44)));
  const memberXwing = xwingPublicKey(pqKeys(memberSeed).xwingSeed);
  const box = sealVaultBoxV2(fill(32, 0x55), memberXwing, '7', member, (n) => fill(n, 0x77), fill(64, 0x66));
  return {
    note: 'Written by clients/sdk/src/pqaccount.test.ts with YAMALE_WRITE_VECTORS=1. Read by it and by tools/traceabilityapi/pqbinding_test.go (the binding message, its digest and its secp256k1 signature); regenerate deliberately or both suites go red.',
    keys: [{
      seed_hex: toHex(seed), xwing_seed_hex: toHex(k.xwingSeed), xwing_public_key_hex: toHex(k.xwingPublicKey),
      mldsa65_seed_hex: toHex(k.mldsaSeed), mldsa65_public_key_hex: toHex(k.mldsaPublicKey),
    }],
    binding: [{
      secp256k1_private_key_hex: toHex(key), seed_hex: toHex(bseed), address: binding.address,
      message_hex: toHex(bindingMessage(binding.address, bk.xwingPublicKey, bk.mldsaPublicKey)),
      digest_hex: bindingDigest(binding)!, binding,
    }],
    vault_box_v2: [{
      member_seed_hex: toHex(memberSeed), member, jewel_id: '7', card_secret_hex: toHex(fill(32, 0x55)),
      encapsulation_randomness_hex: toHex(fill(64, 0x66)), nonce_hex: toHex(fill(12, 0x77)), box,
    }],
  };
}

test('the shared post-quantum vectors are what this code computes', () => {
  const built = build();
  if (process.env.YAMALE_WRITE_VECTORS === '1') writeFileSync(FILE, JSON.stringify(built, null, 2) + '\n');
  const stored = JSON.parse(readFileSync(FILE, 'utf8')) as Vectors;
  assert.deepEqual(built, stored);
});

test('the binding carries keys of the sizes the spec names, and verifies', () => {
  const key = fill(32, 0x11);
  const seed = fill(32, 0x22);
  const b = signBinding(key, seed);
  assert.equal(b64(b.xwing_public_key).length, 1216);
  assert.equal(b64(b.mldsa65_public_key).length, 1952);
  assert.equal(b64(b.mldsa65_signature).length, 3309);
  assert.equal(b64(b.secp256k1_signature).length, 64);
  assert.equal(b64(b.secp256k1_public_key).length, 33);
  const check = verifyBinding(b, b.address);
  assert.ok(check.ok, check.ok ? '' : check.reason);
  assert.ok(bindingMatchesSeed(b, seed));
  assert.equal(bindingMatchesSeed(b, fill(32, 0x23)), false);
  // The ML-DSA signature is made under the context string, not without it.
  const msg = bindingMessage(b.address, b64(b.xwing_public_key), b64(b.mldsa65_public_key));
  assert.equal(ml_dsa65.verify(b64(b.mldsa65_signature), msg, b64(b.mldsa65_public_key)), false);
  assert.ok(ml_dsa65.verify(b64(b.mldsa65_signature), msg, b64(b.mldsa65_public_key), { context: new TextEncoder().encode(BINDING_DOMAIN) }));
});

test('a binding that fails any check is refused', () => {
  const key = fill(32, 0x11);
  const b = signBinding(key, fill(32, 0x22));
  const other = signBinding(fill(32, 0x12), fill(32, 0x22));
  assert.equal(verifyBinding(b, other.address).ok, false, 'another address');
  assert.equal(verifyBinding({ ...b, secp256k1_public_key: other.secp256k1_public_key }, b.address).ok, false, 'a key of another address');
  assert.equal(verifyBinding({ ...b, secp256k1_signature: other.secp256k1_signature }, b.address).ok, false, 'a secp256k1 signature over other bytes');
  assert.equal(verifyBinding({ ...b, mldsa65_signature: signBinding(key, fill(32, 0x21)).mldsa65_signature }, b.address).ok, false, 'an ML-DSA signature by another key');
  assert.equal(verifyBinding({ ...b, mldsa65_signature: 'AAAA' }, b.address).ok, false, 'a short signature');
  // The X25519 half replaced by the low-order point u = 1: the server would accept it, a browser does not.
  const xwing = b64(b.xwing_public_key);
  const u1 = new Uint8Array(32);
  u1[0] = 1;
  xwing.set(u1, 1184);
  assert.equal(usableXWingKey(xwing), false);
});

test('a version 2 vault box opens with the member seed it was sealed to, and nothing else', () => {
  const v = (JSON.parse(readFileSync(FILE, 'utf8')) as Vectors).vault_box_v2[0];
  assert.equal(v.box.length, VAULT_BOX_V2_CHARS);
  assert.equal(vaultBoxVersion(v.box), 2);
  const seed = pqKeys(fromHex(v.member_seed_hex)).xwingSeed;
  assert.equal(toHex(openVaultBoxV2(v.box, seed, v.jewel_id, v.member)!), v.card_secret_hex);
  assert.equal(openVaultBoxV2(v.box, seed, '8', v.member), null, 'bound to the piece');
  assert.equal(openVaultBoxV2(v.box, pqKeys(fill(32, 0x34)).xwingSeed, v.jewel_id, v.member), null, 'another member');
  assert.equal(vaultBoxVersion('x'.repeat(124)), 1);
  assert.equal(vaultBoxVersion('x'.repeat(125)), null);
});
