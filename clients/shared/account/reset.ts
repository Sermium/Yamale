/**
 * Resetting a forgotten password, and changing a known one, in every Yamale app
 * (docs/superpowers/specs/2026-12-01-password-reset-design.md; the services'
 * half is tools/custodian/reset.go).
 *
 * The account key is sealed under the password, so a forgotten password opens
 * nothing. Whenever the device holds the open key it also leaves a RESET COPY
 * with the two account services: the key sealed under a random secret R, and R
 * split in two halves, one per service. One half opens nothing. A reset asks
 * both services for their half, which they give only after a 72-hour notice
 * emailed to the owner, who can stop it, and only to somebody with a fresh
 * emailed code and the account's PIN or authenticator code when it has one.
 *
 * Finishing a reset seals the key under the new password, stores it at both
 * services through /v1/password (with the one-use ticket the claim returned),
 * and leaves a fresh reset copy, so the halves just released open nothing.
 */

import { Secp256k1, Sha256 } from '@cosmjs/crypto';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';

import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
import { parseSecret, secretSeed, secretV2, signingKey } from '../../sdk/src/accountsecret.ts';
import { newPqSeed, signBinding, type Binding } from '../../sdk/src/pqbinding.ts';
import { CUSTODIAN_CONTEXT, NoPqSeed, pqSign } from '../../sdk/src/pqsign.ts';
import { canonicalEmail, depositDigest, signDeposit, type Holding } from '../../wallet/src/account/deposit.ts';
import { base64, encodeHolding, type Services } from '../../wallet/src/account/enrol.ts';
import { protect, ROLE_CUSTODIAN, ROLE_DEVICE, ROLE_RECOVERY } from '../../wallet/src/account/protect.ts';
import { claimBinding } from './pqclient.ts';
import { forgetResetSeed } from './resetseed.ts';

const utf8 = new TextEncoder();
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const ROLES = [ROLE_CUSTODIAN, ROLE_RECOVERY] as const;
const urlOf = (s: Services, role: string) => (role === ROLE_CUSTODIAN ? s.custodianUrl : s.recoveryUrl);

/** How long a reset waits before it can be finished. */
export const RESET_DELAY_HOURS = 72;

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/* ---------------------------------------------------------------- signing */

/** The digest a key-signed request carries; tools/custodian/reset.go keySignedDigest. */
export function keySignedDigest(purpose: string, email: string, id: string, pubKey: Uint8Array,
  issued: number, payload: Uint8Array): Uint8Array {
  const t = new Uint8Array(8);
  new DataView(t.buffer).setBigUint64(0, BigInt(issued), false);
  const parts = [utf8.encode('yamale/reset/v1'), utf8.encode(purpose), utf8.encode(canonicalEmail(email)),
    utf8.encode(id), pubKey, t, payload];
  let total = 0;
  for (const p of parts) total += 4 + p.length;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  let at = 0;
  for (const p of parts) {
    view.setUint32(at, p.length, false);
    buf.set(p, at + 4);
    at += 4 + p.length;
  }
  return new Sha256(buf).digest();
}

/**
 * A request signed by the account secret twice: secp256k1 (signature) and
 * ML-DSA-65 (mldsa65_signature) over the same digest. Throws NoPqSeed for a
 * version 1 secret, which has no post-quantum key to sign with.
 */
async function keySigned(secret: Uint8Array, purpose: string, email: string, id: string, payload: Uint8Array) {
  const pubkey = compressedPublicKey(secret);
  const issued = Math.floor(Date.now() / 1000);
  const digest = keySignedDigest(purpose, email, id, pubkey, issued, payload);
  const pq = pqSign(secret, digest, CUSTODIAN_CONTEXT);
  const sig = await Secp256k1.createSignature(digest, signingKey(secret));
  return { pubkey: base64(pubkey), issued, signature: base64(sig.toFixedLength().slice(0, 64)), mldsa65_signature: base64(pq) };
}

/* ---------------------------------------------------------------- transport */

export type Failure = { ok: false; status: number; error: string; need?: 'totp' | 'pin'; retryAfter?: number };

