/**
 * An account's post-quantum keys, and the binding that ties them to its address
 * (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * sections 1 and 3).
 *
 * One random 32-byte seed, kept inside the account secret and never sent
 * anywhere unsealed, gives two key pairs through HKDF-SHA256 (no salt):
 *
 *   - X-Wing (ML-KEM-768 + X25519), from info "yamale/pq/xwing/v1";
 *   - ML-DSA-65, from info "yamale/pq/mldsa65/v1".
 *
 * Nothing is derived from the secp256k1 key: its public half is on chain, and
 * whatever came from it would fall with it.
 *
 * The binding message is
 *
 *   "yamale/pq-binding/v1" || 0x00 || address || 0x00 || xwing (1,216) || mldsa65 (1,952)
 *
 * signed twice: with the account's secp256k1 key as Cosmos signs (SHA-256,
 * low-S, r‖s), which is what the traceability API checks, and with the ML-DSA
 * key under the context "yamale/pq-binding/v1", which only browsers check.
 * tools/traceabilityapi/pqbinding.go builds the same bytes; both are held to
 * testdata/vectors/pq-account.json.
 */

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { addressOfPublicKey, compressedPublicKey, signArbitrary, toBase64, toHex, verifyArbitrary } from './jewel.ts';
import { XWING_PUBLIC_KEY_BYTES, usableXWingKey, xwingPublicKey } from './xwing.ts';

export const PQ_SEED_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SIGNATURE_BYTES = 3309;
export const SECP256K1_PUBLIC_KEY_BYTES = 33;
export const SECP256K1_SIGNATURE_BYTES = 64;
/** The binding message's domain, and the ML-DSA context string. */
export const BINDING_DOMAIN = 'yamale/pq-binding/v1';

const XWING_INFO = 'yamale/pq/xwing/v1';
const MLDSA_INFO = 'yamale/pq/mldsa65/v1';
const utf8 = new TextEncoder();

export interface PqKeys {
  xwingSeed: Uint8Array;
  xwingPublicKey: Uint8Array;
  mldsaSeed: Uint8Array;
  mldsaSecretKey: Uint8Array;
  mldsaPublicKey: Uint8Array;
}

/** A fresh seed from the platform's secure random source. */
export function newPqSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(PQ_SEED_BYTES));
}

