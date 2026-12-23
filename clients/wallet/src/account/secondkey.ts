/**
 * The account's post-quantum seed, on the device that holds its phrase.
 *
 * A phrase gives the classic key only. The post-quantum one was made by the
 * first app that opened the account by its email (Pay or Jewels) and bound to
 * the address on chain, so the Wallet cannot derive it: it receives the sealed
 * account from accounts.yamaletech.com, over the same hand-off the other apps
 * use (shared/account/handoff.ts), and keeps the seed alone.
 *
 * The seed is sealed under THIS Wallet's password, the one asked for at every
 * signature, whatever the password of the Yamale account is. The account that
 * was handed over is never stored here.
 */

import { fromWire, readAccount, toWire, unlockAccount, WrongPassword, type KeyStore, type StoredAccount, type WireSealed } from '../../../shared/account/device.ts';
import { receiveHandoff, type Received } from '../../../shared/account/handoff.ts';
import { secretSeed } from '../../../sdk/src/accountsecret.ts';
import { bindingMatchesSeed, type Binding } from '../../../sdk/src/pqbinding.ts';
import { open, seal } from './seal.ts';

const KEY = 'yamale.wallet.pqseed.v1';

interface Stored {
  address: string;
  /** The ML-DSA-65 public key the seed gives, base64: tells a key the chain has since replaced. */
  publicKey: string;
  sealed: WireSealed;
}

function read(address: string, store: KeyStore): Stored | null {
  try {
    const kept = JSON.parse(store.getItem(KEY) ?? 'null') as Stored | null;
    return kept?.address === address && kept.sealed && typeof kept.publicKey === 'string' ? kept : null;
  } catch {
    return null;
  }
}

/** Whether this device keeps the seed behind this very binding. */
export function keepsKeyOf(binding: Binding, store: KeyStore = localStorage): boolean {
  return read(binding.address, store)?.publicKey === binding.mldsa65_public_key;
}

export async function keepSeed(binding: Binding, seed: Uint8Array, password: string, store: KeyStore = localStorage): Promise<void> {
  const kept: Stored = { address: binding.address, publicKey: binding.mldsa65_public_key, sealed: toWire(await seal(seed, password)) };
  store.setItem(KEY, JSON.stringify(kept));
}

/**
 * The seed, or null when there is none for this address or it does not open.
 * The caller has already opened the vault with this password, so a seed that
 * does not open is a damaged record, and the account signs once as before.
 */
export async function openSeed(address: string, password: string, store: KeyStore = localStorage): Promise<Uint8Array | null> {
  const kept = read(address, store);
  if (!kept) return null;
  try {
    return await open(fromWire(kept.sealed), password);
  } catch {
    return null;
  }
}

export function forgetSeed(store: KeyStore = localStorage): void {
  store.removeItem(KEY);
}

/* ------------------------------------------------------------ the arrival */

export interface Arrival {
  account: StoredAccount;
  /**
   * Whether the account came open, because the person had just signed in on the
   * accounts page: no password is asked for it then. The classic key that came
   * with it is dropped on arrival; only the seed waits here.
   */
  opened: boolean;
  /** The seed of an account that came open; null when it holds none. */
  seed: Uint8Array | null;
}

/** A store that lasts as long as the call: nothing of the account handed over is kept. */
function nowhere(): KeyStore {
  const kept = new Map<string, string>();
  return {
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => { kept.set(k, v); },
    removeItem: (k) => { kept.delete(k); },
  };
}

/** Opens what the accounts page sent back in the fragment, without storing it. */
export function readArrival(hash: string, origin: string, session: KeyStore): { outcome: Received; arrival: Arrival | null } {
  const store = nowhere();
  const { outcome, key } = receiveHandoff(hash, origin, session, store);
  const account = readAccount(store);
  const seed = key ? secretSeed(key)?.slice() ?? null : null;
  key?.fill(0);
  return { outcome, arrival: account ? { account, opened: key !== undefined, seed } : null };
}

export type Refusal =
  /** The account that came has another address than the Wallet's. */
  | 'other-account'
  /** Its copy holds the classic key alone. */
  | 'no-key'
  /** It holds a seed, but not the one the chain knows. */
  | 'other-key'
  /** The password given does not open it. */
  | 'password';

/** The seed inside an arrival, checked against what the chain holds for the Wallet's own address. */
export async function seedFrom(arrival: Arrival, binding: Binding, password: string): Promise<{ seed: Uint8Array } | { refused: Refusal }> {
  if (arrival.account.address !== binding.address) return { refused: 'other-account' };
  let seed = arrival.seed?.slice() ?? null;
  if (!arrival.opened) {
    let secret: Uint8Array;
    try {
      secret = await unlockAccount(arrival.account, password);
    } catch (err) {
      if (err instanceof WrongPassword) return { refused: 'password' };
      throw err;
    }
    seed = secretSeed(secret)?.slice() ?? null;
    secret.fill(0);
  }
  if (!seed) return { refused: 'no-key' };
  if (!bindingMatchesSeed(binding, seed)) {
    seed.fill(0);
    return { refused: 'other-key' };
  }
  return { seed };
}

const NOTHING: ReturnType<typeof readArrival> = { outcome: 'none', arrival: null };
let arrived = NOTHING;

/** As long as an unlocked Wallet stays unlocked: an open seed waits no longer than that. */
const WAIT_MS = 15 * 60 * 1000;

/** Called once before the app renders. The fragment is cleared whatever it held. */
export function receiveSecondKey(): void {
  if (!location.hash.includes('yamale-handoff=')) return;
  try {
    arrived = readArrival(location.hash, location.origin, sessionStorage);
  } catch {
    arrived = { outcome: 'failed', arrival: null };
  }
  history.replaceState(null, '', location.pathname + location.search);
  setTimeout(dropArrival, WAIT_MS);
}

export const secondKeyArrival = (): ReturnType<typeof readArrival> => arrived;

/** Forgets what arrived. Also what locking the Wallet does (vault.ts). */
export function dropArrival(): void {
  arrived.arrival?.seed?.fill(0);
  arrived = NOTHING;
}
