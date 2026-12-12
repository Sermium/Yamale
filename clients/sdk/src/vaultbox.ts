/**
 * Card vault box, version 2 (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * section 5): a card secret sealed to a member's X-Wing key from its binding.
 *
 *   0x02 || kem_ciphertext (1,120) || nonce (12) || ChaCha20-Poly1305(card secret (32)) with tag (16)
 *
 * 1,181 bytes, 1,576 characters of standard base64. The key is HKDF-SHA256
 * (no salt) over the X-Wing shared secret, with info
 * "yamale-traceability/cardvault/v2:<jewel>:<member>" || 0x00 || kem_ciphertext
 * || the member's X-Wing public key; the associated data is the version byte.
 * A version 1 box (secp256k1, 93 bytes, 124 characters) is told apart by its
 * length alone, as the traceability API does.
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { toBase64 } from './jewel.ts';
import { XWING_CIPHERTEXT_BYTES, XWING_SEED_BYTES, xwingDecapsulate, xwingEncapsulate, xwingPublicKey } from './xwing.ts';

export const VAULT_BOX_V1_CHARS = 124;
export const VAULT_BOX_V2_BYTES = 1181;
export const VAULT_BOX_V2_CHARS = 1576;
const BOX_V2 = 0x02;
const NONCE = 12;
const CARD_SECRET = 32;
const utf8 = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function fromBase64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const info = (jewelId: string, member: string, kemCiphertext: Uint8Array, xwing: Uint8Array) =>
  concat(utf8.encode(`yamale-traceability/cardvault/v2:${jewelId}:${member}`), new Uint8Array([0]), kemCiphertext, xwing);

/** Which box version a stored box is, by its length; null for neither. */
export function vaultBoxVersion(box: string): 1 | 2 | null {
  return box.length === VAULT_BOX_V1_CHARS ? 1 : box.length === VAULT_BOX_V2_CHARS ? 2 : null;
}

/**
 * Seal a card secret to a member's X-Wing key. `encapsulationRandomness` (64
 * bytes) is for test vectors only; leave it out everywhere else.
 */
export function sealVaultBoxV2(secret: Uint8Array, xwing: Uint8Array, jewelId: string, member: string,
  random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
  encapsulationRandomness?: Uint8Array): string {
  if (secret.length !== CARD_SECRET) throw new Error(`a card secret is ${CARD_SECRET} bytes`);
  const { sharedSecret, cipherText } = xwingEncapsulate(xwing, encapsulationRandomness);
  const key = hkdf(sha256, sharedSecret, undefined, info(jewelId, member, cipherText, xwing), 32);
  sharedSecret.fill(0);
  const header = new Uint8Array([BOX_V2]);
  const nonce = random(NONCE);
  const box = concat(header, cipherText, nonce, chacha20poly1305(key, nonce, header).encrypt(secret));
  key.fill(0);
  return toBase64(box);
}

/** The card secret in a version 2 box, opened with this member's X-Wing seed; null when it does not open. */
export function openVaultBoxV2(box: string, xwingSeed: Uint8Array, jewelId: string, me: string): Uint8Array | null {
  const raw = fromBase64(box);
  if (!raw || raw.length !== VAULT_BOX_V2_BYTES || raw[0] !== BOX_V2 || xwingSeed.length !== XWING_SEED_BYTES) return null;
  const at = 1 + XWING_CIPHERTEXT_BYTES;
  // The shared secret and the key derived from it are zeroed however this ends.
  let shared: Uint8Array | null = null;
  let key: Uint8Array | null = null;
  try {
    const kemCiphertext = raw.slice(1, at);
    shared = xwingDecapsulate(kemCiphertext, xwingSeed);
    key = hkdf(sha256, shared, undefined, info(jewelId, me, kemCiphertext, xwingPublicKey(xwingSeed)), 32);
    shared.fill(0);
    return chacha20poly1305(key, raw.slice(at, at + NONCE), raw.slice(0, 1)).decrypt(raw.slice(at + NONCE));
  } catch {
    return null;
  } finally {
    shared?.fill(0);
    key?.fill(0);
  }
}