async function post(fetchImpl: typeof fetch, url: string, body: unknown): Promise<{ ok: true; body: any } | Failure> {
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  } catch (err) {
    return { ok: false, status: 0, error: err instanceof Error ? err.message : String(err) };
  }
  const parsed = await res.json().catch(() => ({}));
  if (res.ok) return { ok: true, body: parsed };
  const retry = Number(res.headers.get('Retry-After'));
  return {
    ok: false, status: res.status, error: String(parsed?.error ?? res.statusText),
    ...(parsed?.need === 'totp' || parsed?.need === 'pin' ? { need: parsed.need } : {}),
    ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: retry } : {}),
  };
}

/* ---------------------------------------------------------------- the reset copy */

/** The copy as the device makes it: the key under R, and R's two halves. */
export function makeResetCopy(key: Uint8Array, address: string) {
  const r = random(32);
  const nonce = random(12);
  const ciphertext = chacha20poly1305(r, nonce, utf8.encode(`yamale/reset/copy/v1:${address}`)).encrypt(key);
  const custodian = random(32);
  const recovery = custodian.map((b, i) => b ^ r[i]!);
  r.fill(0);
  return { ciphertext, nonce, halves: { [ROLE_CUSTODIAN]: custodian, [ROLE_RECOVERY]: recovery } as Record<string, Uint8Array> };
}

/** The key again, from the two halves; null when they do not open it. */
export function openResetCopy(ciphertext: Uint8Array, nonce: Uint8Array, halfA: Uint8Array, halfB: Uint8Array,
  address: string): Uint8Array | null {
  if (halfA.length !== 32 || halfB.length !== 32) return null;
  const r = halfA.map((b, i) => b ^ halfB[i]!);
  try {
    const key = chacha20poly1305(r, nonce, utf8.encode(`yamale/reset/copy/v1:${address}`)).decrypt(ciphertext);
    if (addressOfPublicKey(compressedPublicKey(key)) !== address) { key.fill(0); return null; }
    return key;
  } catch {
    return null;
  } finally {
    r.fill(0);
  }
}

/**
 * Leave a reset copy with both services. Made whenever the open key is in hand:
 * at sign-up, at sign-in, at unlock (once), and after a reset or a password
 * change. False when either service did not take it.
 */
export async function depositResetCopy(services: Services, email: string, secret: Uint8Array,
  fetchImpl: typeof fetch = fetch): Promise<boolean> {
  // No seed, no post-quantum signature: refuse before anything is made or sent.
  if (!secretSeed(secret)) return false;
  const address = addressOfPublicKey(compressedPublicKey(secret));
  const copy = makeResetCopy(secret, address);
  let all = true;
  for (const role of ROLES) {
    const half = copy.halves[role]!;
    const payload = new Uint8Array([...utf8.encode(role), ...copy.ciphertext, ...copy.nonce, ...half]);
    const signed = await keySigned(secret, 'deposit', email, '', payload);
    const out = await post(fetchImpl, `${urlOf(services, role)}/v1/reset/deposit`, {
      email: canonicalEmail(email), ciphertext: base64(copy.ciphertext), nonce: base64(copy.nonce), half: base64(half), ...signed,
    });
    if (!out.ok) all = false;
  }
  for (const h of Object.values(copy.halves)) h.fill(0);
  return all;
}

/* ---------------------------------------------------------------- the reset */

export interface ResetProof { nonce: string; issued: number; code: string; answer?: string }

/** Email a reset code. An address without an account gets the same answer and no email. */
export async function requestResetCode(services: Services, email: string, lang = '', fetchImpl: typeof fetch = fetch):
  Promise<{ ok: true; nonce: string; issued: number } | Failure> {
  const out = await post(fetchImpl, `${services.custodianUrl}/v1/reset/code`, { email: canonicalEmail(email), lang });
  if (!out.ok) return out;
  return { ok: true, nonce: String(out.body.nonce), issued: Number(out.body.issued) };
}

/** What this device remembers of a reset it started, to come back to it. */
export interface PendingReset { email: string; id: string; readyAt: number }
const PENDING = 'yamale.reset';

export function pendingReset(): PendingReset | null {
  try { return JSON.parse(localStorage.getItem(PENDING) ?? 'null') as PendingReset | null; } catch { return null; }
}
export function forgetPendingReset(): void {
  // The seed kept for this reset goes with it (resetseed.ts).
  const id = pendingReset()?.id;
  if (id) forgetResetSeed(localStorage, id);
  try { localStorage.removeItem(PENDING); } catch { /* nothing kept */ }
}

