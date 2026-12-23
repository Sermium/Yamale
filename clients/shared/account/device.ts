/**
 * The account on this device, shared by every Yamale app.
 *
 * Every app (traceability, pay, the wallet…) holds the same kind of account and
 * signs in through the same custodian and recovery services, so one email and
 * password reach the same key, the same address, and so the same identifier
 * and profile everywhere. Storage is per origin: each app keeps its own sealed
 * copy under the one key name below.
 *
 * One secp256k1 key, made here, sealed under the person's password with the
 * wallet's own seal (Argon2id, then XChaCha20-Poly1305), and kept in this
 * origin's storage. The key never leaves the device unsealed. Opening it
 * takes the password, every time the tab is reopened.
 *
 * No seed phrase. If the person also enrols the account with the custodian
 * and recovery services (session.tsx, protect), a lost phone can be recovered
 * through the platform's operator-run recovery. A forgotten password is reset
 * through both services after a 72-hour notice (reset.ts), from the reset copy
 * the device leaves with them.
 */

import { secp256k1 } from '@noble/curves/secp256k1';

import { open, seal, WrongSeal, type Sealed } from '../../wallet/src/account/seal.ts';
import { parseSecret, sealedSecretVersion, secretV2 } from '../../sdk/src/accountsecret.ts';
import { canonicalEmail } from '../../wallet/src/account/deposit.ts';
import { addressOfPublicKey, compressedPublicKey, fromBase64Url, toBase64Url } from '../../sdk/src/jewel.ts';

