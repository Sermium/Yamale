/**
 * The abstraction layer. Everything Web3 lives in this file and nothing above
 * it may import from CosmJS, mention an address, or use the word wallet.
 *
 * A user has a name, an email and a password. Behind that is a key they never
 * see and never write down. Since 2026-11-26 it is the SAME key every Yamale
 * app uses: the account in clients/shared/account, made on a device, sealed
 * under the password, and enrolled with the custodian and recovery services.
 * Signing in here with the email and password used in the jewellery app (or
 * any other) opens the same account, the same balance and the same identifier.
 * A new device asks for a code as well; a lost phone is recovered through the
 * services, and a forgotten password cannot be, because nobody holds it.
 *
 * Before that, this app made its own wallet from a 24-word phrase, kept only in
 * this browser. Such an account is carried over the first time its owner signs
 * in: enrolled with the services under the same key, so its address and money
 * do not move; or, when the email already belongs to an account made elsewhere,
 * opened alongside it so its balance can be moved across.
 */

import { DirectSecp256k1HdWallet, DirectSecp256k1Wallet, type OfflineDirectSigner } from '@cosmjs/proto-signing';

import {
  adoptKey, createAccount, forgetAccount, readAccount, unlockAccount, updateAccount, WrongPassword,
} from '../../shared/account/device.ts';
import { protectionOutcome } from '../../shared/account/protection.ts';
import { deviceLabel, signIn as servicesSignIn, startSignIn, type SignInFailure } from '../../shared/account/signin.ts';
import { canonicalEmail } from '../../wallet/src/account/deposit.ts';
import { enrol, privateKeyFromMnemonic, servicesAvailable, type EmailCode, type Services } from '../../wallet/src/account/enrol.ts';
import { isCodeRefusal, requestEnrolCode } from '../../shared/account/signin.ts';
import { rememberEnrolment } from '../../wallet/src/account/stored.ts';
import { depositResetCopy } from '../../shared/account/reset.ts';
import { fullName, readMyPerson, requestOnboarding, savePerson } from '../../shared/account/people.ts';
import { signRequest, signRequestWithKey, type Signed } from './signing.ts';
import {
  biometricsAvailable, biometricsFor, disableBiometrics, enableBiometrics, unlockWithBiometrics,
  type BiometricMode, type EnableOutcome,
} from '../../shared/account/biometric.ts';
import { signedHeaders, type TraceabilityPurpose } from '../../sdk/src/traceabilityauth.ts';
import { signingKey } from '../../sdk/src/accountsecret.ts';
import { NoPqSeed } from '../../sdk/src/pqsign.ts';
import {
  FIRST_OPEN_WAIT_MS, forgetPq, heldSecret, lookOnly, startFirstOpen, waitForFirstOpen, type PqContext,
} from '../../shared/account/pqstate.ts';

/** The account services, reached through this host like every Yamale app. */
export const SERVICES: Services = { custodianUrl: '/api/custodian', recoveryUrl: '/api/recovery' };

/** The chain the account services and the accounts API sign for. */
const CHAIN_ID = 'yamale-devnet-2';

/** Where this app kept its own accounts before they were shared. */
const STORE = 'yamale.app.account';
/** The name this app shows, per account; the profile itself is shared later. */
const NAMES = 'yamale.app.names';

export interface Profile {
  name: string;
  email: string;
  /** The chain-assigned user id, e.g. K3M9-7QRT-B. Shown instead of an address. */
  userId?: string;
}

const lang = () => (typeof document !== 'undefined' ? document.documentElement.lang : '') || 'en';

function rememberName(address: string, name: string): void {
  try {
    const all = JSON.parse(localStorage.getItem(NAMES) ?? '{}') as Record<string, string>;
    all[address] = name;
    localStorage.setItem(NAMES, JSON.stringify(all));
  } catch { /* private browsing: the name falls back to the email */ }
}

