/**
 * The first open (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * section 4): the step that gives an account its post-quantum seed, once, and
 * publishes the binding of its address to the keys that seed gives.
 *
 * It runs whenever an app opens the account with its password, and when an
 * account is created:
 *
 *   1. Look: read the address's binding.
 *   2. Claim: make the seed (a version 1 copy) or reuse this copy's own (a
 *      version 2 one whose claim lapsed), sign the binding and claim it as
 *      pending. A 409 means another copy's seed won.
 *   3. Keep: seal this app's copy again as version 2.
 *   4. Back up (enrolled accounts only): new holdings and a reset copy at both
 *      services, with the second step, keeping the current password. Done by
 *      the app once the person gives the code (pqstate.ts), then 5.
 *   5. Activate: bind the keys on chain (MsgBindPQKeys, since part 4).
 *
 * Opened without the password (biometrics, a hand-off), it only looks: it can
 * neither keep a new seed nor back one up.
 *
 * A binding the API activated between part 3 and part 4 is live but not on
 * chain: at every open (with the password or not) a copy that holds its seed
 * sends it as MsgBindPQKeys, in the background (bindOnChain), until the read
 * route says it is the chain's.
 *
 * Every effect is a parameter, so each branch is tested without a server.
 */

import { parseSecret, secretV2 } from '../../sdk/src/accountsecret.ts';
import { bindingDigest, bindingMatchesSeed, signBinding, type Binding } from '../../sdk/src/pqbinding.ts';
import type { ActivateResult, BindingRead, ClaimResult } from './pqclient.ts';

export type PqOutcome =
  /** The binding is active and this copy holds its seed: version 2 vault boxes open here. */
  | 'ready'
  /** Another copy's seed is (or is about to be) the account's: "set up on another device". */
  | 'elsewhere'
  /** Another copy's claim is pending: nothing made, the next open looks again. */
  | 'waiting'
  /** Nothing could be done now (no password, or the API did not answer): the next open tries again. */
  | 'later'
  /** Claimed and kept; the services need the seed, and the person's second step. */
  | 'backup'
  /** Claimed and kept; the services cannot be reached: "waiting for the backup service". */
  | 'backup-waiting';

export interface FirstOpenInput {
  address: string;
  /** The opened account secret, version 1 or 2. Not zeroed here. */
  secret: Uint8Array;
  /** Which version this app's stored copy is sealed as (device.ts sealedVersion). */
  sealed: 1 | 2 | null;
  enrolled: boolean;
  /** The binding digest the services already hold the seed of (StoredAccount.pqBackup). */
  backedUp?: string;
  /** Just created: the services, if they hold anything, already hold this very secret. */
  fresh?: boolean;
}

export interface FirstOpenDeps {
  read(address: string): Promise<BindingRead>;
  claim(secret: Uint8Array, b: Binding): Promise<ClaimResult>;
  activate(secret: Uint8Array, b: Binding): Promise<ActivateResult>;
  /**
   * Start binding an active binding the API holds but the chain does not, and
   * return at once: the open never waits for it, and a failure is left for the
   * next open. It takes its own copy of the secret if it needs one past the
   * call. Absent where the app cannot send a transaction.
   */
  bindOnChain?: (secret: Uint8Array, b: Binding) => void;
  /** Seal this app's copy again with this secret. Absent when the account was opened without its password. */
  keep?: (secret: Uint8Array) => Promise<void>;
  servicesUp(): Promise<boolean>;
  newSeed(): Uint8Array;
}

export interface FirstOpenResult {
  outcome: PqOutcome;
  /** The secret the app holds from now on: upgraded, unchanged, or back to version 1. */
  secret: Uint8Array;
  /** The binding claimed, when the outcome is 'backup' or 'backup-waiting'. */
  binding?: Binding;
}

function mine(b: Binding, secret: Uint8Array): boolean {
  const seed = parseSecret(secret).seed;
  return seed !== null && bindingMatchesSeed(b, seed);
}