export interface KeyStore {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

export interface WireSealed { salt: string; nonce: string; ciphertext: string; time: number; memory: number; threads: number }

export interface StoredAccount {
  address: string;
  email: string;
  sealed: WireSealed;
  createdAt: string;
  protection: 'none' | 'enrolled';
  /** Whether the platform pays this account's network fees (traceability's sponsor). */
  sponsored: boolean;
  /**
   * The version of the sponsor's message list this account was granted. The
   * API re-grants an older list once, so an account sponsored before claims
   * existed asks again. Absent in accounts stored before it existed.
   */
  sponsorList?: number;
  /** Whether this device has left a reset copy of the key with both services (reset.ts). */
  resetCopy?: boolean;
  /**
   * The binding (SHA-256 of its message, hex; sdk pqbinding.ts) whose seed both
   * account services already hold, so a later open does not back it up a second
   * time (pqfirstopen.ts). Absent until the first back-up.
   */
  pqBackup?: string;
}

export const MIN_PASSWORD = 10;
export const ACCOUNT_EXISTS = 'this device already holds an account; forget it first';
const KEY = 'yamale.account';
// Where traceability kept it before the account was shared; moved on first read.
const LEGACY_KEY = 'yamale.traceability.account';

export class WrongPassword extends Error {
  constructor() { super('That password does not open this account.'); this.name = 'WrongPassword'; }
}

function browserStore(): KeyStore {
  return globalThis.localStorage;
}

export const toWire = (s: Sealed): WireSealed => ({
  salt: toBase64Url(s.salt), nonce: toBase64Url(s.nonce), ciphertext: toBase64Url(s.ciphertext),
  time: s.time, memory: s.memory, threads: s.threads,
});
export const fromWire = (w: WireSealed): Sealed => ({
  salt: fromBase64Url(w.salt), nonce: fromBase64Url(w.nonce), ciphertext: fromBase64Url(w.ciphertext),
  time: w.time, memory: w.memory, threads: w.threads,
});

export function readAccount(store: KeyStore = browserStore()): StoredAccount | null {
  try {
    let raw = store.getItem(KEY);
    if (raw === null) {
      raw = store.getItem(LEGACY_KEY);
      if (raw !== null) {
        store.setItem(KEY, raw);
        store.removeItem(LEGACY_KEY);
      }
    }
    return raw ? (JSON.parse(raw) as StoredAccount) : null;
  } catch {
    return null;
  }
}

/**
 * Stores an account carried over from the app's previous address
 * (loyalty.yamaletech.com, see movein.ts). It is the sealed form only: the
 * password never travelled. Refuses to replace an account already here.
 */
export function writeImportedAccount(acct: StoredAccount, store: KeyStore = browserStore()): void {
  if (readAccount(store) !== null) throw new Error(ACCOUNT_EXISTS);
  store.setItem(KEY, JSON.stringify(acct));
  if (readAccount(store)?.address !== acct.address) {
    store.removeItem(KEY);
    throw new Error('the carried account does not read back');
  }
}

function write(account: StoredAccount, store: KeyStore): void {
  store.setItem(KEY, JSON.stringify(account));
}

export async function adoptKey(privateKey: Uint8Array, email: string, password: string,
  store: KeyStore = browserStore()): Promise<StoredAccount> {
  if (password.length < MIN_PASSWORD) throw new Error(`a password needs at least ${MIN_PASSWORD} characters`);
  const account: StoredAccount = {
    address: addressOfPublicKey(compressedPublicKey(privateKey)),
    email: canonicalEmail(email),
    sealed: toWire(await seal(privateKey, password)),
    createdAt: new Date().toISOString(),
    protection: 'none',
    sponsored: false,
  };
  write(account, store);
  return account;
}

/**
 * A new account. Its `privateKey` is the account secret, version 2
 * (sdk/src/accountsecret.ts): the secp256k1 key and a post-quantum seed made
 * together, so a new account never needs the first open's upgrade.
 */
export async function createAccount(email: string, password: string, store: KeyStore = browserStore(),
  newKey: () => Uint8Array = () => secp256k1.utils.randomPrivateKey(),
  newSeed: () => Uint8Array = () => crypto.getRandomValues(new Uint8Array(32))): Promise<{ account: StoredAccount; privateKey: Uint8Array }> {
  if (readAccount(store)) throw new Error(ACCOUNT_EXISTS);
  if (password.length < MIN_PASSWORD) throw new Error(`a password needs at least ${MIN_PASSWORD} characters`);
  const key = newKey();
  const seed = newSeed();
  const privateKey = secretV2(key, seed);
  key.fill(0);
  seed.fill(0);
  return { account: await adoptKey(privateKey, email, password, store), privateKey };
}

export async function unlockAccount(account: StoredAccount, password: string): Promise<Uint8Array> {
  let key: Uint8Array;
  try {
    key = await open(fromWire(account.sealed), password);
  } catch (err) {
    if (err instanceof WrongSeal) throw new WrongPassword();
    throw err;
  }
  // Version 1 (the bare key) or version 2 (the key and its seed); any other
  // shape is not this account, whatever opened it.
  try {
    parseSecret(key);
  } catch {
    key.fill(0);
    throw new WrongPassword();
  }
  if (addressOfPublicKey(compressedPublicKey(key)) !== account.address) {
    key.fill(0);
    throw new WrongPassword();
  }
  return key;
}

/**
 * Which version of the account secret this copy holds, read from the sealed
 * length without the password: 1 (48 bytes sealed), 2 (81), null for neither.
 */
export function sealedVersion(account: StoredAccount): 1 | 2 | null {
  try {
    return sealedSecretVersion(fromBase64Url(account.sealed.ciphertext).length);
  } catch {
    return null;
  }
}

/**
 * Seal the stored account again under a new password, after a reset or a
 * change. Everything else about it stays as it was.
 *
 * What is sealed is a copy taken before anything is awaited: the caller's
 * array may be zeroed while Argon2 runs (an app locking zeroes the key it
 * holds), and sealing zeros would lock the account out of this device.
 */
export async function resealAccount(privateKey: Uint8Array, password: string,
  store: KeyStore = browserStore()): Promise<StoredAccount> {
  if (password.length < MIN_PASSWORD) throw new Error(`a password needs at least ${MIN_PASSWORD} characters`);
  const secret = privateKey.slice();
  try {
    const current = readAccount(store);
    if (!current || addressOfPublicKey(compressedPublicKey(secret)) !== current.address) {
      throw new Error('this key is not the account on this device');
    }
    const next = { ...current, sealed: toWire(await seal(secret, password)) };
    write(next, store);
    return next;
  } finally {
    secret.fill(0);
  }
}

/**
 * The sponsor's message list version to record from its answer to a
 * sponsorship request (traceabilityapi ownerList, the answer's "list"). It is
 * the API's number, never the app's own idea of it: an app built against
 * another list would otherwise record an allowance it was not given. An answer
 * without one (an API that predates it) gives undefined, recorded as no list,
 * which reads as stale, so the next activation asks the sponsor again.
 */
export function sponsorListOf(answer: unknown): number | undefined {
  const list = (answer as { list?: unknown } | null)?.list;
  return typeof list === 'number' && Number.isSafeInteger(list) && list > 0 ? list : undefined;
}

export function updateAccount(patch: Partial<StoredAccount>, store: KeyStore = browserStore()): StoredAccount {
  const current = readAccount(store);
  if (!current) throw new Error('no account on this device');
  const next = { ...current, ...patch, address: current.address };
  write(next, store);
  return next;
}

export function forgetAccount(store: KeyStore = browserStore()): void {
  store.removeItem(KEY);
}
