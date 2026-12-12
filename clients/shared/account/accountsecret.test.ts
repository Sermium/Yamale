import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secp256k1 } from '@noble/curves/secp256k1';

import { parseSecret, sealedSecretVersion, secretV2, signingKey } from '../../sdk/src/accountsecret.ts';
import { addressOfPublicKey, compressedPublicKey, signArbitrary, toBase64, toBase64Url } from '../../sdk/src/jewel.ts';
import { seal } from '../../wallet/src/account/seal.ts';
import { protect, ROLE_CUSTODIAN, ROLE_RECOVERY } from '../../wallet/src/account/protect.ts';
import { adoptKey, createAccount, readAccount, resealAccount, sealedVersion, unlockAccount, WrongPassword, type KeyStore, type StoredAccount } from './device.ts';
import { handoffUrl, readHandoffRequest, receiveHandoff, sealForApp } from './handoff.ts';
import { backUpSecret, depositResetCopy, keySignedDigest, makeResetCopy, openResetCopy } from './reset.ts';
import { signIn } from './signin.ts';

function memory(): KeyStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
}
const key = () => new Uint8Array(32).fill(7);
const seed = () => new Uint8Array(32).fill(9);
const v2 = () => secretV2(key(), seed());
const address = addressOfPublicKey(compressedPublicKey(key()));
const PASSWORD = 'the long password';
const services = { custodianUrl: 'http://custodian', recoveryUrl: 'http://recovery' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

test('a secret is 32 bytes, or 65 starting with 0x02; nothing else', () => {
  assert.deepEqual(parseSecret(key()), { version: 1, key: key(), seed: null });
  const p = parseSecret(v2());
  assert.equal(p.version, 2);
  assert.deepEqual(p.key, key());
  assert.deepEqual(p.seed, seed());
  const odd = v2();
  odd[0] = 3;
  assert.throws(() => parseSecret(odd));
  assert.throws(() => parseSecret(new Uint8Array(33)));
  assert.equal(sealedSecretVersion(48), 1);
  assert.equal(sealedSecretVersion(81), 2);
  assert.equal(sealedSecretVersion(64), null);
});

test('whatever needs only the signing key takes the 32 bytes after the version byte', () => {
  assert.deepEqual(signingKey(v2()), key());
  assert.deepEqual(compressedPublicKey(v2()), compressedPublicKey(key()));
  assert.deepEqual(signArbitrary(v2(), new Uint8Array([1, 2, 3])), signArbitrary(key(), new Uint8Array([1, 2, 3])));
});

test('device seal: a new account is version 2, an old one stays version 1, and either opens', async () => {
  const store = memory();
  const { account, privateKey } = await createAccount('a@b.c', PASSWORD, store, key, seed);
  assert.deepEqual(privateKey, v2());
  assert.equal(account.address, address);
  assert.equal(sealedVersion(account), 2);
  assert.deepEqual(await unlockAccount(account, PASSWORD), v2());

  const old = memory();
  const v1 = await adoptKey(key(), 'a@b.c', PASSWORD, old);
  assert.equal(sealedVersion(v1), 1);
  assert.deepEqual(await unlockAccount(v1, PASSWORD), key());
  // Keeping a version 2 secret re-seals the same account.
  const kept = await resealAccount(v2(), PASSWORD, old);
  assert.equal(sealedVersion(kept), 2);
  assert.deepEqual(await unlockAccount(kept, PASSWORD), v2());
});

test('device seal: a sealed secret of any other shape does not open', async () => {
  const account = await adoptKey(key(), 'a@b.c', PASSWORD, memory());
  const odd = v2();
  odd[0] = 3;
  const s = await seal(odd, PASSWORD);
  const forged: StoredAccount = { ...account, sealed: {
    salt: toBase64Url(s.salt), nonce: toBase64Url(s.nonce), ciphertext: toBase64Url(s.ciphertext), time: s.time, memory: s.memory, threads: s.threads,
  } };
  await assert.rejects(unlockAccount(forged, PASSWORD), WrongPassword);
});

test('holdings: the two services\' copies open a version 2 secret whole', async () => {
  const holdings = await protect(v2(), PASSWORD);
  const byRole = new Map(holdings.map((h) => [h.role, h]));
  assert.equal(byRole.get(ROLE_CUSTODIAN)!.share.y.length, 65 + 16);
  const wire = (h: any) => ({ role: h.role, salt: toBase64(h.salt), nonce: toBase64(h.nonce), time: h.time, memory: h.memory,
    threads: h.threads, share: { x: h.share.x, y: toBase64(h.share.y) } });
  const fetchImpl = (async (url: string) => {
    const role = url.startsWith('http://custodian') ? ROLE_CUSTODIAN : ROLE_RECOVERY;
    return json({ role, address, holding: wire(byRole.get(role)) });
  }) as unknown as typeof fetch;
  const out = await signIn(services, { email: 'a@b.c', password: PASSWORD, factor: 'email', answer: '123456' }, fetchImpl);
  assert.ok(out.ok);
  assert.deepEqual(out.privateKey, v2());
  assert.equal(out.address, address);
});

test('reset copy: a version 2 secret is 65 + 16 bytes sealed, signed with the signing key, and opens whole', async () => {
  const copy = makeResetCopy(v2(), address);
  assert.equal(copy.ciphertext.length, 81);
  assert.deepEqual(openResetCopy(copy.ciphertext, copy.nonce, copy.halves.custodian!, copy.halves.recovery!, address), v2());
  const sent: any[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return json({}); }) as unknown as typeof fetch;
  assert.equal(await depositResetCopy(services, 'a@b.c', v2(), fetchImpl), true);
  for (const { url, body } of sent) {
    const role = url.startsWith('http://custodian') ? ROLE_CUSTODIAN : ROLE_RECOVERY;
    assert.equal(unb64(body.ciphertext).length, 81);
    assert.deepEqual(unb64(body.pubkey), compressedPublicKey(key()));
    const payload = new Uint8Array([...new TextEncoder().encode(role), ...unb64(body.ciphertext), ...unb64(body.nonce), ...unb64(body.half)]);
    const digest = keySignedDigest('deposit', 'a@b.c', '', unb64(body.pubkey), body.issued, payload);
    assert.ok(secp256k1.verify(unb64(body.signature), digest, unb64(body.pubkey)), 'tools/custodian verifies this signature');
  }
});