/**
 * Start a reset at both services. The custodian answers with the id of the
 * reset (an older open one if there is one), which the recovery service is then
 * given, so both keep the same one.
 */
export async function startReset(services: Services, email: string, proof: ResetProof, lang = '',
  fetchImpl: typeof fetch = fetch): Promise<{ ok: true; reset: PendingReset } | Failure> {
  let id = hex(random(16));
  let readyAt = 0;
  for (const role of ROLES) {
    const out = await post(fetchImpl, `${urlOf(services, role)}/v1/reset/start`, {
      email: canonicalEmail(email), id, lang, nonce: proof.nonce, issued: proof.issued, code: proof.code.trim(),
      answer: (proof.answer ?? '').trim(),
    });
    if (!out.ok) return out;
    id = String(out.body.id);
    readyAt = Math.max(readyAt, Number(out.body.ready_at) * 1000);
  }
  const reset = { email: canonicalEmail(email), id, readyAt };
  try { localStorage.setItem(PENDING, JSON.stringify(reset)); } catch { /* the email still has the date */ }
  return { ok: true, reset };
}

/** Claim both halves after the notice period: the key, and a ticket per service. */
export async function claimReset(services: Services, reset: PendingReset, proof: ResetProof,
  fetchImpl: typeof fetch = fetch): Promise<{ ok: true; key: Uint8Array; tickets: Record<string, string> } | Failure> {
  const got: Record<string, any> = {};
  for (const role of ROLES) {
    const out = await post(fetchImpl, `${urlOf(services, role)}/v1/reset/claim`, {
      email: reset.email, id: reset.id, nonce: proof.nonce, issued: proof.issued, code: proof.code.trim(),
      answer: (proof.answer ?? '').trim(),
    });
    if (!out.ok) return out;
    got[role] = out.body;
  }
  const c = got[ROLE_CUSTODIAN], r = got[ROLE_RECOVERY];
  if (c.address !== r.address) return { ok: false, status: 409, error: 'the two services disagree about the account' };
  const key = openResetCopy(fromBase64(c.ciphertext), fromBase64(c.nonce), fromBase64(c.half), fromBase64(r.half), c.address);
  if (!key) return { ok: false, status: 409, error: 'the two halves do not open this account; it needs the platform' };
  return { ok: true, key, tickets: { [ROLE_CUSTODIAN]: String(c.ticket), [ROLE_RECOVERY]: String(r.ticket) } };
}

/**
 * Store a new password at both services, after a reset (tickets) or for a
 * signed-in change (current password and second step). Returns the device's
 * own holding, which the app remembers as it does after registering.
 */
async function replacePassword(services: Services, email: string, secret: Uint8Array, password: string,
  auth: { id: string; tickets: Record<string, string> } | { current: string; proof: { factor: string; answer: string; nonce?: string; issued?: number } },
  lang: string, fetchImpl: typeof fetch): Promise<{ ok: true; deviceHolding: Holding } | Failure> {
  const holdings = await protect(secret, password);
  const byRole = new Map(holdings.map((h) => [h.role, h]));
  const pubkey = base64(compressedPublicKey(secret));
  for (const role of ROLES) {
    const holding = byRole.get(role)!;
    const signature = base64(await signDeposit(secret, email, role, holding));
    let mldsa65_signature: string;
    try {
      mldsa65_signature = base64(pqSign(secret, depositDigest(email, role, compressedPublicKey(secret), holding), CUSTODIAN_CONTEXT));
    } catch (err) {
      if (err instanceof NoPqSeed) return { ok: false, status: 401, error: err.message };
      throw err;
    }
    const extra = 'tickets' in auth
      ? { id: auth.id, ticket: auth.tickets[role] }
      : { current: auth.current, proof: auth.proof };
    const out = await post(fetchImpl, `${urlOf(services, role)}/v1/password`, {
      email: canonicalEmail(email), password, pubkey, holding: encodeHolding(holding), signature, mldsa65_signature, lang, ...extra,
    });
    if (!out.ok) return out;
  }
  return { ok: true, deviceHolding: byRole.get(ROLE_DEVICE)! };
}

/**
 * Why finishReset stopped before any password was sent: `pq: 'conflict'` when
 * another post-quantum key is bound to the address (an operator has to clear
 * it), `pq: 'claim'` when the claim failed some other way.
 */
