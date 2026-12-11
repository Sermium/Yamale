/**
 * X-Wing, the hybrid KEM combining ML-KEM-768 with X25519, for the browser.
 *
 * The browser half of `xwing/xwing.go`. Both are held to the draft's own
 * vectors (testdata/vectors/xwing-draft.json), and the envelopes they build to
 * testdata/vectors/confidentiality-hybrid.json.
 *
 * The private key is a 32-byte seed. SHAKE256 expands it; its last 32 bytes are
 * an ordinary X25519 private key whose public key is the last 32 bytes of the
 * X-Wing public key, so one seed opens classical and hybrid blocks alike.
 */
import { shake256 } from '@noble/hashes/sha3.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';

export const XWING_SEED_BYTES = 32;
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;
const MLKEM768_PUBLIC_KEY_BYTES = 1184;

export function newXWingSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(XWING_SEED_BYTES));
}

export function xwingPublicKey(seed: Uint8Array): Uint8Array {
  if (seed.length !== XWING_SEED_BYTES) throw new Error(`an X-Wing seed is ${XWING_SEED_BYTES} bytes, got ${seed.length}`);
  return ml_kem768_x25519.getPublicKey(seed);
}

/** The X25519 private key inside a seed (bytes 64..96 of SHAKE256(seed, 96)). */
export function xwingX25519Private(seed: Uint8Array): Uint8Array {
  if (seed.length !== XWING_SEED_BYTES) throw new Error(`an X-Wing seed is ${XWING_SEED_BYTES} bytes, got ${seed.length}`);
  return shake256(seed, { dkLen: 96 }).slice(64, 96);
}

/** The X25519 half of an X-Wing public key. */
export function xwingX25519Part(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  return publicKey.slice(MLKEM768_PUBLIC_KEY_BYTES);
}

export function xwingEncapsulate(publicKey: Uint8Array): { sharedSecret: Uint8Array; cipherText: Uint8Array } {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  const { sharedSecret, cipherText } = ml_kem768_x25519.encapsulate(publicKey);
  return { sharedSecret, cipherText };
}

export function xwingDecapsulate(cipherText: Uint8Array, seed: Uint8Array): Uint8Array {
  if (cipherText.length !== XWING_CIPHERTEXT_BYTES) {
    throw new Error(`an X-Wing ciphertext is ${XWING_CIPHERTEXT_BYTES} bytes, got ${cipherText.length}`);
  }
  return ml_kem768_x25519.decapsulate(cipherText, seed);
}
