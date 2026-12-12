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
import { x25519 } from '@noble/curves/ed25519.js';
import { shake256 } from '@noble/hashes/sha3.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';

export const XWING_SEED_BYTES = 32;
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;
/** The encapsulation randomness X-Wing draws (the draft's eseed). */
export const XWING_ENCAPSULATION_RANDOMNESS_BYTES = 64;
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

/**
 * Encapsulate to an X-Wing public key. `randomness` is for test vectors only:
 * 64 fixed bytes make the ciphertext reproducible. Everything else leaves it
 * out and the library draws it from the platform's secure random source.
 */
export function xwingEncapsulate(publicKey: Uint8Array, randomness?: Uint8Array): { sharedSecret: Uint8Array; cipherText: Uint8Array } {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  if (randomness !== undefined && randomness.length !== XWING_ENCAPSULATION_RANDOMNESS_BYTES) {
    throw new Error(`X-Wing encapsulation randomness is ${XWING_ENCAPSULATION_RANDOMNESS_BYTES} bytes, got ${randomness.length}`);
  }
  const { sharedSecret, cipherText } = randomness === undefined
    ? ml_kem768_x25519.encapsulate(publicKey)
    : ml_kem768_x25519.encapsulate(publicKey, randomness);
  return { sharedSecret, cipherText };
}

/**
 * Whether anything can be sealed to this X-Wing key. Go's
 * xwing.ValidatePublicKey refuses a low-order X25519 half by a trial agreement;
 * noble's x25519 throws on a low-order point, so the same trial refuses the same
 * keys here. The trial encapsulation refuses an ML-KEM half that cannot be used.
 * Shared by the hand-off (an app's one-time key) and the binding (an account's key).
 */
export function usableXWingKey(key: Uint8Array): boolean {
  if (key.length !== XWING_PUBLIC_KEY_BYTES) return false;
  try {
    x25519.getSharedSecret(x25519.utils.randomSecretKey(), xwingX25519Part(key));
    xwingEncapsulate(key);
    return true;
  } catch {
    return false;
  }
}

export function xwingDecapsulate(cipherText: Uint8Array, seed: Uint8Array): Uint8Array {
  if (cipherText.length !== XWING_CIPHERTEXT_BYTES) {
    throw new Error(`an X-Wing ciphertext is ${XWING_CIPHERTEXT_BYTES} bytes, got ${cipherText.length}`);
  }
  return ml_kem768_x25519.decapsulate(cipherText, seed);
}
