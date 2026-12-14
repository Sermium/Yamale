/**
 * The post-quantum half of a signed request (post-quantum step 4 part 3,
 * docs/superpowers/specs/2026-12-14-pq-step4-part3-dual-signatures-design.md):
 * an ML-DSA-65 signature by the key the account's seed gives, over the same
 * bytes its secp256k1 signature signs. The servers check it against the key in
 * the account's binding (pqbinding.ts).
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { secretSeed } from './accountsecret.ts';
import { pqKeys } from './pqbinding.ts';

export const REQUEST_CONTEXT = 'yamale-traceability/v1';
export const CUSTODIAN_CONTEXT = 'yamale/custodian/v1';
export const PQ_SIGNATURE_HEADER = 'X-Yamale-PQ-Signature';

export class NoPqSeed extends Error {
  constructor() {
    super('this account has no post-quantum key yet: open it once in any Yamale app');
    this.name = 'NoPqSeed';
  }
}

const utf8 = new TextEncoder();

/** Sign msg with the account's ML-DSA-65 key. `deterministic` is for test vectors only. */
export function pqSign(secret: Uint8Array, msg: Uint8Array, context: string, opts: { deterministic?: boolean } = {}): Uint8Array {
  // secretSeed is a view into the secret: the caller owns it, so it is not zeroed here.
  const seed = secretSeed(secret);
  if (!seed) throw new NoPqSeed();
  const keys = pqKeys(seed);
  try {
    return ml_dsa65.sign(msg, keys.mldsaSecretKey, {
      context: utf8.encode(context), ...(opts.deterministic ? { extraEntropy: false as const } : {}),
    });
  } finally {
    keys.xwingSeed.fill(0);
    keys.mldsaSeed.fill(0);
    keys.mldsaSecretKey.fill(0);
  }
}