function nameOf(address: string, email: string): string {
  try {
    const all = JSON.parse(localStorage.getItem(NAMES) ?? '{}') as Record<string, string>;
    if (all[address]) return all[address];
  } catch { /* no storage */ }
  return email.split('@')[0];
}

/* ------------------------------------------------ the old, device-only accounts */

interface Stored { profile: Profile; vault: string }

/** The key an old account was stored under: the email AND the password, stretched. */
async function accountKey(email: string, password: string): Promise<string> {
  const normalised = email.trim().toLowerCase();
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode('yamale.account.v2:' + normalised), iterations: 210_000 },
    material, 256);
  return Array.from(new Uint8Array(bits)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The older bare hash of the email, from before the key above. */
async function hashKey(email: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

interface Legacy { profile: Profile; wallet: DirectSecp256k1HdWallet; slots: string[] }

/** An old account this password opens, if this browser holds one. */
async function openLegacy(email: string, password: string): Promise<Legacy | null> {
  const slots = [STORE + '.' + (await accountKey(email, password)), STORE + '.' + (await hashKey(email))];
  for (const slot of slots) {
    const raw = localStorage.getItem(slot);
    if (!raw) continue;
    try {
      const stored = JSON.parse(raw) as Stored;
      const wallet = await DirectSecp256k1HdWallet.deserialize(stored.vault, password);
      return { profile: stored.profile, wallet, slots };
    } catch {
      return null; // the password does not open it
    }
  }
  return null;
}

function dropLegacy(legacy: Legacy): void {
  for (const slot of legacy.slots) localStorage.removeItem(slot);
}

/* ------------------------------------------------ signing up and in */

/** An old account of this app, kept open so its balance can be moved to the shared one. */
export interface Previous { signer: Signer; forget: () => void }

export type SignInStep =
  /** Signed in. `previous` is an old account of this app whose balance can be moved across. */
  | { kind: 'done'; signer: Signer; previous?: Previous }
  /** The services want a code (a new device): from the authenticator app, or emailed. */
  | { kind: 'code'; factor: 'totp' | 'email' | 'pin'; email: string; password: string; nonce?: string; issued?: number; previous?: Previous }
  | { kind: 'failed'; reason: SignInFailure | 'no-account' | 'email-in-use' | 'device-taken' };

/** What a new account says about the person, kept in the shared profile. */
export interface Details { firstName: string; lastName: string; country: string; birthDate?: string }

/**
 * The name to show, from the profile every Yamale app shares; the name this
 * device remembers, or the email, when the profile cannot be read.
 */
async function nameFor(signer: Signer, address: string, email: string): Promise<string> {
  const r = await signer.withSecret((secret) => readMyPerson(secret, address, CHAIN_ID)).catch(() => null);
  const name = r && r.ok ? fullName(r.value) : null;
  if (name) { rememberName(address, name); return name; }
  return nameOf(address, email);
}

/**
 * Leave the copy that resets a forgotten password (shared/account/reset.ts),
 * once per account, in the background. Every way into the account passes
 * through fromKey, so this is the one place it is needed.
 */
function leaveResetCopy(privateKey: Uint8Array): void {
  const local = readAccount();
  if (!local || local.protection !== 'enrolled' || local.resetCopy) return;
  const copy = privateKey.slice();
  void depositResetCopy(SERVICES, local.email, copy)
    .then((ok) => { if (ok) updateAccount({ resetCopy: true }); })
    .catch(() => undefined)
    .finally(() => copy.fill(0));
}

/** How long sign-in waits for the shared profile's name before it shows the one this device remembers. */
const NAME_WAIT_MS = 5_000;

/**
 * The signer with its profile name read from the shared profile (signed
 * through the signer, so after the first open). Sign-in waits for the read at
 * most NAME_WAIT_MS, then goes on with the name this device remembers, or the
 * email; a read that finishes later still updates the signer's profile (read
 * by every screen when it needs the name) and is remembered for next time.
 */
async function named(signer: Signer, address: string): Promise<Signer> {
  const email = signer.profile.email;
  const reading = nameFor(signer, address, email);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), NAME_WAIT_MS); });
  const name = await Promise.race([reading, late]).finally(() => clearTimeout(timer));
  if (name !== null) {
    signer.profile = { ...signer.profile, name };
  } else {
    signer.profile = { ...signer.profile, name: nameOf(address, email) };
    void reading.then((later) => { signer.profile = { ...signer.profile, name: later }; });
  }
  return signer;
}

