/**
 * The signed-in state: which account this device holds, whether its key is
 * open in memory, and the one way the app sends a transaction.
 *
 * The key lives in a ref, not in React state, so it never reaches a devtools
 * snapshot or a re-render log. It is dropped after ten minutes without use,
 * and on lock or reload.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DirectSecp256k1Wallet } from '@cosmjs/proto-signing';
import { ChainSigner, JEWEL_GAS, type EncodeObject, type SubmitResult } from '@yamale/chain';

import { enrol, servicesAvailable, type EmailCode } from '../../../wallet/src/account/enrol.ts';
import { forgetEnrolment, rememberEnrolment } from '../../../wallet/src/account/stored.ts';
import { requestSponsorship, sponsorInfo } from '../api.ts';
import { API, CHAIN_ID, GAS_PRICE, RPC_ENDPOINT, SERVICES } from '../config.ts';
import {
  ACCOUNT_EXISTS, adoptKey, createAccount, forgetAccount, readAccount, unlockAccount, updateAccount, type StoredAccount,
} from '../../../shared/account/device.ts';
import { protectionOutcome } from '../../../shared/account/protection.ts';
import { takeHandoffKey } from '../../../shared/account/handoff.ts';
import { addressOfPublicKey, compressedPublicKey } from '../../../sdk/src/jewel.ts';
import { isCodeRefusal } from '../../../shared/account/signin.ts';
import { depositResetCopy } from '../../../shared/account/reset.ts';
import { pqCosigner } from '../../../shared/account/pqcosigner.ts';
import {
  forgetPq, heldSecret, lookOnly, startFirstOpen, subscribePq, waitForFirstOpen, type PqContext,
} from '../../../shared/account/pqstate.ts';
import { secretSeed, signingKey } from '../../../sdk/src/accountsecret.ts';

/** The sponsor's current message list version (traceabilityapi ownerList); 5 carries MsgBindPQKeys. */
export const SPONSOR_LIST = 5;
import { sessionAccountState } from './sessionState.ts';

const IDLE_MS = 10 * 60 * 1000;

/**
 * The first open of post-quantum step 4 (shared/account/pqstate.ts) runs with
 * this. Activation is the transaction MsgBindPQKeys, signed by the account and
 * paid by the sponsor, as the owner's other messages are (submitAsOwner).
 */
const pqContext = (): PqContext => ({
  services: SERVICES, chainId: CHAIN_ID, lang: document.documentElement.lang || 'en',
  chain: { rpcUrl: RPC_ENDPOINT, sponsorUrl: `${API}/v1/sponsor`, sponsorList: SPONSOR_LIST, gasPrice: GAS_PRICE },
});

export interface Session {
  account: StoredAccount | null;
  address: string | null;
  unlocked: boolean;
  sponsor: string | null;
  create(email: string, password: string): Promise<void>;
  unlock(password: string): Promise<void>;
  /** Open the account with its secret, from biometrics; false when it is not this account's. */
  unlockWithKey(key: Uint8Array): boolean;
  lock(): void;
  forget(): void;
  /** Re-reads the account from this device's storage, locked. For an account written by another route after mount. */
  refresh(): void;
  adopt(privateKey: Uint8Array, email: string, password: string): Promise<void>;
  /**
   * The open account secret, version 1 or 2 (sdk/src/accountsecret.ts).
   * Everything that signs takes its signing key itself; the card vault also
   * reads the post-quantum seed from it.
   */
  withKey<T>(use: (key: Uint8Array) => T): T;
  /**
   * The account secret for a signed API request, once the first open in flight
   * (which claims the post-quantum binding) is over. Everything that signs a
   * request to an API goes through this; withKey stays for the chain wallet
   * and the card vault's key agreement, which need no binding.
   */
  withSecret<T>(use: (secret: Uint8Array) => T | Promise<T>): Promise<T>;
  submit(messages: EncodeObject[], granter: string | null): Promise<SubmitResult>;
  submitAsOwner(messages: EncodeObject[]): Promise<SubmitResult>;
  ensureSponsored(): Promise<'sponsored' | 'unavailable' | 'refused' | 'no-pq-key'>;
  /** Throws WrongPassword when the password does not open this account's key. */
  /** 'code' when the email code is missing, wrong or expired: ask for it again. */
  protect(password: string, emailCode?: EmailCode): Promise<'enrolled' | 'unavailable' | 'email-in-use' | 'code'>;
  /**
   * The automatic save of an account that exists only on this device, started
   * when it is unlocked: nobody should have to find a button for it.
   */
  saving: 'idle' | 'busy' | 'failed' | 'unavailable' | 'email-in-use';
}

/** Owners hold no coins: without the platform's allowance an owner cannot act. */
export class SponsorshipUnavailable extends Error {
  constructor(public readonly state: 'unavailable' | 'refused' | 'no-pq-key') {
    super(`fees cannot be sponsored: ${state}`);
    this.name = 'SponsorshipUnavailable';
  }
}

