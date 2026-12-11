import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secp256k1 } from '@noble/curves/secp256k1';

import { fromBase64Url, toBase64Url, toHex } from '../../sdk/src/jewel.ts';
import { xwingPublicKey } from '../../sdk/src/xwing.ts';
import { accountsSettingsUrl, appOrigin, handoffUrl, readHandoffRequest, receiveHandoff, returnFrom, sealForApp } from './handoff.ts';
import type { KeyStore, StoredAccount } from './device.ts';

function memory(): KeyStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
}

const account: StoredAccount = {
  address: 'yml1dzwpk73ntdyve2vx49flv0dxxguy6a5ygp2zv7', email: 'awa@example.test',
  sealed: { salt: 'c2FsdA', nonce: 'bm9uY2U', ciphertext: 'Y2lwaGVy', time: 3, memory: 65536, threads: 1 },
  createdAt: '2026-11-26T00:00:00Z', protection: 'enrolled', sponsored: false,
};

const PAY = 'https://pay.yamaletech.com';

/** The app's side up to the redirect, and what the accounts page reads from it. */
function start(session: KeyStore) {
  const url = new URL(handoffUrl(`${PAY}/app/`, session));
  const req = readHandoffRequest(url.search);
  if (!req || req === 'invalid') throw new Error('the accounts page refused the request the app built');
  return { appKey: req.appKey, state: req.state, ret: req.returnUrl };
}

test('only a Yamale app over https may receive an account', () => {
  assert.equal(appOrigin('https://pay.yamaletech.com/app/?x=1'), PAY);
  assert.equal(appOrigin('https://traceability.yamaletech.com/account'), 'https://traceability.yamaletech.com');
  assert.equal(appOrigin('https://evil.example/app/'), null);
  assert.equal(appOrigin('http://pay.yamaletech.com/app/'), null);
  assert.equal(appOrigin('https://pay.yamaletech.com.evil.example/'), null);
  assert.equal(appOrigin('not a url'), null);
});

test('an account sealed for the app opens in the tab that asked, and is stored there', () => {
  const session = memory();
  const store = memory();
  const { appKey, state, ret } = start(session);
  assert.equal(appOrigin(ret), PAY);
  const fragment = sealForApp(account, appKey, PAY, state);
  assert.ok(!fragment.includes(account.email), 'the fragment carries no readable account');
  const out = receiveHandoff('#' + fragment, PAY, session, store);
  assert.equal(out.outcome, 'imported');
  assert.equal(out.account?.address, account.address);
  assert.equal(JSON.parse(store.map.get('yamale.account')!).address, account.address);
  assert.equal(session.map.size, 0, 'the one-time key is gone');
});

test('the one-time key opens one hand-off only', () => {
  const session = memory();
  const { appKey, state } = start(session);
  const fragment = sealForApp(account, appKey, PAY, state);
  assert.equal(receiveHandoff('#' + fragment, PAY, session, memory()).outcome, 'imported');
  assert.equal(receiveHandoff('#' + fragment, PAY, session, memory()).outcome, 'failed');
});

test('a box sealed for another app, or altered, does not open', () => {
  const session = memory();
  const { appKey, state } = start(session);
  const forWallet = sealForApp(account, appKey,'https://wallet.yamaletech.com', state);
  assert.equal(receiveHandoff('#' + forWallet, PAY, session, memory()).outcome, 'failed');

  const again = memory();
  const s2 = start(again);
  const good = sealForApp(account, s2.appKey, PAY, s2.state);
  const params = new URLSearchParams(good);
  const box = params.get('yamale-handoff')!;
  params.set('yamale-handoff', box.slice(0, -2) + (box.endsWith('A') ? 'BB' : 'AA'));
  assert.equal(receiveHandoff('#' + params.toString(), PAY, again, memory()).outcome, 'failed');
});

test('an app already holding another account is told so, and keeps its own', () => {
  const session = memory();
  const store = memory();
  store.setItem('yamale.account', JSON.stringify({ ...account, address: 'yml1someoneelse' }));
  const { appKey, state } = start(session);
  const out = receiveHandoff('#' + sealForApp(account, appKey, PAY, state), PAY, session, store);
  assert.equal(out.outcome, 'exists');
  assert.equal(JSON.parse(store.map.get('yamale.account')!).address, 'yml1someoneelse');
});

test('a page with no hand-off in its fragment is left alone', () => {
  assert.equal(receiveHandoff('', PAY, memory(), memory()).outcome, 'none');
  assert.equal(receiveHandoff('#/j/1/2', PAY, memory(), memory()).outcome, 'none');
});

test('the open key travels only when it is the account’s own, and opens the account at once', async () => {
  const { secp256k1 } = await import('@noble/curves/secp256k1');
  const { addressOfPublicKey } = await import('../../sdk/src/jewel.ts');
  const key = new Uint8Array(32).fill(7);
  const mine = { ...account, address: addressOfPublicKey(secp256k1.getPublicKey(key, true)) };
  const session = memory();
  const { appKey, state } = start(session);
  const out = receiveHandoff('#' + sealForApp(mine, appKey, PAY, state, undefined, key), PAY, session, memory());
  assert.equal(out.outcome, 'imported');
  assert.deepEqual(out.account?.address, mine.address);
  assert.deepEqual(out.key, key);

  // A key that is not the account's is dropped: the app asks for the password instead.
  const s2 = memory();
  const r2 = start(s2);
  const wrong = receiveHandoff('#' + sealForApp(mine, r2.appKey, PAY, r2.state, undefined, new Uint8Array(32).fill(9)), PAY, s2, memory());
  assert.equal(wrong.outcome, 'imported');
  assert.equal(wrong.key, undefined);
});