/**
 * `opening` is the first open in flight (firstOpen below), when this sign-in
 * started one: the session keeps a copy of the account secret and swaps it for
 * the one the first open produces, which the API requests sign with.
 */
async function fromKey(privateKey: Uint8Array, profile: Profile, opening: Promise<Uint8Array | null> | null = null): Promise<Signer> {
  leaveResetCopy(privateKey);
  // The account secret of either version. The chain signs with its secp256k1
  // key; the API requests also need the secret's post-quantum seed.
  const key = signingKey(privateKey).slice();
  const wallet = await DirectSecp256k1Wallet.fromKey(key, 'yml');
  const signer = new Signer(profile, wallet, key, privateKey.slice(), opening);
  // The caller's secret is no longer needed here: the first open and the
  // reset copy took their own copies synchronously above.
  privateKey.fill(0);
  return signer;
}

/**
 * The sponsor's message list that carries MsgBindPQKeys (traceabilityapi
 * ownerList). This app's own transactions name no granter; activation does,
 * because a new account exists on chain only once the sponsor's grant creates it.
 */
const SPONSOR_LIST = 5;

/**
 * The first open of post-quantum step 4 (shared/account/pqstate.ts) runs with
 * this. Activation is the transaction MsgBindPQKeys, sent through this host's
 * RPC proxy (as chain.ts sends payments) with the sponsor as fee granter; the
 * sponsor is the accounts API's /v1/sponsor (deploy/nginx/yamale-account.conf).
 */
const pq = (): PqContext => ({
  services: SERVICES, chainId: CHAIN_ID, lang: lang(),
  chain: {
    rpcUrl: `${typeof window !== 'undefined' ? window.location.origin : ''}/api/rpc/`,
    sponsorUrl: '/api/accounts/v1/sponsor', sponsorList: SPONSOR_LIST, gasPrice: 0,
  },
});

/**
 * The first open, in the background, on a copy of the secret. It resolves to
 * a fresh copy of the secret the account should be held as from now on (the
 * version 2 it upgraded to, or the version 1 it fell back to), which the
 * Signer takes over; null if it failed. Never rejects.
 */
function firstOpen(secret: Uint8Array, password: string, fresh = false): Promise<Uint8Array | null> {
  const copy = secret.slice();
  return startFirstOpen(copy, password, pq(), { fresh })
    .then((next) => { const own = next.slice(); if (next !== copy) next.fill(0); return own; })
    .catch(() => null)
    .finally(() => copy.fill(0));
}

/** Opened without the password (biometrics, a hand-off): only look. */
function look(secret: Uint8Array): void {
  const copy = secret.slice();
  void lookOnly(copy, pq()).finally(() => copy.fill(0));
}

function previousOf(legacy: Legacy): Previous {
  return { signer: new Signer(legacy.profile, legacy.wallet, null), forget: () => dropLegacy(legacy) };
}

/**
 * A new account, enrolled with the services so it opens in every Yamale app,
 * with its profile saved where every app reads it and its country recorded so
 * the chain can issue its identifier. The last two are best effort: an account
 * without them still works, and the profile can be completed later.
 */
/**
 * Email the code that proves the address of a new account: the account is
 * created only with it (tools/custodian/enrol_verify.go).
 */
