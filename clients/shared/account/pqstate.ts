/**
 * The first open as an app runs it (pqfirstopen.ts): the real effects, and the
 * one piece of state every screen reads, so the banner (PqKeyBanner.tsx) can
 * say where the account stands and finish the back-up.
 *
 * While a back-up waits for the second step, the password and a copy of the
 * secret are held here, in memory only, and dropped when it is done, when the
 * app locks (forgetPq), or when the tab closes.
 */

import { servicesAvailable, type Services } from '../../wallet/src/account/enrol.ts';
import { signingKey } from '../../sdk/src/accountsecret.ts';
import { bindingDigest, newPqSeed, type Binding } from '../../sdk/src/pqbinding.ts';
import { resealBiometrics } from './biometric.ts';
import { readAccount, resealAccount, sealedVersion, updateAccount, type KeyStore } from './device.ts';
import { activateBinding, claimBinding, readBinding, type ActivateResult, type PqChain } from './pqclient.ts';
import { activate, firstOpen, lost, type FirstOpenDeps, type PqOutcome } from './pqfirstopen.ts';
import { backUpSecret } from './reset.ts';
import { startSignIn, type Started } from './signin.ts';

export interface PqContext {
  services: Services;
  chainId: string;
  lang?: string;
  fetchImpl?: typeof fetch;
  store?: KeyStore;
  /**
   * Where activation's transaction goes (MsgBindPQKeys, sponsored). Pay and
   * Jewels give it; the accounts page has no chain of its own and leaves
   * activation to the account's next open in one of them.
   */
  chain?: PqChain;
  /** Tests only: ACTIVATE_WAIT_MS. */
  activateWaitMs?: number;
}

export interface PqState {
  /** null until an open has looked. */
  outcome: PqOutcome | null;
  /** The back-up is running or its code was refused: shown by the banner. */
  backup?: 'busy' | 'code' | 'failed';
}

/**
 * How long a signed call waits for the first open in flight before it signs
 * with whatever secret is held. The first open makes several requests, none
 * with a time limit of its own, and a call must not hang on it for ever: a
 * version 1 secret then gets the usual NoPqSeed refusal.
 */
export const FIRST_OPEN_WAIT_MS = 15_000;

/** Wait for `opening`, but no longer than `ms`. Never rejects. */
export async function waitForFirstOpen(opening: Promise<unknown>, ms: number = FIRST_OPEN_WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      opening.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long an open waits for activation's transaction (a sponsorship grant,
 * then a block for the bind) before it goes on without it. The secret is
 * version 2 by then and its pending claim already signs requests, so the
 * app's signed calls (which wait at most FIRST_OPEN_WAIT_MS for the open) are
 * not held up; the transaction carries on, and its commit says 'ready'.
 */
export const ACTIVATE_WAIT_MS = 5_000;

let state: PqState = { outcome: null };
const listeners = new Set<() => void>();
/** Bumped by forgetPq: an open that began before it must not publish or keep anything. */
let generation = 0;
let pending: { secret: Uint8Array; password: string; email: string; binding: Binding; ctx: PqContext } | null = null;

function set(next: PqState): void {
  state = next;
  for (const l of listeners) l();
}

export function pqState(): PqState { return state; }

/** Whether a back-up is really waiting for its second step here (only a password open leaves one). */
export function backupPending(): boolean { return pending !== null; }

export function subscribePq(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * The secret an app that holds the whole account secret in memory should hold
 * now. Once the outcome is 'elsewhere' (or 'waiting', which a version 2
 * secret reaches only by losing its claim to another copy's pending one) the
 * seed in a version 2 secret is dead (another copy's seed is the account's,
 * and the stored copy is or will be version 1): it is replaced by its 32-byte
 * version 1 key and the old one is zeroed, so nothing is handed off, resealed
 * or enrolled with the dead seed.
 * Otherwise the very array passed in comes back. Call it wherever the held
 * secret is read, and when the state changes (subscribePq).
 */
export function heldSecret(held: Uint8Array): Uint8Array {
  if ((state.outcome !== 'elsewhere' && state.outcome !== 'waiting') || held.length === 32) return held;
  const v1 = signingKey(held).slice();
  held.fill(0);
  return v1;
}

/** Drop the password and the secret held for a back-up; the next open starts again. */
export function forgetPq(): void {
  generation++;
  pending?.secret.fill(0);
  pending = null;
  set({ outcome: null });
}

/**
 * Activation during an open: at most activateWaitMs, then 'unreachable' (the
 * open says 'later', as it would offline) while the transaction goes on, on
 * its own copy of the secret, zeroed when it ends. If it commits and nothing
 * has happened since (no lock, no other outcome), the state becomes 'ready'.
 * A late refusal changes nothing: the next open reads where the account stands.
 */
async function activateInTime(secret: Uint8Array, b: Binding, ctx: PqContext): Promise<ActivateResult> {
  if (!ctx.chain) return 'unreachable';
  const gen = generation;
  const own = secret.slice();
  const running = activateBinding(own, b, ctx).finally(() => own.fill(0));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), ctx.activateWaitMs ?? ACTIVATE_WAIT_MS); });
  const first = await Promise.race([running, late]).finally(() => clearTimeout(timer));
  if (first !== 'late') return first;
  // Nothing awaits this path, so a failure in it (a listener that throws) is swallowed, as in bindInBackground.
  void running.then((a) => {
    if (a === 'ok' && gen === generation && state.outcome === 'later') set({ outcome: 'ready' });
  }).catch(() => undefined);
  return 'unreachable';
}

