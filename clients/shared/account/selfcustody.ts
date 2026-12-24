/**
 * Taking one's own private key: ask, wait, confirm (x/selfcustody;
 * docs/superpowers/specs/2026-12-24-selfcustody-in-pay-design.md).
 *
 * This module holds what does not depend on a screen: what the chain says about
 * an account, whether the text this app shows is the text the chain publishes,
 * the order of the steps, and the key itself. Pay shows them (TakeKey.tsx); the
 * banner every app shows while a request is open is SelfCustodyBanner.tsx.
 *
 * The key never left this device to begin with. What the chain adds is the
 * waiting period, the public record, and the end of the post-quantum rule for
 * the account, which is why the app shows the key only once the chain says it
 * was confirmed.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { abciQuery, chainHead, decoded, type Outcome } from '../../sdk/src/abci.ts';
import { signingKey } from '../../sdk/src/accountsecret.ts';
import {
  QueryDisclosureRequest, QueryDisclosureResponse, QueryParamsResponse, QueryRequestRequest, QueryRequestResponse,
} from '../../sdk/src/generated/blockchain/selfcustody/v1/query.ts';

export interface Terms { version: string; hash: string; delaySeconds: number; expirySeconds: number }

export type Standing =
  | { step: 'none' }
  /** Asked for; it can be confirmed from `eligibleAt` until `expiresAt` (unix seconds). */
  | { step: 'waiting' | 'ready'; eligibleAt: number; expiresAt: number }
  /** The key was taken, for good. */
  | { step: 'taken'; at: number };

const path = (q: string) => `/blockchain.selfcustody.v1.Query/${q}`;

export async function readTerms(): Promise<Outcome<Terms>> {
  const out = decoded(await abciQuery(path('Params')), (b) => QueryParamsResponse.decode(b));
  if (!out.ok) return out;
  const p = out.value.params;
  if (!p) return { ok: false, reason: 'refused', detail: 'the chain publishes no terms' };
  return { ok: true, height: out.height, value: {
    version: p.acknowledgementVersion, hash: p.acknowledgementHash.toLowerCase(),
    delaySeconds: Number(p.disclosureDelay), expirySeconds: Number(p.requestExpiry),
  } };
}

/** Where the account stands, by the chain's own clock. */
export async function readStanding(address: string): Promise<Outcome<Standing>> {
  const [taken, asked, head] = await Promise.all([
    abciQuery(path('Disclosure'), QueryDisclosureRequest.encode({ account: address }).finish()),
    abciQuery(path('Request'), QueryRequestRequest.encode({ account: address }).finish()),
    chainHead(),
  ]);
  const d = decoded(taken, (b) => QueryDisclosureResponse.decode(b));
  if (!d.ok) return d;
  if (d.value.disclosed) return { ok: true, height: d.height, value: { step: 'taken', at: Number(d.value.disclosure?.disclosedAt ?? 0) } };
  const r = decoded(asked, (b) => QueryRequestResponse.decode(b));
  if (!r.ok) return r;
  if (!r.value.pending) return { ok: true, height: r.height, value: { step: 'none' } };
  if (!head.ok) return head;
  return { ok: true, height: r.height, value: standingOf(Number(r.value.eligibleAt), Number(r.value.expiresAt), head.value.time) };
}

/** A request that lapsed changed nothing, and can be made again: it counts as none. */
export function standingOf(eligibleAt: number, expiresAt: number, now: number): Standing {
  if (now >= expiresAt) return { step: 'none' };
  return { step: now >= eligibleAt ? 'ready' : 'waiting', eligibleAt, expiresAt };
}

/** The fingerprint the chain records (x/selfcustody/types/params.go): sha256 with LF line endings. */
export function termsHash(text: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))));
}

/** Whether `text` is what the chain publishes. An app that shows another one must not ask anybody to accept it. */
export function isPublished(text: string, terms: Terms): boolean {
  return termsHash(text) === terms.hash && text.includes(`version ${terms.version}`);
}

/** The private key as wallets import it: 64 hex digits. The post-quantum seed is not part of it. */
export function keyToShow(secret: Uint8Array): string {
  return bytesToHex(signingKey(secret));
}

export type Notice = 'sent' | 'too-soon' | 'failed';
export interface Message { typeUrl: string; value: Record<string, string> }
export interface Sent { ok: boolean; message?: string; next?: string }

export interface Steps {
  address: string;
  terms: Terms;
  /** Null when the account has no email registered with the services: there is nowhere to write. */
  notify: ((stage: 'requested' | 'cancelled' | 'confirmed', eligibleAt: number) => Promise<Notice>) | null;
  submit(message: Message): Promise<Sent>;
  /** Unix seconds. */
  now(): number;
}

export type StepResult = { ok: true } | { ok: false; why: 'notice' | 'notice-too-soon' } | { ok: false; why: 'chain'; message?: string; next?: string };

const agreed = (s: Steps) => ({ account: s.address, acknowledgementVersion: s.terms.version, acknowledgementHash: s.terms.hash });
const answer = (r: Sent): StepResult => (r.ok ? { ok: true } : { ok: false, why: 'chain', message: r.message, next: r.next });

/** Ask. The email goes first: a request the owner was not told about is not sent. */
export async function ask(s: Steps): Promise<StepResult> {
  if (s.notify) {
    const notice = await s.notify('requested', s.now() + s.terms.delaySeconds);
    if (notice !== 'sent') return { ok: false, why: notice === 'too-soon' ? 'notice-too-soon' : 'notice' };
  }
  return answer(await s.submit({ typeUrl: '/blockchain.selfcustody.v1.MsgRequestDisclosure', value: agreed(s) }));
}

/** Cancelling protects the account, so nothing may stand in its way: the email follows, and may fail. */
export async function cancel(s: Steps): Promise<StepResult> {
  const out = answer(await s.submit({ typeUrl: '/blockchain.selfcustody.v1.MsgCancelDisclosure', value: { account: s.address, reason: '' } }));
  if (out.ok) await s.notify?.('cancelled', 0).catch(() => 'failed');
  return out;
}

/** Confirm. Final on chain, so its email cannot be a condition: it follows. */
export async function confirm(s: Steps): Promise<StepResult> {
  const out = answer(await s.submit({ typeUrl: '/blockchain.selfcustody.v1.MsgConfirmDisclosure', value: agreed(s) }));
  if (out.ok) await s.notify?.('confirmed', 0).catch(() => 'failed');
  return out;
}