export async function sendSignUpCode(email: string): Promise<{ nonce: string; issued: number }> {
  const r = await requestEnrolCode(SERVICES, email, lang());
  if (!r.ok) throw new Error(r.reason === 'exists' ? 'email-in-use' : 'code-not-sent');
  return { nonce: r.nonce, issued: r.issued };
}

export async function signUp(email: string, details: Details, password: string, emailCode: EmailCode): Promise<Signer> {
  if (readAccount()) throw new Error('device-taken');
  const made = await createAccount(email, password);
  const name = `${details.firstName.trim()} ${details.lastName.trim()}`.trim();
  const profile: Profile = { name, email: made.account.email };
  rememberName(made.account.address, name);
  if (await servicesAvailable(SERVICES)) {
    let done;
    try {
      done = await enrol(made.privateKey, made.account.email, password, SERVICES, fetch, emailCode);
    } catch (err) {
      // Nothing was created at the services: the account on this device goes too,
      // and the person types the code again.
      forgetAccount();
      throw new Error(isCodeRefusal(err) ? 'code-wrong' : 'services-refused');
    }
    if (protectionOutcome(done) === 'email-in-use') {
      // The email already opens an account made elsewhere: sign in to that one instead.
      forgetAccount();
      throw new Error('email-in-use');
    }
    rememberEnrolment({ address: done.address, email: made.account.email, holding: done.deviceHolding, enrolledAt: new Date().toISOString() });
    updateAccount({ protection: 'enrolled' });
  }
  const address = made.account.address;
  // The first open claims the account's post-quantum key; the person save and
  // the onboarding request are signed with it, so they wait for it.
  const opening = firstOpen(made.privateKey, password, true);
  const signer = await fromKey(made.privateKey, profile, opening);
  await signer.withSecret((secret) => savePerson(secret, address, {
    first_name: details.firstName.trim(), last_name: details.lastName.trim(), birth_date: details.birthDate ?? '',
  }, CHAIN_ID)).catch(() => undefined);
  if (details.country) await signer.withSecret((secret) => requestOnboarding(secret, address, details.country, CHAIN_ID)).catch(() => undefined);
  return signer;
}

/**
 * Sign in with the email and password. On a device that already holds the
 * account, the password opens it here. Elsewhere the services are asked, and
 * they want a code: finishSignIn completes it.
 */
export async function signIn(email: string, password: string): Promise<SignInStep> {
  const canonical = canonicalEmail(email);
  const local = readAccount();
  if (local && local.email === canonical) {
    try {
      const key = await unlockAccount(local, password);
      const opening = firstOpen(key, password);
      return { kind: 'done', signer: await named(await fromKey(key, { name: '', email: local.email }, opening), local.address) };
    } catch (err) {
      if (err instanceof WrongPassword) return { kind: 'failed', reason: 'wrong' };
      throw err;
    }
  }

  const legacy = await openLegacy(email, password);
  if (legacy && !local) {
    // An account of this app from before: keep its key, and so its address and
    // money, by enrolling it, unless the email already opens another account.
    const mnemonic = (legacy.wallet as unknown as { mnemonic: string }).mnemonic;
    const key = await privateKeyFromMnemonic(mnemonic);
    const reachable = await servicesAvailable(SERVICES);
    // Enrolling needs the code sent to the email now, which a sign-in does not
    // carry: the old account is kept on this device, protected later.
    const done = reachable ? await enrol(key, canonical, password, SERVICES).catch(() => null) : null;
    if (!done || protectionOutcome(done) === 'enrolled') {
      const adopted = await adoptKey(key, canonical, password);
      if (done) {
        rememberEnrolment({ address: done.address, email: canonical, holding: done.deviceHolding, enrolledAt: new Date().toISOString() });
        updateAccount({ protection: 'enrolled' });
      }
      rememberName(adopted.address, legacy.profile.name);
      dropLegacy(legacy);
      const opening = firstOpen(key, password);
      return { kind: 'done', signer: await fromKey(key, { ...legacy.profile, email: canonical }, opening) };
    }
    key.fill(0);
    // The email is taken by an account made in another app: that one is the
    // account now, and the old one's balance is offered to move across.
  }

  if (local && local.email !== canonical && local.protection !== 'enrolled') {
    // Another person's account lives only on this device: replacing it would lose it.
    return { kind: 'failed', reason: 'device-taken' };
  }
  const started = await startSignIn(SERVICES, canonical, password, lang());
  if (!started.ok) return { kind: 'failed', reason: started.reason === 'wrong' && !legacy ? 'no-account' : started.reason };
  return {
    kind: 'code', factor: started.factor, email: canonical, password,
    ...(started.factor === 'email' ? { nonce: started.nonce, issued: started.issued } : {}),
    ...(legacy ? { previous: previousOf(legacy) } : {}),
  };
}