export async function firstOpen(input: FirstOpenInput, deps: FirstOpenDeps): Promise<FirstOpenResult> {
  const { address, secret } = input;
  const parsed = parseSecret(secret);
  const look = await deps.read(address);
  if (look.state === 'unreachable') return { outcome: 'later', secret };

  if (look.state === 'active') {
    if (!mine(look.binding, secret)) return parsed.version === 2 ? lost(input, deps) : { outcome: 'elsewhere', secret };
    // Activated at the API before part 4: the same keys go on chain (spec, "Migration").
    if (!look.onChain) deps.bindOnChain?.(secret, look.binding);
    // A version 2 secret that arrived some other way than this app's copy.
    if (input.sealed !== 2 && deps.keep) await deps.keep(secret);
    return { outcome: 'ready', secret };
  }

  if (look.state === 'pending') {
    if (!mine(look.binding, secret)) return parsed.version === 2 ? lost(input, deps) : { outcome: 'waiting', secret };
    // This copy's own earlier claim: claiming it again renews it.
    const renewed = await deps.claim(secret, signBinding(parsed.key, parsed.seed!));
    if (renewed === 'conflict') return lost(input, deps);
    if (renewed !== 'ok') return { outcome: 'later', secret };
    if (input.sealed !== 2) {
      if (!deps.keep) return { outcome: 'later', secret };
      await deps.keep(secret);
    }
    return afterClaim(input, deps, secret, look.binding);
  }

  // Nothing, or a pending claim that expired. Making or claiming a seed needs
  // the password: a seed this copy could not keep would be lost with the tab.
  if (!deps.keep) return { outcome: 'later', secret };
  const made = parsed.version === 1;
  const next = made ? secretV2(parsed.key, deps.newSeed()) : secret;
  const p = parseSecret(next);
  const binding = signBinding(p.key, p.seed!);
  const claimed = await deps.claim(next, binding);
  if (claimed === 'conflict') {
    if (made) { next.fill(0); return { outcome: 'elsewhere', secret }; }
    return lost(input, deps);
  }
  if (claimed !== 'ok') {
    if (made) next.fill(0);
    return { outcome: 'later', secret };
  }
  // A seed just made is always kept: another tab may already have sealed
  // storage as version 2, and this seed would live only in this tab's memory.
  if (made || input.sealed !== 2) {
    try {
      await deps.keep(next);
    } catch (err) {
      if (made) next.fill(0);
      throw err;
    }
  }
  return afterClaim(input, deps, next, binding);
}

/**
 * A version 2 copy lost its claim (409 on renewal, another account's active or
 * pending binding on a look, or 409 on activation): the seed is discarded, the
 * copy sealed again as version 1, and the open behaves as a version 1 one
 * would. The second look holds a version 1 secret, so the branches that send
 * a version 2 secret here do not apply. A version 1 input can reach it again
 * (afterClaim, if a fresh seed's activation answers 409), but only because a
 * different binding is then live: the next look finds it and answers
 * 'elsewhere' or 'waiting' without claiming, so the recursion is one level
 * deeper at most in practice and each level needs another 409 from the server.
 */
export async function lost(input: FirstOpenInput, deps: FirstOpenDeps): Promise<FirstOpenResult> {
  const v1 = parseSecret(input.secret).key.slice();
  if (deps.keep) await deps.keep(v1);
  // A version 1 secret has no seed, so this cannot come back here.
  return firstOpen({ ...input, secret: v1, sealed: deps.keep ? 1 : input.sealed }, deps);
}

async function afterClaim(input: FirstOpenInput, deps: FirstOpenDeps, secret: Uint8Array, binding: Binding): Promise<FirstOpenResult> {
  if (input.enrolled && !input.fresh && input.backedUp !== bindingDigest(binding)) {
    if (!(await deps.servicesUp())) return { outcome: 'backup-waiting', secret, binding };
    return { outcome: 'backup', secret, binding };
  }
  const done = await activate(deps, secret, binding);
  if (done.outcome === 'elsewhere' && parseSecret(secret).version === 2) {
    // Activation said a different binding is live: this copy's claim lost.
    if (secret !== input.secret) secret.fill(0);
    return lost(input, deps);
  }
  return done;
}

/** Step 5, also run by the app after it has backed the seed up. */
export async function activate(deps: Pick<FirstOpenDeps, 'activate'>, secret: Uint8Array, binding: Binding): Promise<FirstOpenResult> {
  const a = await deps.activate(secret, binding);
  if (a === 'ok') return { outcome: 'ready', secret };
  if (a === 'conflict') return { outcome: 'elsewhere', secret };
  return { outcome: 'later', secret };
}
