/**
 * The second signature of an account's transactions, for the apps that hold the
 * account secret (Pay and Jewels). ChainSigner asks it before every transaction.
 *
 * The chain is asked each time rather than remembered: the answer changes when
 * an open binds the keys, and governance can clear a binding. It costs one read
 * from the node the transaction is about to go to.
 */

import { secretSeed } from '../../sdk/src/accountsecret.ts';
import { readBoundKeys } from '../../sdk/src/pqchain.ts';
import { bindingMatchesSeed } from '../../sdk/src/pqbinding.ts';
import { NoPqSeed, pqSign } from '../../sdk/src/pqsign.ts';
import { PQ_TX_CONTEXT, type PqCosigner } from '../../sdk/src/pqtx.ts';

/** Lends the account secret to `use`, which must not keep it. */
export type WithSecret = <T>(use: (secret: Uint8Array) => T | Promise<T>) => Promise<T>;

export function pqCosigner(withSecret: WithSecret, read: typeof readBoundKeys = readBoundKeys): PqCosigner {
  return {
    async ready(address) {
      // Before the chain is asked: lending the secret waits for a first open
      // that may be binding the keys at this moment, and an account with no
      // seed at all (a phrase account) needs no answer from the chain.
      try {
        if (!(await withSecret((secret) => secretSeed(secret) !== null))) return false;
      } catch (err) {
        if (err instanceof NoPqSeed) return false;
        throw err;
      }
      const bound = await read(address);
      // Not knowing is not "no": once the chain requires both signatures, one
      // alone would be refused for a reason that has nothing to do with it.
      if (!bound.ok) throw new Error(`network request failed: ${bound.detail}`);
      const binding = bound.value;
      if (!binding) return false;
      // A device that holds no seed, or another one than the account bound,
      // cannot make this signature. The transaction goes with the classic one,
      // and the chain says whether that is enough.
      return withSecret((secret) => {
        const seed = secretSeed(secret);
        return seed !== null && bindingMatchesSeed(binding, seed);
      });
    },
    sign: (signBytes) => withSecret((secret) => pqSign(secret, signBytes, PQ_TX_CONTEXT)),
  };
}