/** The code step of a sign-in on a new device. */
export async function finishSignIn(step: Extract<SignInStep, { kind: 'code' }>, code: string): Promise<SignInStep> {
  const out = await servicesSignIn(SERVICES, {
    email: step.email, password: step.password, factor: step.factor, answer: code.trim(),
    nonce: step.nonce, issued: step.issued, device: deviceLabel(navigator.userAgent), lang: lang(),
  });
  if (!out.ok) return { kind: 'failed', reason: out.reason };
  const local = readAccount();
  if (local && local.address !== out.address) forgetAccount(); // enrolled, so recoverable; checked in signIn
  if (!readAccount()) {
    await adoptKey(out.privateKey, step.email, step.password);
    updateAccount({ protection: 'enrolled' });
  }
  const opening = firstOpen(out.privateKey, step.password);
  const signer = await named(await fromKey(out.privateKey, { name: '', email: step.email }, opening), out.address);
  return { kind: 'done', signer, ...(step.previous ? { previous: step.previous } : {}) };
}

/** A session for an account handed over by accounts.yamaletech.com with its open key. */
export async function signerFromHandoff(address: string, email: string, key: Uint8Array): Promise<Signer> {
  look(key);
  return named(await fromKey(key, { name: '', email }, null), address);
}

/* ------------------------------------------------ biometrics (shared/account/biometric.ts) */

/** Open the account on this device with the fingerprint or the face; null when it does not. */
export async function biometricUnlock(): Promise<Signer | null> {
  const local = readAccount();
  if (!local) return null;
  const key = await unlockWithBiometrics(local.address);
  if (!key) return null;
  look(key);
  return named(await fromKey(key, { name: '', email: local.email }, null), local.address);
}

/** Biometrics on, after the password proves itself once more. */
export async function biometricEnable(email: string, password: string): Promise<EnableOutcome | { ok: false; reason: 'wrong' }> {
  const local = readAccount();
  if (!local || local.email !== canonicalEmail(email)) return { ok: false, reason: 'wrong' };
  let key: Uint8Array;
  try { key = await unlockAccount(local, password); } catch { return { ok: false, reason: 'wrong' }; }
  try {
    return await enableBiometrics(local.address, local.email, 'Yamale Pay', key);
  } finally {
    key.fill(0);
  }
}

export const biometricMode = (): BiometricMode | null => {
  const local = readAccount();
  return local ? biometricsFor(local.address) : null;
};

export { biometricsAvailable, disableBiometrics as biometricOff };

/** Whether this password opens the account on this device: for settings that ask again. */
export async function checkPassword(email: string, password: string): Promise<boolean> {
  const local = readAccount();
  if (!local || local.email !== canonicalEmail(email)) return false;
  try {
    (await unlockAccount(local, password)).fill(0);
    return true;
  } catch {
    return false;
  }
}

export function lastEmail(): string | null {
  return readAccount()?.email ?? null;
}

export function signOut(): void {
  // The account stays on this device, sealed: signing in again needs the password.
  forgetPq();
}