export type ResetFailure = Failure & { pq?: 'conflict' | 'claim' };

/**
 * Finish a reset: the account's post-quantum binding claimed, then the new
 * password at both services, then a fresh reset copy.
 *
 * The services refuse a password change that is not also signed by the key in
 * the address's live binding, and a reset cannot wait for the next open to
 * claim one: opening needs the password this sets. So:
 *
 *   1. A reset copy left before the account had its seed (version 1) gets one
 *      here: `seed` when given (the caller keeps one across retries, so a
 *      retry renews the same claim instead of losing to it), otherwise a new
 *      one. The new password then seals the version 2 secret.
 *   2. The binding is claimed from it (pq-claim, exempt from the second
 *      signature). The same seed's live binding is simply renewed; another
 *      seed's answers 409, and nothing more is sent.
 *   3. Only then is the password change signed, with that secret.
 *
 * `secret` is what the account holds from now on: `key` itself when it already
 * carried a seed, otherwise a new array (the caller still owns `key`).
 */
export async function finishReset(services: Services, reset: PendingReset, key: Uint8Array,
  tickets: Record<string, string>, password: string,
  opts: { chainId: string; lang?: string; seed?: Uint8Array; fetchImpl?: typeof fetch }):
  Promise<{ ok: true; secret: Uint8Array; binding: Binding; deviceHolding: Holding; resetCopy: boolean } | ResetFailure> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const parsed = parseSecret(key);
  let secret = key;
  if (!parsed.seed) {
    const seed = opts.seed ?? newPqSeed();
    secret = secretV2(parsed.key, seed);
    if (!opts.seed) seed.fill(0);
  }
  const fresh = secret !== key;
  const drop = () => { if (fresh) secret.fill(0); };
  const binding = signBinding(signingKey(secret), secretSeed(secret)!);
  const claimed = await claimBinding(secret, binding, opts.chainId, fetchImpl);
  if (claimed !== 'ok') {
    drop();
    if (claimed === 'conflict') {
      return { ok: false, status: 409, error: 'another post-quantum key is bound to this account', pq: 'conflict' };
    }
    if (claimed === 'unreachable') return { ok: false, status: 0, error: 'the post-quantum key could not be claimed now', pq: 'claim' };
    return { ok: false, status: 403, error: 'the claim of the post-quantum key was refused', pq: 'claim' };
  }
  const out = await replacePassword(services, reset.email, secret, password, { id: reset.id, tickets }, opts.lang ?? '', fetchImpl);
  if (!out.ok) { drop(); return out; }
  forgetPendingReset();
  const resetCopy = await depositResetCopy(services, reset.email, secret, fetchImpl);
  return { ...out, secret, binding, resetCopy };
}

/**
 * Leave the account secret as it is now (version 2 once it holds its
 * post-quantum seed) at both services, keeping the current password: new
 * holdings through the same /v1/password a change uses, with the same second
 * step, then a fresh reset copy. The first open of post-quantum step 4 backs
 * the seed up this way (pqfirstopen.ts). The custodian sends its usual notice
 * that the password was replaced, though it is the same one.
 */
export async function backUpSecret(services: Services, email: string, secret: Uint8Array, password: string,
  proof: { factor: string; answer: string; nonce?: string; issued?: number }, lang = '',
  fetchImpl: typeof fetch = fetch): Promise<{ ok: true; deviceHolding: Holding } | Failure> {
  if (!secretSeed(secret)) return { ok: false, status: 401, error: new NoPqSeed().message };
  const out = await replacePassword(services, email, secret, password, { current: password, proof }, lang, fetchImpl);
  if (!out.ok) return out;
  if (!(await depositResetCopy(services, email, secret, fetchImpl))) {
    return { ok: false, status: 503, error: 'a service did not take the reset copy' };
  }
  return out;
}

/**
 * Change a known password, with the second step. `resetCopy` says whether
 * both services took the fresh reset copy: only then is this secret backed up
 * everywhere (the rule backUpSecret enforces), so only then may the caller
 * treat the post-quantum back-up as done (pqstate.ts backedUpElsewhere). A
 * service that kept an older copy would restore it at a reset.
 */
