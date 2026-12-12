/**
 * The account secret: what every format that carries an account holds
 * (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md, section 2).
 *
 *   version 1: the bare secp256k1 private key (32 bytes);
 *   version 2: 0x02 || secp256k1 private key (32) || post-quantum seed (32), 65 bytes.
 *
 * Any other length, or 65 bytes not starting with 0x02, is refused. A function
 * that needs only the signing key takes the 32 bytes after the version byte
 * (signingKey), so code that signs keeps working whichever version it holds.
 */

export const SECRET_V1_BYTES = 32;
export const SECRET_V2_BYTES = 65;
export const SECRET_V2 = 0x02;
/** A secret sealed by ChaCha20-Poly1305 or XChaCha20-Poly1305 grows by the 16-byte tag. */
const TAG = 16;

export interface AccountSecret {
  version: 1 | 2;
  /** The secp256k1 private key: a view into the secret, not a copy. */
  key: Uint8Array;
  /** The post-quantum seed (version 2), a view into the secret; null in version 1. */
  seed: Uint8Array | null;
}

export class NotAnAccountSecret extends Error {
  constructor(length: number) {
    super(`an account secret is 32 bytes, or 65 bytes starting with 0x02; got ${length}`);
    this.name = 'NotAnAccountSecret';
  }
}

export function parseSecret(secret: Uint8Array): AccountSecret {
  if (secret.length === SECRET_V1_BYTES) return { version: 1, key: secret, seed: null };
  if (secret.length === SECRET_V2_BYTES && secret[0] === SECRET_V2) {
    return { version: 2, key: secret.subarray(1, 33), seed: secret.subarray(33, 65) };
  }
  throw new NotAnAccountSecret(secret.length);
}

/** The 32-byte signing key inside either version, as a view: zeroing the secret zeroes it too. */
export function signingKey(secret: Uint8Array): Uint8Array {
  return parseSecret(secret).key;
}

/** The post-quantum seed, or null for a version 1 secret. */
export function secretSeed(secret: Uint8Array): Uint8Array | null {
  return parseSecret(secret).seed;
}

/** A version 2 secret from a signing key and a seed, as a new array. */
export function secretV2(key: Uint8Array, seed: Uint8Array): Uint8Array {
  if (key.length !== 32 || seed.length !== 32) throw new Error('a version 2 secret is a 32-byte key and a 32-byte seed');
  const out = new Uint8Array(SECRET_V2_BYTES);
  out[0] = SECRET_V2;
  out.set(key, 1);
  out.set(seed, 33);
  return out;
}

/** Which version a sealed secret holds, from the sealed length alone (secret + 16-byte tag); null for neither. */
export function sealedSecretVersion(sealedBytes: number): 1 | 2 | null {
  return sealedBytes === SECRET_V1_BYTES + TAG ? 1 : sealedBytes === SECRET_V2_BYTES + TAG ? 2 : null;
}