/**
 * The only thing the interface holds. It is deliberately tiny: who you are,
 * what you have, and pay someone. No address getter for screens: a screen that
 * can read one is a screen that will eventually display one.
 */
export class Signer {
  /**
   * `key` is the secp256k1 key (null for a phrase account). `secret` is this
   * session's own copy of the account secret, which carries the post-quantum
   * seed; `opening` is the first open in flight, whose result replaces it.
   * `waitMs` bounds how long a signed call waits for it (tests shorten it).
   */
  private secret: Uint8Array | null;
  private opened: Promise<void>;

  constructor(public profile: Profile, private readonly wallet: OfflineDirectSigner,
    private readonly key: Uint8Array | null, secret: Uint8Array | null = null,
    opening: Promise<Uint8Array | null> | null = null, private readonly waitMs: number = FIRST_OPEN_WAIT_MS) {
    this.secret = secret;
    this.opened = (opening ?? Promise.resolve(null)).then((next) => {
      if (!next) return;
      if (this.secret) { this.secret.fill(0); this.secret = next; } else next.fill(0);
    }).catch(() => undefined);
  }

  /** For the SDK only. Never render this. */
  async internalAddress(): Promise<string> {
    const [account] = await this.wallet.getAccounts();
    return account.address;
  }

  offlineSigner(): OfflineDirectSigner {
    return this.wallet;
  }

  /**
   * Headers that sign a request to the Yamale APIs with this account's key, so
   * a screen can ask them for something without ever holding the key.
   */
  async apiHeaders(purpose: TraceabilityPurpose, subject: string): Promise<Record<string, string>> {
    // A request made right after sign-in waits for the first open, so it
    // carries the seed the open produced; the secret is read after the wait.
    return this.withSecret((secret) => signedHeaders(secret, purpose, CHAIN_ID, subject));
  }

  /**
   * The one path that reaches the secret for an API call: waits for the first
   * open (at most waitMs: a stalled one does not hold the call for ever, and
   * whatever secret is held then signs), then hands the newest secret (a dead
   * seed dropped) to `use`. A phrase account has no seed to sign with and is
   * refused here (NoPqSeed), as the API would refuse it. `use` must not keep
   * the secret.
   */
  async withSecret<T>(use: (secret: Uint8Array) => T | Promise<T>): Promise<T> {
    await waitForFirstOpen(this.opened, this.waitMs);
    if (!this.secret) throw new NoPqSeed();
    this.secret = heldSecret(this.secret);
    return use(this.secret);
  }

  /** Zero this session's copies of the keys; it signs nothing afterwards. */
  dispose(): void {
    this.secret?.fill(0);
    this.secret = null;
    this.key?.fill(0);
  }

  /** Whether this is an old account of this app, with a phrase, rather than a shared one. */
  get hasPhrase(): boolean {
    return this.key === null;
  }

  /**
   * Sign a payment request with this account's key. The interface gets a
   * signature, never the key.
   */
  async sign(payload: string): Promise<Signed> {
    if (this.key) return signRequestWithKey(this.key, payload);
    const mnemonic = (this.wallet as unknown as { mnemonic: string }).mnemonic;
    return signRequest(mnemonic, payload);
  }
}

/**
 * The recovery phrase of an old account of this app, against the password
 * entered again. Shared accounts have none: the services hold their key.
 */
export async function revealPhrase(email: string, password: string): Promise<string | null> {
  const legacy = await openLegacy(email, password);
  return legacy ? (legacy.wallet as unknown as { mnemonic: string }).mnemonic : null;
}

/** Everything this app keeps in this browser, including the account, after closing it. */
export function eraseEverything(): void {
  try {
    const doomed: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('yamale.')) doomed.push(key);
    }
    for (const key of doomed) localStorage.removeItem(key);
  } catch {
    // Private browsing: there was nothing persisted to erase.
  }
}
