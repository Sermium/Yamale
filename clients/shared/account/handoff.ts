/**
 * "Sign in with Yamale": one place, accounts.yamaletech.com, where a person
 * signs in once per device, and every other Yamale app receives the account
 * from it instead of asking for a code again.
 *
 * Each app keeps its own copy of the account, because a browser keeps storage
 * per origin; what travels between them is the account in its SEALED form (the
 * key under the person's password), never an open key and never the password.
 * When the person has just signed in on the accounts page, the open key goes
 * along too, inside the same box, so the app opens at once instead of asking
 * for the password a second time; the app checks the key is the account's
 * before using it, and keeps it in memory only. When the accounts page merely
 * confirms an account it already held, only the sealed form travels and the
 * app asks for the password, which is what keeps the key safe on a device
 * somebody else picks up.
 *
 * The trip:
 *   1. The app makes a one-time key, keeps its private half in this tab's
 *      session storage, and sends the person to the accounts page with the
 *      public half, a state value and where to come back to.
 *   2. The accounts page checks that the return address belongs to a Yamale
 *      app, asks the person to confirm, seals the account to the one-time key
 *      and sends them back with it in the fragment, which no server receives.
 *   3. The app opens it with the private half, stores the account and forgets
 *      the one-time key. A copied URL or the browser history yields a box only
 *      that tab could open, holding a sealed account.
 *
 * Box, version 2 (what every app now asks for): the app's one-time key is an
 * X-Wing seed (ML-KEM-768 + X25519) and its 1,216-byte public key travels in
 * the query as `kem`. The box is 0x02, the KEM ciphertext (1,120), a nonce (12)
 * and ChaCha20-Poly1305 of the JSON account with the version byte as
 * associated data, keyed by HKDF-SHA256 over the shared secret with info
 * "yamale-accounts/handoff/v2:<origin>:<state>" || 0x00 || kem_ciphertext ||
 * the one-time public key.
 *
 * Box, version 1 (still sealed and opened, for tabs running an older bundle,
 * decision C): an ephemeral secp256k1 key (33 bytes), nonce (12),
 * ChaCha20-Poly1305 of the JSON account, keyed by HKDF-SHA256 over the ECDH
 * secret and bound to the returning origin and the state; the app's key
 * travels as `pk`.
 */

import { secp256k1 } from '@noble/curves/secp256k1';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { addressOfPublicKey, compressedPublicKey, fromBase64Url, toBase64Url, toHex, fromHex } from '../../sdk/src/jewel.ts';
import {
  XWING_CIPHERTEXT_BYTES, XWING_SEED_BYTES, usableXWingKey, xwingDecapsulate, xwingEncapsulate, xwingPublicKey,
} from '../../sdk/src/xwing.ts';
import { readAccount, sealedVersion, updateAccount, writeImportedAccount, type KeyStore, type StoredAccount } from './device.ts';

export const ACCOUNTS_ORIGIN = 'https://accounts.yamaletech.com';
export const ACCOUNTS_PATH = '/accounts/';

/** The apps that may receive an account, by origin, with the name the person is shown. */
export const APPS: Record<string, string> = {
  'https://pay.yamaletech.com': 'Yamale Pay',
  'https://traceability.yamaletech.com': 'Yamale Jewels',
  'https://wallet.yamaletech.com': 'Yamale Wallet',
};

const SESSION_PREFIX = 'yamale.handoff.';
/** Version 2's one-time seed has its own prefix, so a tab that began on an older bundle still opens its version 1 box. */
const SESSION_PREFIX_V2 = 'yamale.handoff2.';
const utf8 = new TextEncoder();
const info = (origin: string, state: string) => utf8.encode(`yamale-accounts/handoff/v1:${origin}:${state}`);

