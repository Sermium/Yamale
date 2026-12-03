import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
import { keySignedDigest, makeResetCopy, openResetCopy, parseCancelLink } from './reset.ts';

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

test('the signed digest is the bytes tools/custodian checks', () => {
  // The same inputs pinned in tools/custodian/reset_test.go.
  const pub = Uint8Array.from({ length: 33 }, (_, i) => i + 1);
  const d = keySignedDigest('deposit', ' Efua@Example.org ', '0123456789abcdef0123456789abcdef', pub, 1796300000,
    new TextEncoder().encode('custodian-payload'));
  assert.equal(hex(d), '984baa1a2b679f91e1c94a7b16dd089399be7ddf7736541697db759df3e66832');
});

test('both halves open the reset copy, and one half alone does not', () => {
  const key = crypto.getRandomValues(new Uint8Array(32));
  key[0] = 1; // a valid scalar with overwhelming odds; pinned non-zero
  const address = addressOfPublicKey(compressedPublicKey(key));
  const copy = makeResetCopy(key, address);
  const c = copy.halves.custodian!, r = copy.halves.recovery!;
  assert.deepEqual(openResetCopy(copy.ciphertext, copy.nonce, c, r, address), key);
  assert.equal(openResetCopy(copy.ciphertext, copy.nonce, c, new Uint8Array(32), address), null);
  assert.equal(openResetCopy(copy.ciphertext, copy.nonce, c, r, 'yml1somebodyelse'), null, 'bound to its account');
});

test('the notice link reads back, and nothing else does', () => {
  const email = Buffer.from('efua@example.org').toString('base64url');
  const link = `#reset-cancel=${email}.0123456789abcdef0123456789abcdef.${'a'.repeat(64)}`;
  assert.deepEqual(parseCancelLink(link), { email: 'efua@example.org', id: '0123456789abcdef0123456789abcdef', token: 'a'.repeat(64) });
  assert.equal(parseCancelLink('#reset-cancel=abc.def.ghi'), null);
  assert.equal(parseCancelLink('#receive=xyz'), null);
});