/** The migration's bind (pqfirstopen.ts bindOnChain): in the background, on its own copy of the secret. */
function bindInBackground(ctx: PqContext): FirstOpenDeps['bindOnChain'] {
  if (!ctx.chain) return undefined;
  return (secret, b) => {
    const own = secret.slice();
    void activateBinding(own, b, ctx).catch(() => 'unreachable').finally(() => own.fill(0));
  };
}

function deps(ctx: PqContext, address: string, password: string | null): FirstOpenDeps {
  const f = ctx.fetchImpl ?? fetch;
  const bindOnChain = bindInBackground(ctx);
  return {
    read: (a) => readBinding(a, f),
    claim: (s, b) => claimBinding(s, b, ctx.chainId, f),
    activate: (s, b) => activateInTime(s, b, ctx),
    ...(bindOnChain ? { bindOnChain } : {}),
    ...(password === null ? {} : {
      keep: async (s: Uint8Array) => {
        await resealAccount(s, password, ctx.store);
        await resealBiometrics(address, s).catch(() => undefined);
      },
    }),
    servicesUp: () => servicesAvailable(ctx.services, f),
    newSeed: newPqSeed,
  };
}

/**
 * The full first open, with the password just proven. Returns the secret the
 * app should hold from now on: the very array passed in when nothing changed,
 * otherwise a new one (upgraded to version 2, or back to version 1), and then
 * the caller swaps it in and zeroes its old one. Never throws, so an app's
 * sign-in never fails on it.
 */
export async function startFirstOpen(secret: Uint8Array, password: string, ctx: PqContext,
  opts: { fresh?: boolean } = {}): Promise<Uint8Array> {
  const account = readAccount(ctx.store);
  if (!account) return secret;
  const gen = generation;
  try {
    const out = await firstOpen({
      address: account.address, secret, sealed: sealedVersion(account), enrolled: account.protection === 'enrolled',
      backedUp: account.pqBackup, fresh: opts.fresh,
    }, deps(ctx, account.address, password));
    if (gen !== generation) {
      // Locked while this ran: keep no password and no secret, say nothing.
      if (out.secret !== secret) out.secret.fill(0);
      return secret;
    }
    pending?.secret.fill(0);
    pending = out.binding && (out.outcome === 'backup' || out.outcome === 'backup-waiting')
      ? { secret: out.secret.slice(), password, email: account.email, binding: out.binding, ctx }
      : null;
    set({ outcome: out.outcome });
    return out.secret;
  } catch {
    if (gen === generation) set({ outcome: 'later' });
    return secret;
  }
}

/** Opened without the password (biometrics, a hand-off): only look, so the banner can still say "set up elsewhere". */
export async function lookOnly(secret: Uint8Array, ctx: PqContext): Promise<void> {
  const account = readAccount(ctx.store);
  if (!account) return;
  const gen = generation;
  try {
    const out = await firstOpen({ address: account.address, secret, sealed: sealedVersion(account),
      enrolled: account.protection === 'enrolled', backedUp: account.pqBackup }, deps(ctx, account.address, null));
    if (gen !== generation) { if (out.secret !== secret) out.secret.fill(0); return; }
    // Nothing is held to back up after a look: the next password open asks for the code.
    set({ outcome: out.outcome === 'backup' ? 'later' : out.outcome });
  } catch {
    if (gen === generation) set({ outcome: 'later' });
  }
}

/**
 * The caller has just left this very secret with both services itself (a
 * password change does: tools/custodian /v1/password and a reset copy), so the
 * back-up is done: record it and activate. The caller calls it only when both
 * services took the reset copy too (reset.ts changePassword's `resetCopy`).
 */