const BOX_V2 = 0x02;
const NONCE = 12;
const TAG = 16;
const infoV2 = (origin: string, state: string, kemCiphertext: Uint8Array, appKey: Uint8Array) =>
  concat(utf8.encode(`yamale-accounts/handoff/v2:${origin}:${state}`), new Uint8Array([0]), kemCiphertext, appKey);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The app's one-time public key, in the form its request carried. */
export type AppKey = { v: 1; pk: Uint8Array } | { v: 2; kem: Uint8Array };

export interface HandoffRequest { appKey: AppKey; state: string; returnUrl: string; origin: string }

/** The origin of a return address, if it is a Yamale app; null otherwise. */
export function appOrigin(returnUrl: string, apps: Record<string, string> = APPS): string | null {
  try {
    const u = new URL(returnUrl);
    return u.protocol === 'https:' && apps[u.origin] ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * The accounts page's settings, opened from an app that wants the person back
 * afterwards. Only the page's address travels, without its query or fragment,
 * which can hold a claim link.
 */
export function accountsSettingsUrl(here: { origin: string; pathname: string }): string {
  return `${ACCOUNTS_ORIGIN}${ACCOUNTS_PATH}?from=${encodeURIComponent(here.origin + here.pathname)}`;
}

/** Where the accounts page should offer to go back to: a Yamale app only, never any other site. */
export function returnFrom(search: string, apps: Record<string, string> = APPS): { url: string; app: string } | null {
  const from = new URLSearchParams(search).get('from');
  if (!from) return null;
  const origin = appOrigin(from, apps);
  if (!origin) return null;
  const u = new URL(from);
  return { url: origin + u.pathname, app: apps[origin] };
}

function decoded(s: string): Uint8Array | null {
  try {
    return fromBase64Url(s);
  } catch {
    return null;
  }
}

/** True when the bytes are a valid compressed secp256k1 point. */
function validPoint(bytes: Uint8Array): boolean {
  try {
    secp256k1.ProjectivePoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * On the accounts page: what the asking app sent, if it is a Yamale app and its
 * key is usable; 'invalid' otherwise; null when nothing was asked. Both forms
 * are read (decision C): `kem`, the X-Wing key every current app sends, and
 * `pk`, the secp256k1 key of a tab still running an older bundle. A request
 * carrying both is refused only to remove any doubt about which key to seal to:
 * someone controlling the link can send `pk` alone, but gains nothing, since they
 * hold the private key they put in it and the box goes to the app's own fragment.
 */
export function readHandoffRequest(search: string, apps: Record<string, string> = APPS): HandoffRequest | 'invalid' | null {
  const q = new URLSearchParams(search);
  const kem = q.get('kem');
  const pk = q.get('pk');
  const state = q.get('state');
  const returnUrl = q.get('return');
  if (kem === null && pk === null && state === null && returnUrl === null) return null;
  const origin = returnUrl ? appOrigin(returnUrl, apps) : null;
  if (!state || !returnUrl || !origin || !/^[0-9a-f]{32}$/.test(state)) return 'invalid';
  if ((kem === null) === (pk === null)) return 'invalid';
  let appKey: AppKey | null = null;
  if (kem !== null) {
    const k = decoded(kem);
    if (k && usableXWingKey(k)) appKey = { v: 2, kem: k };
  } else {
    const k = decoded(pk!);
    if (k && k.length === 33 && validPoint(k)) appKey = { v: 1, pk: k };
  }
  return appKey ? { appKey, state, returnUrl, origin } : 'invalid';
}

function sealV2(plain: Uint8Array, appKey: Uint8Array, origin: string, state: string,
  random: (n: number) => Uint8Array): Uint8Array {
  const { sharedSecret, cipherText } = xwingEncapsulate(appKey);
  const key = hkdf(sha256, sharedSecret, undefined, infoV2(origin, state, cipherText, appKey), 32);
  const header = new Uint8Array([BOX_V2]);
  const nonce = random(NONCE);
  return concat(header, cipherText, nonce, chacha20poly1305(key, nonce, header).encrypt(plain));
}

function openV2(box: Uint8Array, seed: Uint8Array, origin: string, state: string): Uint8Array | null {
  const at = 1 + XWING_CIPHERTEXT_BYTES;
  if (box.length < at + NONCE + TAG || box[0] !== BOX_V2 || seed.length !== XWING_SEED_BYTES) return null;
  try {
    const kemCiphertext = box.slice(1, at);
    const shared = xwingDecapsulate(kemCiphertext, seed);
    const key = hkdf(sha256, shared, undefined, infoV2(origin, state, kemCiphertext, xwingPublicKey(seed)), 32);
    return chacha20poly1305(key, box.slice(at, at + NONCE), box.slice(0, 1)).decrypt(box.slice(at + NONCE));
  } catch {
    return null;
  }
}

function seal(plain: Uint8Array, recipient: Uint8Array, origin: string, state: string,
  random: (n: number) => Uint8Array): Uint8Array {
  const eph = random(32);
  const epk = secp256k1.getPublicKey(eph, true);
  const key = hkdf(sha256, secp256k1.getSharedSecret(eph, recipient, true).slice(1), epk, info(origin, state), 32);
  const nonce = random(12);
  const ct = chacha20poly1305(key, nonce, epk).encrypt(plain);
  const out = new Uint8Array(45 + ct.length);
  out.set(epk, 0);
  out.set(nonce, 33);
  out.set(ct, 45);
  return out;
}

function open(box: Uint8Array, privateKey: Uint8Array, origin: string, state: string): Uint8Array | null {
  if (box.length < 45 + 16) return null;
  try {
    const epk = box.slice(0, 33);
    const key = hkdf(sha256, secp256k1.getSharedSecret(privateKey, epk, true).slice(1), epk, info(origin, state), 32);
    return chacha20poly1305(key, box.slice(33, 45), epk).decrypt(box.slice(45));
  } catch {
    return null;
  }
}

const defaultRandom = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** Whether an opened account secret, of either version (accountsecret.ts), is this address's. */
function secretOpens(secret: Uint8Array, address: string): boolean {
  try {
    return addressOfPublicKey(compressedPublicKey(secret)) === address;
  } catch {
    return false;
  }
}

/**
 * On the accounts page: the account sealed for the app that asked, as a
 * fragment, in the box version the app's request asked for. The payload's own
 * `v` stays 1: what it holds did not change, the box around it did.
 */
export function sealForApp(account: StoredAccount, appKey: AppKey, origin: string, state: string,
  random: (n: number) => Uint8Array = defaultRandom, openKey: Uint8Array | null = null): string {
  const payload = { v: 1, account, ...(openKey ? { key: toHex(openKey) } : {}) };
  const plain = utf8.encode(JSON.stringify(payload));
  const box = appKey.v === 2 ? sealV2(plain, appKey.kem, origin, state, random) : seal(plain, appKey.pk, origin, state, random);
  return `yamale-handoff=${toBase64Url(box)}&state=${encodeURIComponent(state)}`;
}

/** In an app: where to send the person to sign in with Yamale, remembering the one-time key. */
export function handoffUrl(returnUrl: string, session: KeyStore = globalThis.sessionStorage,
  random: (n: number) => Uint8Array = defaultRandom): string {
  const seed = random(XWING_SEED_BYTES);
  const state = toHex(random(16));
  session.setItem(SESSION_PREFIX_V2 + state, toHex(seed));
  const q = new URLSearchParams({
    kem: toBase64Url(xwingPublicKey(seed)),
    state,
    return: returnUrl,
  });
  seed.fill(0);
  return `${ACCOUNTS_ORIGIN}${ACCOUNTS_PATH}?${q}`;
}

export type Received = 'none' | 'imported' | 'exists' | 'failed';

/**
 * In an app, on load: take an account handed over in the fragment, if there is
 * one, store it, and clear the fragment and the one-time key either way.
 */
export function receiveHandoff(hash: string, origin: string, session: KeyStore = globalThis.sessionStorage,
  store?: KeyStore): { outcome: Received; account?: StoredAccount; key?: Uint8Array } {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const boxed = params.get('yamale-handoff');
  const state = params.get('state');
  if (!boxed || !state) return { outcome: 'none' };
  // A seed under the version 2 prefix opens a version 2 box; a key under the
  // old prefix is a hand-off an older bundle of this app started, and its
  // version 1 box still opens.
  const seedHex = session.getItem(SESSION_PREFIX_V2 + state);
  const privHex = session.getItem(SESSION_PREFIX + state);
  session.removeItem(SESSION_PREFIX_V2 + state);
  session.removeItem(SESSION_PREFIX + state);
  if (!seedHex && !privHex) return { outcome: 'failed' };
  const box = fromBase64Url(boxed);
  const plain = seedHex ? openV2(box, fromHex(seedHex), origin, state) : open(box, fromHex(privHex!), origin, state);
  if (!plain) return { outcome: 'failed' };
  let account: StoredAccount;
  let key: Uint8Array | undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(plain)) as { v: number; account: StoredAccount; key?: string };
    if (parsed.v !== 1 || !parsed.account?.address || !parsed.account?.sealed) return { outcome: 'failed' };
    account = parsed.account;
    if (parsed.key) {
      // Used only if it is the account's own secret: the bare key (version 1)
      // or the key and its post-quantum seed (version 2).
      const k = fromHex(parsed.key);
      if (secretOpens(k, account.address)) key = k;
      else k.fill(0);
    }
  } catch {
    return { outcome: 'failed' };
  }
  const here = readAccount(store);
  if (here) {
    if (here.address === account.address) {
      // This app holds the account sealed as version 1 and is handed it as
      // version 2: the seed comes along, so the copy here is replaced by the
      // newer one. Its flags (protection, sponsorship) stay this app's own.
      if (sealedVersion(here) === 1 && sealedVersion(account) === 2) updateAccount({ sealed: account.sealed }, store);
      return { outcome: 'imported', account, ...(key ? { key } : {}) };
    }
    key?.fill(0);
    return { outcome: 'exists', account };
  }
  writeImportedAccount(account, store);
  return { outcome: 'imported', account, ...(key ? { key } : {}) };
}

/* ------------------------------------------------ in an app, at start-up */

let outcome: Received = 'none';
let handed: { account: StoredAccount; key: Uint8Array } | null = null;

/**
 * Called once before the app renders, so the account is stored before the
 * session reads it. The fragment is cleared, so a reload or a shared link does
 * not carry the box any further.
 */
export function receiveHandoffHere(): Received {
  if (typeof location === 'undefined' || !location.hash.includes('yamale-handoff=')) return outcome;
  try {
    const r = receiveHandoff(location.hash, location.origin);
    outcome = r.outcome;
    if (r.key && r.account) handed = { account: r.account, key: r.key };
  } catch {
    outcome = 'failed';
  }
  history.replaceState(null, '', location.pathname + location.search);
  return outcome;
}

/**
 * The open key a hand-off brought, once: the app holds it in memory as its
 * unlocked session, and it is gone from here.
 */
export function takeHandoffKey(): { account: StoredAccount; key: Uint8Array } | null {
  const h = handed;
  handed = null;
  return h;
}

/** How the last "Sign in with Yamale" ended, for the sign-in screen to say so. */
export const handoffOutcome = (): Received => outcome;

/** Whether this page is a Yamale app the accounts page will send an account to. */
export const canSignInWithYamale = (): boolean =>
  typeof location !== 'undefined' && appOrigin(location.href) !== null;

/** Send the person to sign in with Yamale, and back to this page afterwards. */
export function signInWithYamale(returnPath: string = location.pathname): void {
  location.assign(handoffUrl(location.origin + returnPath));
}
