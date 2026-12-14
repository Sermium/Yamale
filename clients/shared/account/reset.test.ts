import assert from 'node:assert/strict';
import { test } from 'node:test';

import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { pqKeys } from '../../sdk/src/pqbinding.ts';
import { CUSTODIAN_CONTEXT } from '../../sdk/src/pqsign.ts';
import { backUpSecret, cancelResetWithKey, depositResetCopy, changePassword, finishReset, keySignedDigest, makeResetCopy, openResetCopy, parseCancelLink, resetStatus } from './reset.ts';
import { depositDigest } from '../../wallet/src/account/deposit.ts';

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

const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const services = { custodianUrl: 'http://custodian', recoveryUrl: 'http://recovery' };
const scalar = () => new Uint8Array(32).fill(7);
const seedOf = () => new Uint8Array(32).fill(9);

function capture() {
  const bodies: { url: string; body: any }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    bodies.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify({ open: false, cancelled: true }), { status: 200 });
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

test('a key-signed request carries an ML-DSA-65 signature over the same digest, by the seed\'s key', async () => {
  const secret = secretV2(scalar(), seedOf());
  const c = capture();
  await resetStatus(services, 'a@b.c', secret, c.fetchImpl);
  const b = c.bodies[0]!.body;
  const digest = keySignedDigest('status', 'a@b.c', '', unb64(b.pubkey), b.issued, new Uint8Array());
  const pub = pqKeys(seedOf()).mldsaPublicKey;
  assert.equal(ml_dsa65.verify(unb64(b.mldsa65_signature), digest, pub, { context: new TextEncoder().encode(CUSTODIAN_CONTEXT) }), true);
});

test('a version 1 secret cannot sign a reset request: status is null, cancel is false, nothing is sent', async () => {
  const c = capture();
  assert.equal(await resetStatus(services, 'a@b.c', scalar(), c.fetchImpl), null);
  assert.equal(await cancelResetWithKey(services, 'a@b.c', scalar(), 'id', c.fetchImpl), false);
  assert.equal(c.bodies.length, 0);
});

test('a password change carries an ML-DSA-65 signature over the deposit digest in each role body', async () => {
  const secret = secretV2(scalar(), seedOf());
  const c = capture();
  const out = await changePassword(services, 'A@B.c', secret, 'the long password', 'the new long password',
    { factor: 'totp', answer: '123456' }, '', c.fetchImpl);
  assert.equal(out.ok, true);
  const pub = pqKeys(seedOf()).mldsaPublicKey;
  const pwd = c.bodies.filter((x) => x.url.endsWith('/v1/password'));
  assert.equal(pwd.length, 2);
  for (const { url, body } of pwd) {
    const h = body.holding;
    const holding = { role: h.role, salt: unb64(h.salt), nonce: unb64(h.nonce), time: h.time, memory: h.memory,
      threads: h.threads, share: { x: h.share.x, y: unb64(h.share.y) } };
    const digest = depositDigest('A@B.c', h.role, unb64(body.pubkey), holding);
    assert.equal(url.startsWith('http://'), true);
    assert.equal(ml_dsa65.verify(unb64(body.mldsa65_signature), digest, pub, { context: new TextEncoder().encode(CUSTODIAN_CONTEXT) }), true);
  }
});

test('a password change by a version 1 secret is refused as a 401 before anything is sent', async () => {
  const c = capture();
  const out = await changePassword(services, 'a@b.c', scalar(), 'the long password', 'the new long password',
    { factor: 'totp', answer: '123456' }, '', c.fetchImpl);
  assert.equal(out.ok, false);
  assert.equal((out as { status: number }).status, 401);
  assert.equal(c.bodies.filter((x) => x.url.endsWith('/v1/password')).length, 0);
});

test('a reset copy deposit carries an ML-DSA-65 signature per role over its own keySignedDigest', async () => {
  const secret = secretV2(scalar(), seedOf());
  const c = capture();
  assert.equal(await depositResetCopy(services, 'a@b.c', secret, c.fetchImpl), true);
  const deposits = c.bodies.filter((x) => x.url.endsWith('/v1/reset/deposit'));
  assert.equal(deposits.length, 2);
  const pub = pqKeys(seedOf()).mldsaPublicKey;
  const ctx = new TextEncoder().encode(CUSTODIAN_CONTEXT);
  for (const [i, { url, body }] of deposits.entries()) {
    const role = url.startsWith(services.custodianUrl) ? 'custodian' : 'recovery';
    assert.equal(role, i === 0 ? 'custodian' : 'recovery');
    const payload = new Uint8Array([...new TextEncoder().encode(role), ...unb64(body.ciphertext), ...unb64(body.nonce), ...unb64(body.half)]);
    const digest = keySignedDigest('deposit', 'a@b.c', '', unb64(body.pubkey), body.issued, payload);
    assert.equal(ml_dsa65.verify(unb64(body.mldsa65_signature), digest, pub, { context: ctx }), true);
  }
});