export async function changePassword(services: Services, email: string, secret: Uint8Array, current: string,
  password: string, proof: { factor: string; answer: string; nonce?: string; issued?: number }, lang = '',
  fetchImpl: typeof fetch = fetch): Promise<{ ok: true; deviceHolding: Holding; resetCopy: boolean } | Failure> {
  const out = await replacePassword(services, email, secret, password, { current, proof }, lang, fetchImpl);
  if (!out.ok) return out;
  const resetCopy = await depositResetCopy(services, email, secret, fetchImpl);
  return { ...out, resetCopy };
}

/* ---------------------------------------------------------------- watching and stopping */

/**
 * Ask the custodian to email the owner about a self-custody step
 * (tools/custodian/selfcustody.go). The date is under the signature.
 */
export async function selfCustodyNotice(services: Services, email: string, secret: Uint8Array,
  stage: 'requested' | 'cancelled' | 'confirmed', eligibleAt: number, lang: string,
  fetchImpl: typeof fetch = fetch): Promise<'sent' | 'too-soon' | 'failed'> {
  const date = new Uint8Array(8);
  new DataView(date.buffer).setBigUint64(0, BigInt(eligibleAt), false);
  const signed = await keySigned(secret, `selfcustody-${stage}`, email, '', date);
  const out = await post(fetchImpl, `${services.custodianUrl}/v1/selfcustody/notice`,
    { email: canonicalEmail(email), stage, eligible_at: eligibleAt, lang, ...signed });
  return out.ok ? 'sent' : out.status === 429 ? 'too-soon' : 'failed';
}

/** Whether a reset is open for this account, asked by a signed-in device. */
export async function resetStatus(services: Services, email: string, secret: Uint8Array,
  fetchImpl: typeof fetch = fetch): Promise<{ open: boolean; id?: string; readyAt?: number; hasCopy: boolean } | null> {
  let signed;
  try {
    signed = await keySigned(secret, 'status', email, '', new Uint8Array());
  } catch (err) {
    if (err instanceof NoPqSeed) return null;
    throw err;
  }
  const out = await post(fetchImpl, `${services.custodianUrl}/v1/reset/status`, { email: canonicalEmail(email), ...signed });
  if (!out.ok) return null;
  return { open: !!out.body.open, id: out.body.id, readyAt: out.body.ready_at ? Number(out.body.ready_at) * 1000 : undefined, hasCopy: !!out.body.has_copy };
}

/** Stop a reset from a signed-in device, at both services. */
export async function cancelResetWithKey(services: Services, email: string, secret: Uint8Array, id: string,
  fetchImpl: typeof fetch = fetch): Promise<boolean> {
  let any = false;
  for (const role of ROLES) {
    let signed;
    try {
      signed = await keySigned(secret, 'cancel', email, id, new Uint8Array());
    } catch (err) {
      if (err instanceof NoPqSeed) return false;
      throw err;
    }
    const out = await post(fetchImpl, `${urlOf(services, role)}/v1/reset/cancel`, { email: canonicalEmail(email), id, ...signed });
    if (out.ok && out.body.cancelled) any = true;
  }
  return any;
}

/** The notice's link: "#reset-cancel=<email, base64url>.<id>.<token>". */
export function parseCancelLink(hash: string): { email: string; id: string; token: string } | null {
  const m = /^#?reset-cancel=([A-Za-z0-9_-]+)\.([0-9a-f]{32})\.([0-9a-f]{64})$/.exec(hash);
  if (!m) return null;
  try {
    const email = new TextDecoder().decode(fromBase64(m[1]!.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (m[1]!.length % 4)) % 4)));
    return email.includes('@') ? { email, id: m[2]!, token: m[3]! } : null;
  } catch {
    return null;
  }
}

/** Stop a reset with the notice's link, at both services. */
export async function cancelResetWithLink(services: Services, link: { email: string; id: string; token: string },
  fetchImpl: typeof fetch = fetch): Promise<'cancelled' | 'already' | 'failed'> {
  let cancelled = false, failed = false;
  for (const role of ROLES) {
    const out = await post(fetchImpl, `${urlOf(services, role)}/v1/reset/cancel`, link);
    if (!out.ok) failed = true;
    else if (out.body.cancelled) cancelled = true;
  }
  return cancelled ? 'cancelled' : failed ? 'failed' : 'already';
}
