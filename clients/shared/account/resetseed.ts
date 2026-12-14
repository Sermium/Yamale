/**
 * The post-quantum seed a reset gives a version 1 account, kept across reloads
 * and tabs (reset.ts finishReset; clients/accounts/src/Reset.tsx).
 *
 * finishReset claims the address's binding with the new seed before it sends
 * the password change. If the tab closes between the two, a lost seed means
 * the next attempt claims with another seed and meets a 409 for up to a week,
 * with the password already gone. So the seed is stored BEFORE the claim, sealed
 * under a key only the reset itself can produce: the account key its two
 * released halves open (the same on every retry of this reset), and the
 * reset's id. A blob that does not open under them is ignored.
 *
 * Storage item: `yamale.reset.pqseed.<reset id>` = "v1." + base64(nonce || AES-256-GCM).
 */

import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { newPqSeed } from '../../sdk/src/pqbinding.ts';

const utf8 = new TextEncoder();
const PREFIX = 'v1.';
const INFO = 'yamale/reset/pq-seed-store/v1';

/** What localStorage offers, so tests need no browser. */
export type SeedStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const seedItemName = (resetId: string) => `yamale.reset.pqseed.${resetId}`;

const storeKey = (accountKey: Uint8Array, resetId: string) => hkdf(sha256, accountKey, utf8.encode(resetId), utf8.encode(INFO), 32);

/** The seed sealed for storage. */
export function sealSeed(seed: Uint8Array, accountKey: Uint8Array, resetId: string): string {
  const k = storeKey(accountKey, resetId);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ct = gcm(k, nonce, utf8.encode(resetId)).encrypt(seed);
  k.fill(0);
  const blob = new Uint8Array(12 + ct.length);
  blob.set(nonce);
  blob.set(ct, 12);
  let bin = '';
  for (const b of blob) bin += String.fromCharCode(b);
  return PREFIX + btoa(bin);
}

/** The seed again; null when the blob is not this reset's, is damaged, or the key is another. */
export function unsealSeed(blob: string, accountKey: Uint8Array, resetId: string): Uint8Array | null {
  if (!blob.startsWith(PREFIX)) return null;
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(blob.slice(PREFIX.length)), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  if (raw.length < 12 + 16) return null;
  const k = storeKey(accountKey, resetId);
  try {
    const seed = gcm(k, raw.subarray(0, 12), utf8.encode(resetId)).decrypt(raw.subarray(12));
    return seed.length === 32 ? seed : null;
  } catch {
    return null;
  } finally {
    k.fill(0);
  }
}

/** Keep the seed for this reset. False when the storage refused it. */
export function storeResetSeed(storage: SeedStorage, resetId: string, accountKey: Uint8Array, seed: Uint8Array): boolean {
  try {
    storage.setItem(seedItemName(resetId), sealSeed(seed, accountKey, resetId));
    return true;
  } catch {
    return false;
  }
}

/** The stored seed, or null when there is none or it does not open. */
export function loadResetSeed(storage: SeedStorage, resetId: string, accountKey: Uint8Array): Uint8Array | null {
  try {
    const blob = storage.getItem(seedItemName(resetId));
    return blob ? unsealSeed(blob, accountKey, resetId) : null;
  } catch {
    return null;
  }
}

export function forgetResetSeed(storage: SeedStorage, resetId: string): void {
  try { storage.removeItem(seedItemName(resetId)); } catch { /* nothing kept */ }
}

/**
 * The seed to finish this reset with: the stored one when it opens, otherwise
 * a new one, stored before it is returned (so a crash after the claim finds it).
 * The caller owns, and zeroes, the returned array.
 */
export function seedForReset(storage: SeedStorage, resetId: string, accountKey: Uint8Array): Uint8Array {
  const kept = loadResetSeed(storage, resetId, accountKey);
  if (kept) return kept;
  const seed = newPqSeed();
  storeResetSeed(storage, resetId, accountKey, seed);
  return seed;
}