/** Both key pairs a seed gives. The caller zeroes the secret parts it does not keep. */
export function pqKeys(seed: Uint8Array): PqKeys {
  if (seed.length !== PQ_SEED_BYTES) throw new Error(`a post-quantum seed is ${PQ_SEED_BYTES} bytes, got ${seed.length}`);
  const xwingSeed = hkdf(sha256, seed, undefined, utf8.encode(XWING_INFO), 32);
  const mldsaSeed = hkdf(sha256, seed, undefined, utf8.encode(MLDSA_INFO), 32);
  const { publicKey, secretKey } = ml_dsa65.keygen(mldsaSeed);
  return { xwingSeed, xwingPublicKey: xwingPublicKey(xwingSeed), mldsaSeed, mldsaSecretKey: secretKey, mldsaPublicKey: publicKey };
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function bindingMessage(address: string, xwing: Uint8Array, mldsa: Uint8Array): Uint8Array {
  if (xwing.length !== XWING_PUBLIC_KEY_BYTES) throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes`);
  if (mldsa.length !== MLDSA65_PUBLIC_KEY_BYTES) throw new Error(`an ML-DSA-65 public key is ${MLDSA65_PUBLIC_KEY_BYTES} bytes`);
  const zero = new Uint8Array([0]);
  return concat(utf8.encode(BINDING_DOMAIN), zero, utf8.encode(address), zero, xwing, mldsa);
}

/** A binding as the traceability API stores and serves it: every byte string in standard base64. */
export interface Binding {
  address: string;
  secp256k1_public_key: string;
  xwing_public_key: string;
  mldsa65_public_key: string;
  secp256k1_signature: string;
  mldsa65_signature: string;
}

function fromBase64(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The binding of this account's address to the keys its seed gives, signed
 * with both keys. `deterministic` is for test vectors only: it turns off the
 * ML-DSA signature's fresh randomness so the bytes can be pinned.
 */
export function signBinding(signingKey: Uint8Array, seed: Uint8Array, opts: { deterministic?: boolean } = {}): Binding {
  const keys = pqKeys(seed);
  try {
    const pub = compressedPublicKey(signingKey);
    const address = addressOfPublicKey(pub);
    const msg = bindingMessage(address, keys.xwingPublicKey, keys.mldsaPublicKey);
    const mldsaSig = ml_dsa65.sign(msg, keys.mldsaSecretKey, {
      context: utf8.encode(BINDING_DOMAIN), ...(opts.deterministic ? { extraEntropy: false as const } : {}),
    });
    return {
      address,
      secp256k1_public_key: toBase64(pub),
      xwing_public_key: toBase64(keys.xwingPublicKey),
      mldsa65_public_key: toBase64(keys.mldsaPublicKey),
      secp256k1_signature: toBase64(signArbitrary(signingKey, msg)),
      mldsa65_signature: toBase64(mldsaSig),
    };
  } finally {
    keys.xwingSeed.fill(0);
    keys.mldsaSeed.fill(0);
    keys.mldsaSecretKey.fill(0);
  }
}

export type BindingCheck =
  | { ok: true; xwingPublicKey: Uint8Array; mldsaPublicKey: Uint8Array; message: Uint8Array }
  | { ok: false; reason: string };

/**
 * Everything a browser checks before it seals anything to a binding: what the
 * server checks (sizes, the key hashing to the address, the secp256k1
 * signature), and what it does not (the ML-DSA signature, and that the X-Wing
 * key can be sealed to, by the hand-off's own test).
 */
export function verifyBinding(b: Binding, address: string): BindingCheck {
  if (!b || b.address !== address) return { ok: false, reason: 'the binding names another address' };
  const pub = fromBase64(b.secp256k1_public_key);
  const xwing = fromBase64(b.xwing_public_key);
  const mldsa = fromBase64(b.mldsa65_public_key);
  const secpSig = fromBase64(b.secp256k1_signature);
  const mldsaSig = fromBase64(b.mldsa65_signature);
  if (!pub || pub.length !== SECP256K1_PUBLIC_KEY_BYTES || !xwing || xwing.length !== XWING_PUBLIC_KEY_BYTES
    || !mldsa || mldsa.length !== MLDSA65_PUBLIC_KEY_BYTES || !secpSig || secpSig.length !== SECP256K1_SIGNATURE_BYTES
    || !mldsaSig || mldsaSig.length !== MLDSA65_SIGNATURE_BYTES) {
    return { ok: false, reason: 'a key or a signature has the wrong size' };
  }
  let keyAddress: string;
  try {
    keyAddress = addressOfPublicKey(pub);
  } catch {
    return { ok: false, reason: 'the secp256k1 key does not parse' };
  }
  if (keyAddress !== address) return { ok: false, reason: 'the secp256k1 key is not this address’s' };
  const message = bindingMessage(address, xwing, mldsa);
  if (!verifyArbitrary(pub, message, secpSig)) return { ok: false, reason: 'the secp256k1 signature does not match' };
  let mldsaOk = false;
  try {
    mldsaOk = ml_dsa65.verify(mldsaSig, message, mldsa, { context: utf8.encode(BINDING_DOMAIN) });
  } catch {
    mldsaOk = false;
  }
  if (!mldsaOk) return { ok: false, reason: 'the ML-DSA signature does not match' };
  if (!usableXWingKey(xwing)) return { ok: false, reason: 'the X-Wing key cannot be sealed to' };
  return { ok: true, xwingPublicKey: xwing, mldsaPublicKey: mldsa, message };
}

/** Whether a binding names the keys this seed gives: the same binding, whatever its signatures. */
export function bindingMatchesSeed(b: Binding, seed: Uint8Array): boolean {
  const keys = pqKeys(seed);
  try {
    return b.xwing_public_key === toBase64(keys.xwingPublicKey) && b.mldsa65_public_key === toBase64(keys.mldsaPublicKey);
  } finally {
    keys.xwingSeed.fill(0);
    keys.mldsaSeed.fill(0);
    keys.mldsaSecretKey.fill(0);
  }
}

/**
 * SHA-256 of the binding message, in hex: what an activation is signed over
 * (with the address), so it can only activate the binding its sender claimed.
 * Null when the binding's keys do not decode.
 */
export function bindingDigest(b: Binding): string | null {
  const xwing = fromBase64(b.xwing_public_key);
  const mldsa = fromBase64(b.mldsa65_public_key);
  if (!xwing || xwing.length !== XWING_PUBLIC_KEY_BYTES || !mldsa || mldsa.length !== MLDSA65_PUBLIC_KEY_BYTES) return null;
  return toHex(sha256(bindingMessage(b.address, xwing, mldsa)));
}
