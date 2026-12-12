import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { addressOfPublicKey, compressedPublicKey, fromBase64Url } from '../../sdk/src/jewel.ts';
import { resealBiometrics } from './biometric.ts';

const key = () => new Uint8Array(32).fill(7);
const v2 = () => secretV2(key(), new Uint8Array(32).fill(9));
const address = addressOfPublicKey(compressedPublicKey(key()));

/** A browser's localStorage and the one IndexedDB store biometric.ts reads, with a 'device'-mode copy saved. */
async function browser() {
  const browserKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const local = new Map<string, string>();
  local.set('yamale.biometric', JSON.stringify({ address, credentialId: 'aWQ', salt: 'c2FsdA', mode: 'device', nonce: '', sealed: '' }));
  const request = <T>(result: T) => {
    const req: { result: T; onsuccess?: () => void; onerror?: () => void } = { result };
    setTimeout(() => req.onsuccess?.(), 0);
    return req;
  };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => { local.set(k, v); }, removeItem: (k: string) => { local.delete(k); },
  } });
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
    open: () => request({ transaction: () => ({ objectStore: () => ({ get: () => request(browserKey), delete: () => request(undefined) }) }) }),
  } });
  return { browserKey, local };
}

test('a biometric reseal whose caller zeroes its array right after calling still seals the secret it was given', async () => {
  const { browserKey, local } = await browser();
  const held = v2();
  const running = resealBiometrics(address, held);
  held.fill(0); // an app locking while the browser key is read
  await running;
  const s = JSON.parse(local.get('yamale.biometric')!);
  assert.equal(s.mode, 'device', 'still on');
  const opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(s.nonce) as Uint8Array<ArrayBuffer> },
    browserKey, fromBase64Url(s.sealed) as Uint8Array<ArrayBuffer>));
  assert.deepEqual(opened, v2());
});