const SessionContext = createContext<Session | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<StoredAccount | null>(() => sessionAccountState().account);
  const [unlocked, setUnlocked] = useState(false);
  const [sponsor, setSponsor] = useState<string | null>(null);
  const [saving, setSaving] = useState<Session['saving']>('idle');
  // The granter as of now, read by submitAsOwner. State alone would hand a
  // closure the value from the render it was created in.
  const sponsorRef = useRef<string | null>(null);
  const key = useRef<Uint8Array | null>(null);
  // The first open in flight. Every signed request needs the account's binding
  // (the API refuses one without), and a new account's binding is claimed there.
  const firstOpenRef = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => { sponsorInfo().then((g) => { sponsorRef.current = g; setSponsor(g); }); }, []);

  const lock = useCallback(() => {
    window.clearTimeout(timer.current);
    key.current?.fill(0);
    key.current = null;
    forgetPq();
    setUnlocked(false);
  }, []);

  const touch = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(lock, IDLE_MS);
  }, [lock]);

  // A forgotten password is reset from the copy the device leaves with both
  // services (shared/account/reset.ts). Left once per account, in the
  // background, the first time the open key is in hand after it is enrolled.
  const leaveResetCopy = useCallback((k: Uint8Array) => {
    const current = readAccount();
    if (!current || current.protection !== 'enrolled' || current.resetCopy) return;
    const copy = k.slice();
    void depositResetCopy(SERVICES, current.email, copy)
      .then((ok) => { if (ok) setAccount(updateAccount({ resetCopy: true })); })
      .catch(() => undefined)
      .finally(() => copy.fill(0));
  }, []);

  const hold = useCallback((k: Uint8Array) => {
    key.current?.fill(0); key.current = k; setUnlocked(true); touch(); leaveResetCopy(k);
  }, [touch, leaveResetCopy]);

  // A held version 2 secret whose seed lost (outcome 'elsewhere') is replaced
  // by its 32-byte key at once: the stored copy is version 1 or soon will be,
  // and nothing may be handed off, resealed or enrolled with the dead seed.
  // withKey and ensureSponsored read through the same guard, so a read between
  // the outcome and the subscriber cannot see the old one.
  const held = useCallback((): Uint8Array | null => {
    if (key.current) key.current = heldSecret(key.current);
    return key.current;
  }, []);
  useEffect(() => subscribePq(() => { held(); }), [held]);

  // The first open, in the background, with the password just proven. The
  // account may come back as version 2 (or, having lost a race, as version 1):
  // the new secret replaces the one held, and the copy on this device was
  // already sealed again by pqstate.
  const firstOpen = useCallback((opened: Uint8Array, password: string, fresh = false) => {
    firstOpenRef.current = startFirstOpen(opened, password, pqContext(), { fresh }).then((next) => {
      if (next !== opened) {
        if (key.current === opened) { key.current = next; opened.fill(0); } else next.fill(0);
      }
      held();
      setAccount(readAccount());
    }).catch(() => undefined);
  }, [held]);

  // An account handed over by accounts.yamaletech.com right after signing in
  // there brings its open key: it opens at once, in memory only.
  useEffect(() => {
    const handed = takeHandoffKey();
    if (!handed) return;
    const here = readAccount();
    if (here && here.address === handed.account.address) {
      setAccount(here);
      hold(handed.key);
      void lookOnly(handed.key, pqContext());
    } else handed.key.fill(0);
  }, [hold]);

  const withKey = useCallback(<T,>(use: (k: Uint8Array) => T): T => {
    const k = held();
    if (!k) throw new Error('locked');
    touch();
    return use(k);
  }, [touch, held]);

  // Both wait for the first open at most FIRST_OPEN_WAIT_MS (pqstate.ts): a
  // stalled one must not hold a signed call for ever. Whatever secret is held
  // then signs; a version 1 one gets the usual refusal.
  const withSecret = useCallback(async <T,>(use: (secret: Uint8Array) => T | Promise<T>): Promise<T> => {
    await waitForFirstOpen(firstOpenRef.current);
    const k = held();
    if (!k) throw new Error('locked');
    touch();
    return use(k);
  }, [touch, held]);

  const ensureSponsored = useCallback(async () => {
    const current = readAccount();
    if (!current || !held()) return 'refused' as const;
    if (current.sponsored && (current.sponsorList ?? 1) >= SPONSOR_LIST) return 'sponsored' as const;
    // The binding is claimed before the first signed request. A secret that is
    // still version 1 once the first open is over has none (no network, or
    // another copy's key won): the API would refuse the request, so none is sent.
    await waitForFirstOpen(firstOpenRef.current);
    const k = held();
    if (!k) return 'refused' as const;
    if (secretSeed(k) === null) return 'no-pq-key' as const;
    const out = await requestSponsorship(k, current.address, CHAIN_ID);
    if (out.ok) {
      // The API's list, not SPONSOR_LIST: an answer without one is recorded as
      // stale, so the next ensureSponsored asks again and is re-granted.
      setAccount(updateAccount({ sponsored: true, sponsorList: out.list }));
      sponsorRef.current = out.granter;
      setSponsor(out.granter);
      return 'sponsored' as const;
    }
    return out.status === 0 || out.status >= 500 ? 'unavailable' as const : 'refused' as const;
  }, []);

  const protect = useCallback(async (password: string, emailCode?: EmailCode) => {
    const current = readAccount();
    if (!current || !held()) throw new Error('locked');
    // The password sealed into the service copies must be the one that opens
    // this key; a typo would seal them under a password nobody set.
    (await unlockAccount(current, password)).fill(0);
    if (!(await servicesAvailable(SERVICES))) return 'unavailable' as const;
    const k = held();
    if (!k) throw new Error('locked');
    let done;
    try {
      done = await enrol(k, current.email, password, SERVICES, fetch, emailCode);
    } catch (err) {
      if (isCodeRefusal(err)) return 'code' as const;
      throw err;
    }
    // Only brand-new keys are enrolled here, so a 409 is another key's copies.
    if (protectionOutcome(done) === 'email-in-use') return 'email-in-use' as const;
    rememberEnrolment({ address: done.address, email: current.email, holding: done.deviceHolding,
      enrolledAt: new Date().toISOString() });
    setAccount(updateAccount({ protection: 'enrolled' }));
    const after = held();
    if (after) leaveResetCopy(after);
    return 'enrolled' as const;
  }, [leaveResetCopy, held]);

  const submitWith = useCallback(async (messages: EncodeObject[], granter: string | null) => {
    const wallet = await withKey((k) => DirectSecp256k1Wallet.fromKey(signingKey(k).slice(), 'yml'));
    const signer = new ChainSigner(wallet, {
      rpcUrl: RPC_ENDPOINT, chainId: CHAIN_ID, gasPrice: GAS_PRICE, cosigner: pqCosigner(withSecret),
      ...(granter ? { feeGranter: granter } : {}),
    });
    try {
      return await signer.submit(messages, '', JEWEL_GAS);
    } finally {
      signer.disconnect();
    }
  }, [withKey, withSecret]);

  const submitAsOwner = useCallback(async (messages: EncodeObject[]) => {
    const state = await ensureSponsored();
    if (state !== 'sponsored') throw new SponsorshipUnavailable(state);
    if (!sponsorRef.current) sponsorRef.current = await sponsorInfo();
    if (!sponsorRef.current) throw new SponsorshipUnavailable('unavailable');
    return submitWith(messages, sponsorRef.current);
  }, [ensureSponsored, submitWith]);

  const value = useMemo<Session>(() => ({
    account,
    address: account?.address ?? null,
    unlocked,
    sponsor,
    async create(email, password) {
      const made = await createAccount(email, password);
      setAccount(made.account);
      hold(made.privateKey);
      firstOpen(made.privateKey, password, true);
    },
    unlockWithKey(k) {
      if (!account || addressOfPublicKey(compressedPublicKey(k)) !== account.address) { k.fill(0); return false; }
      hold(k);
      void lookOnly(k, pqContext());
      return true;
    },
    async unlock(password) {
      if (!account) throw new Error('no account on this device');
      const opened = await unlockAccount(account, password);
      hold(opened);
      firstOpen(opened, password);
      // An account made before saving was part of creation, or whose save
      // failed, is saved now with the password just proven, in the
      // background: the person carries on, and the banner says how it went.
      // An account only on this device is protected from the Account page, which
      // asks for the code sent to its email; it cannot be done silently any more.
    },
    lock,
    forget() {
      lock();
      if (account) forgetEnrolment(account.address);
      forgetAccount();
      setAccount(null);
    },
    refresh() {
      lock();
      setAccount(sessionAccountState().account);
    },
    async adopt(privateKey, email, password) {
      if (readAccount()) throw new Error(ACCOUNT_EXISTS);
      const adopted = await adoptKey(privateKey, email, password);
      setAccount(updateAccount({ protection: 'enrolled', sponsored: adopted.sponsored }));
      hold(privateKey);
      firstOpen(privateKey, password);
    },
    withKey,
    withSecret,
    submit: submitWith,
    submitAsOwner,
    ensureSponsored,
    protect,
    saving,
  }), [account, unlocked, sponsor, hold, firstOpen, lock, withKey, withSecret, submitWith, submitAsOwner, ensureSponsored, protect, saving]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error('useSession outside SessionProvider');
  return s;
}