test('the way back from the accounts page leads only to a Yamale app', () => {
  const url = accountsSettingsUrl({ origin: 'https://pay.yamaletech.com', pathname: '/app/' });
  assert.equal(url, 'https://accounts.yamaletech.com/accounts/?from=https%3A%2F%2Fpay.yamaletech.com%2Fapp%2F');
  assert.deepEqual(returnFrom(new URL(url).search), { url: 'https://pay.yamaletech.com/app/', app: 'Yamale Pay' });
  // Query and fragment are dropped: a claim link must not ride along or come back.
  assert.deepEqual(returnFrom('?from=' + encodeURIComponent('https://traceability.yamaletech.com/account?x=1#receive=k')),
    { url: 'https://traceability.yamaletech.com/account', app: 'Yamale Jewels' });
  assert.equal(returnFrom('?from=' + encodeURIComponent('https://evil.example/app/')), null);
  assert.equal(returnFrom('?from=' + encodeURIComponent('http://pay.yamaletech.com/app/')), null);
  assert.equal(returnFrom('?from=javascript:alert(1)'), null);
  assert.equal(returnFrom(''), null);
});

test('an app asks with a one-time X-Wing key, and gets a version 2 box', () => {
  const session = memory();
  const url = new URL(handoffUrl(`${PAY}/app/`, session));
  assert.equal(url.searchParams.get('pk'), null, 'apps send only the new form');
  const kem = url.searchParams.get('kem')!;
  assert.equal(kem.length, 1622);
  assert.equal(fromBase64Url(kem).length, 1216);
  const state = url.searchParams.get('state')!;
  const seed = Uint8Array.from(Buffer.from(session.map.get('yamale.handoff2.' + state)!, 'hex'));
  assert.deepEqual(xwingPublicKey(seed), fromBase64Url(kem));
  const req = readHandoffRequest(url.search);
  assert.ok(req && req !== 'invalid' && req.appKey.v === 2);
  const box = fromBase64Url(new URLSearchParams(sealForApp(account, req.appKey, PAY, state)).get('yamale-handoff')!);
  assert.equal(box[0], 2);
  assert.equal(box.length, 1 + 1120 + 12 + JSON.stringify({ v: 1, account }).length + 16);
});

test('a version 2 box opens only with the seed of the tab that asked', () => {
  const session = memory();
  const { appKey, state } = start(session);
  const fragment = sealForApp(account, appKey, PAY, state);
  const other = memory();
  other.setItem('yamale.handoff2.' + state, toHex(new Uint8Array(32).fill(4)));
  assert.equal(receiveHandoff('#' + fragment, PAY, other, memory()).outcome, 'failed');
  assert.equal(receiveHandoff('#' + fragment, PAY, session, memory()).outcome, 'imported');
});

test('the accounts page still answers a tab that sent the old pk form (decision C)', () => {
  const session = memory();
  const priv = new Uint8Array(32).fill(5);
  const state = 'ab'.repeat(16);
  session.setItem('yamale.handoff.' + state, toHex(priv));
  const q = new URLSearchParams({ pk: toBase64Url(secp256k1.getPublicKey(priv, true)), state, return: `${PAY}/app/` });
  const req = readHandoffRequest('?' + q);
  assert.ok(req && req !== 'invalid' && req.appKey.v === 1);
  const out = receiveHandoff('#' + sealForApp(account, req.appKey, req.origin, req.state), PAY, session, memory());
  assert.equal(out.outcome, 'imported');
  assert.equal(session.map.size, 0, 'the one-time key is gone');
});

test('a request with both forms, neither, or an unusable key is refused', () => {
  const url = new URL(handoffUrl(`${PAY}/app/`, memory()));
  const kem = url.searchParams.get('kem')!;
  const state = url.searchParams.get('state')!;
  const ret = url.searchParams.get('return')!;
  const ask = (p: Record<string, string>) => readHandoffRequest('?' + new URLSearchParams(p));
  assert.equal(ask({ kem, pk: toBase64Url(secp256k1.getPublicKey(new Uint8Array(32).fill(5), true)), state, return: ret }), 'invalid');
  assert.equal(ask({ state, return: ret }), 'invalid');
  assert.equal(ask({ kem: kem.slice(0, -8), state, return: ret }), 'invalid');
  assert.equal(ask({ pk: 'AAAA', state, return: ret }), 'invalid');
  // 33 bytes, but not a point on the curve (x is not below the field prime).
  const notPoint = new Uint8Array(33).fill(0xff);
  notPoint[0] = 2;
  assert.equal(ask({ pk: toBase64Url(notPoint), state, return: ret }), 'invalid');
  // The X25519 half replaced by the low-order point u = 1.
  const lowOrder = fromBase64Url(kem);
  const u1 = new Uint8Array(32);
  u1[0] = 1;
  lowOrder.set(u1, 1184);
  assert.equal(ask({ kem: toBase64Url(lowOrder), state, return: ret }), 'invalid');
  assert.equal(ask({ kem, state, return: 'https://evil.example/app/' }), 'invalid');
  assert.equal(ask({ kem, state: 'not-hex', return: ret }), 'invalid');
  assert.equal(readHandoffRequest(''), null);
});