test('backing a secret up keeps the current password and sends the second step to both services', async () => {
  const sent: any[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return json({ address }); }) as unknown as typeof fetch;
  const out = await backUpSecret(services, 'a@b.c', v2(), PASSWORD, { factor: 'totp', answer: ' 123456 ' }, 'fr', fetchImpl);
  assert.ok(out.ok);
  assert.deepEqual(sent.map((s) => s.url), ['http://custodian/v1/password', 'http://recovery/v1/password',
    'http://custodian/v1/reset/deposit', 'http://recovery/v1/reset/deposit']);
  for (const s of sent.slice(0, 2)) {
    assert.equal(s.body.password, PASSWORD);
    assert.equal(s.body.current, PASSWORD);
    assert.deepEqual(s.body.proof, { factor: 'totp', answer: ' 123456 ' });
    assert.equal(unb64(s.body.holding.share.y).length, 81);
    assert.deepEqual(unb64(s.body.pubkey), compressedPublicKey(key()));
  }
  const failing = (async () => json({ error: 'down' }, 503)) as unknown as typeof fetch;
  assert.equal((await backUpSecret(services, 'a@b.c', v2(), PASSWORD, { factor: 'totp', answer: '1' }, '', failing)).ok, false);
});

test('hand-off: the key travels in either version, and anything else is dropped', () => {
  const PAY = 'https://pay.yamaletech.com';
  const account: StoredAccount = { address, email: 'a@b.c', sealed: { salt: 'c2FsdA', nonce: 'bm9uY2U', ciphertext: 'Y2lwaGVy', time: 3, memory: 65536, threads: 1 },
    createdAt: '2026-12-12T00:00:00Z', protection: 'enrolled', sponsored: false };
  const handOver = (k: Uint8Array) => {
    const session = memory();
    const req = readHandoffRequest(new URL(handoffUrl(`${PAY}/app/`, session)).search);
    if (!req || req === 'invalid') throw new Error('refused');
    return receiveHandoff('#' + sealForApp(account, req.appKey, PAY, req.state, undefined, k), PAY, session, memory());
  };
  assert.deepEqual(handOver(v2()).key, v2());
  assert.deepEqual(handOver(key()).key, key());
  const odd = v2();
  odd[0] = 3;
  const out = handOver(odd);
  assert.equal(out.outcome, 'imported');
  assert.equal(out.key, undefined);
});

test('hand-off: a copy here sealed as version 1 is replaced by a version 2 one handed over', async () => {
  const PAY = 'https://pay.yamaletech.com';
  const here = memory();
  const mine = await adoptKey(key(), 'a@b.c', PASSWORD, here);
  const elsewhere = await adoptKey(v2(), 'a@b.c', PASSWORD, memory());
  const session = memory();
  const req = readHandoffRequest(new URL(handoffUrl(`${PAY}/app/`, session)).search);
  if (!req || req === 'invalid') throw new Error('refused');
  const out = receiveHandoff('#' + sealForApp(elsewhere, req.appKey, PAY, req.state), PAY, session, here);
  assert.equal(out.outcome, 'imported');
  const now = readAccount(here)!;
  assert.equal(sealedVersion(now), 2);
  assert.deepEqual(now.sealed, elsewhere.sealed);
  assert.equal(now.createdAt, mine.createdAt, 'the rest of this app\'s copy stays');
  assert.deepEqual(await unlockAccount(now, PASSWORD), v2());
});