export async function backedUpElsewhere(secret: Uint8Array): Promise<void> {
  if (!pending || pending.secret.length !== secret.length || !pending.secret.every((b, i) => b === secret[i])) return;
  const p = pending;
  const gen = generation;
  const digest = bindingDigest(p.binding);
  if (digest) updateAccount({ pqBackup: digest }, p.ctx.store);
  const done = await activate({ activate: (s, b) => activateBinding(s, b, p.ctx) }, p.secret, p.binding);
  // Locked meanwhile: publish nothing and leave whatever is pending now alone.
  if (gen !== generation) return;
  // On a 409 nothing is resealed here: the caller has just resealed the device
  // copy under the NEW password, while p.password is the old one. The next
  // password open discards the version 2 seed with the right password.
  // Without a chain (the accounts page) the back-up is all this page can do:
  // the next open in an app activates, so nothing is held for it here.
  if ((done.outcome === 'ready' || done.outcome === 'elsewhere' || !p.ctx.chain) && pending === p) { p.secret.fill(0); pending = null; }
  set({ outcome: done.outcome });
}

/**
 * Activation said another binding is live: this copy's seed lost. Seal the
 * stored copy again as version 1 and look again, as a lost renewal does.
 */
async function dropSeed(p: NonNullable<typeof pending>, secret: Uint8Array): Promise<PqOutcome> {
  const account = readAccount(p.ctx.store);
  if (!account) return 'elsewhere';
  try {
    const out = await lost({ address: account.address, secret, sealed: 2, enrolled: account.protection === 'enrolled',
      backedUp: account.pqBackup }, deps(p.ctx, account.address, p.password));
    return out.outcome;
  } catch {
    return 'elsewhere';
  }
}

/**
 * Whether this page's copy of the account is older than the account: sealed
 * as version 1 while a binding is active. Read without the password, for the
 * accounts page, which hands its copy on to the apps.
 */
export async function staleHere(ctx: PqContext): Promise<boolean> {
  const account = readAccount(ctx.store);
  if (!account || sealedVersion(account) !== 1) return false;
  return (await readBinding(account.address, ctx.fetchImpl ?? fetch)).state === 'active';
}

const LOCKED = 'the app was locked meanwhile';

/**
 * Ask the custodian for the second step of the back-up (it emails a code when
 * that is the factor). After a lock it asks nothing and publishes nothing.
 */
export async function requestBackupCode(): Promise<Started> {
  if (!pending) return { ok: false, reason: 'refused', detail: 'nothing is waiting to be backed up' };
  const p = pending;
  const gen = generation;
  const up = await servicesAvailable(p.ctx.services, p.ctx.fetchImpl ?? fetch);
  if (gen !== generation) return { ok: false, reason: 'refused', detail: LOCKED };
  if (!up) {
    set({ outcome: 'backup-waiting' });
    return { ok: false, reason: 'unavailable', detail: 'the account services cannot be reached' };
  }
  set({ outcome: 'backup' });
  const started = await startSignIn(p.ctx.services, p.email, p.password, p.ctx.lang ?? '', p.ctx.fetchImpl ?? fetch);
  if (gen !== generation) return { ok: false, reason: 'refused', detail: LOCKED };
  return started;
}

/**
 * Steps 4 and 5, with the second step's answer. It works on its own copy of
 * the held secret (a lock zeroes the held one), and after a lock it publishes
 * nothing, activates nothing and leaves whatever back-up is held now alone.
 * It never throws: a failure says the back-up failed, so the banner is never
 * left busy.
 */
export async function finishBackup(proof: { factor: string; answer: string; nonce?: string; issued?: number }): Promise<PqOutcome | 'code'> {
  if (!pending) return state.outcome ?? 'later';
  const p = pending;
  const gen = generation;
  const secret = p.secret.slice();
  const locked = () => gen !== generation;
  try {
    set({ outcome: 'backup', backup: 'busy' });
    const f = p.ctx.fetchImpl ?? fetch;
    const backed = await backUpSecret(p.ctx.services, p.email, secret, p.password, proof, p.ctx.lang ?? '', f);
    if (locked()) return 'later';
    if (!backed.ok) {
      const code = backed.status === 401 || backed.status === 403;
      set({ outcome: code ? 'backup' : 'backup-waiting', backup: code ? 'code' : 'failed' });
      return code ? 'code' : 'backup-waiting';
    }
    const digest = bindingDigest(p.binding);
    if (digest) updateAccount({ pqBackup: digest }, p.ctx.store);
    // The person is waiting on the banner here: the whole transaction is waited for.
    const done = await activate({ activate: (s, b) => activateBinding(s, b, p.ctx) }, secret, p.binding);
    if (locked()) return 'later';
    const outcome = done.outcome === 'elsewhere' ? await dropSeed(p, secret) : done.outcome;
    if (locked()) return 'later';
    if ((done.outcome === 'ready' || done.outcome === 'elsewhere' || !p.ctx.chain) && pending === p) { p.secret.fill(0); pending = null; }
    set({ outcome });
    return outcome;
  } catch {
    if (locked()) return 'later';
    set({ outcome: 'backup-waiting', backup: 'failed' });
    return 'backup-waiting';
  } finally {
    secret.fill(0);
  }
}