test('a version 1 secret sends nothing: the deposit is refused, and a back-up answers 401 with the NoPqSeed message', async () => {
  const c = capture();
  assert.equal(await depositResetCopy(services, 'a@b.c', scalar(), c.fetchImpl), false);
  const out = await backUpSecret(services, 'a@b.c', scalar(), 'the long password', { factor: 'totp', answer: '1' }, '', c.fetchImpl);
  assert.deepEqual(out, { ok: false, status: 401, error: 'this account has no post-quantum key yet: open it once in any Yamale app' });
  assert.equal(c.bodies.length, 0);
});

/* ---------------------------------------------------------------- finishing a reset */

const reset = { email: 'a@b.c', id: '0123456789abcdef0123456789abcdef', readyAt: 0 };
const tickets = { custodian: 'tc', recovery: 'tr' };
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

/** Every request in order; the claim answers `claim`, everything else 200. */
function resetServices(claim: number) {
  const calls: { url: string; body: any; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: { ...(init.headers as Record<string, string>) } });
    if (url.endsWith('/v1/pq/binding')) return new Response(JSON.stringify({ error: 'x' }), { status: claim });
    return new Response('{}', { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

function verifiesPasswordBodies(calls: { url: string; body: any }[], email: string, seed: Uint8Array): number {
  const pub = pqKeys(seed).mldsaPublicKey;
  const pwd = calls.filter((x) => x.url.endsWith('/v1/password'));
  for (const { body } of pwd) {
    const h = body.holding;
    const holding = { role: h.role, salt: unb64(h.salt), nonce: unb64(h.nonce), time: h.time, memory: h.memory,
      threads: h.threads, share: { x: h.share.x, y: unb64(h.share.y) } };
    const digest = depositDigest(email, h.role, unb64(body.pubkey), holding);
    assert.equal(ml_dsa65.verify(unb64(body.mldsa65_signature), digest, pub, { context: new TextEncoder().encode(CUSTODIAN_CONTEXT) }), true);
  }
  return pwd.length;
}

test('a reset from a version 1 copy gives it a seed, claims its binding first, then signs the password change with it', async () => {
  const c = resetServices(200);
  const key = scalar();
  const out = await finishReset(services, reset, key, tickets, 'the new long password',
    { chainId: 'yamale-devnet-2', seed: seedOf(), fetchImpl: c.fetchImpl });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  // The claim comes before anything else, and binds the new seed's keys.
  assert.equal(c.calls[0]!.url.endsWith('/v1/pq/binding'), true);
  assert.equal(c.calls[0]!.body.mldsa65_public_key, b64(pqKeys(seedOf()).mldsaPublicKey));
  assert.equal(verifiesPasswordBodies(c.calls, 'a@b.c', seedOf()), 2);
  assert.equal(c.calls.filter((x) => x.url.endsWith('/v1/reset/deposit')).length, 2);
  // The account holds the version 2 secret from now on; the copy passed in is the caller's.
  assert.deepEqual(out.secret, secretV2(scalar(), seedOf()));
  assert.notEqual(out.secret, key);
  assert.deepEqual(key, scalar());
  assert.equal(out.binding.mldsa65_public_key, b64(pqKeys(seedOf()).mldsaPublicKey));
  assert.equal(out.resetCopy, true);
});

test('a reset from a version 1 copy without a seed given makes a new one', async () => {
  const c = resetServices(200);
  const out = await finishReset(services, reset, scalar(), tickets, 'the new long password', { chainId: 'yamale-devnet-2', fetchImpl: c.fetchImpl });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.secret.length, 65);
  assert.equal(verifiesPasswordBodies(c.calls, 'a@b.c', out.secret.subarray(33)), 2);
});

test('a reset from a version 2 copy renews its own binding and keeps its secret', async () => {
  const c = resetServices(200);
  const key = secretV2(scalar(), seedOf());
  const out = await finishReset(services, reset, key, tickets, 'the new long password', { chainId: 'yamale-devnet-2', seed: new Uint8Array(32).fill(1), fetchImpl: c.fetchImpl });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.secret, key);
  assert.equal(c.calls[0]!.body.mldsa65_public_key, b64(pqKeys(seedOf()).mldsaPublicKey));
  assert.equal(verifiesPasswordBodies(c.calls, 'a@b.c', seedOf()), 2);
});

test('a reset whose claim fails sends no password change: 409 is another key, the rest a failed claim', async () => {
  for (const [status, pq, code] of [[409, 'conflict', 409], [500, 'claim', 0], [401, 'claim', 403]] as const) {
    const c = resetServices(status);
    const out = await finishReset(services, reset, scalar(), tickets, 'the new long password',
      { chainId: 'yamale-devnet-2', seed: seedOf(), fetchImpl: c.fetchImpl });
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.equal(out.pq, pq);
    assert.equal(out.status, code);
    assert.equal(c.calls.length, 1, 'only the claim was sent');
    assert.equal(c.calls.filter((x) => x.url.endsWith('/v1/password')).length, 0);
  }
});
