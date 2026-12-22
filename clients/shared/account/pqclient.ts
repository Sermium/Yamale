/**
 * The post-quantum bindings at the traceability API, reached by every app at
 * /api/accounts/v1/pq/binding (deploy/nginx/yamale-account.conf), as the
 * accounts API's other routes are, and on chain.
 *
 *   GET  /v1/pq/binding/<address>           public: the binding, its state, its expiry, whether it is the chain's; 404 for none
 *   POST /v1/pq/binding                     claim a pending binding, signed (purpose pq-claim) over "<address>.<binding digest>"
 *
 * Activation is the transaction MsgBindPQKeys (x/alias) since part 4: the
 * account signs it with its own key, and the sponsor pays its fee. The API's
 * old activate route answers 410 and is never called.
 *
 * See tools/traceabilityapi/pqbinding.go, section 3 of
 * docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md, and
 * "The apps" in docs/superpowers/specs/2026-12-14-pq-step4-part4-bindings-on-chain-design.md.
 */

import type { OfflineSigner } from '@cosmjs/proto-signing';

import { signingKey } from '../../sdk/src/accountsecret.ts';
import { bindingDigest, type Binding } from '../../sdk/src/pqbinding.ts';
import { BIND_PQ_GAS, bindMessage } from '../../sdk/src/pqchain.ts';
import type { EncodeObject, SignerOptions, SubmitResult } from '../../sdk/src/signing.ts';
import { signedHeaders } from '../../sdk/src/traceabilityauth.ts';
import { readAccount, sponsorListOf, updateAccount, type KeyStore } from './device.ts';
import { ACCOUNTS_API } from './people.ts';
import { pqCosigner } from './pqcosigner.ts';

export type BindingRead =
  | { state: 'none' }
  /** onChain: the chain holds it (x/alias); false for a pending claim, or one the API activated before part 4. */
  | { state: 'pending' | 'active'; binding: Binding; expiresAt: number; onChain: boolean }
  | { state: 'unreachable'; detail: string };

export type ClaimResult = 'ok' | 'conflict' | 'refused' | 'unreachable';
/**
 * 'ok': committed, or the same keys were already on chain. 'conflict': other
 * keys are bound on chain. 'unreachable': anything else; the claim stays
 * pending and the next open tries again. 'gone' (no claim to activate) is the
 * API route's answer, kept for the callers; the transaction never gives it.
 */
export type ActivateResult = 'ok' | 'gone' | 'conflict' | 'unreachable';

/** What sending a transaction needs, for the apps that can (Pay and Jewels). */
export interface PqChain {
  /** The node's CometBFT RPC endpoint, absolute (CosmJS needs one). */
  rpcUrl: string;
  /** The traceability API's /v1/sponsor, as this app's host serves it. */
  sponsorUrl: string;
  /**
   * The sponsor's message list that carries MsgBindPQKeys (traceabilityapi
   * ownerList). A stored account sponsored at it or later is not asked again.
   */
  sponsorList: number;
  gasPrice?: number;
  /** Tests stand in for the chain here; by default an SDK ChainSigner. */
  connect?: (signer: OfflineSigner, options: SignerOptions) => Submitter;
}

/** The part of a ChainSigner activation uses. */
export interface Submitter {
  submit(messages: readonly EncodeObject[], memo?: string, gas?: number): Promise<Pick<SubmitResult, 'succeeded' | 'code' | 'error' | 'raw'>>;
  disconnect(): void;
}

export interface ActivateContext {
  chainId: string;
  /** Absent where the app has no chain to send to (the accounts page): activation is left to the next open in an app that has. */
  chain?: PqChain;
  fetchImpl?: typeof fetch;
  store?: KeyStore;
}

const PATH = `${ACCOUNTS_API}/v1/pq/binding`;

/** The chain's refusal of a second binding with other keys (x/alias ErrPQBindingExists). */
const OTHER_KEYS_BOUND = 'already has post-quantum keys bound';

/**
 * The refusal of a transaction without its second signature (x/alias
 * ErrPQSignatureRequired). Here it too means other keys are bound: with these,
 * the co-signer would have signed.
 */
const SECOND_SIGNATURE_ASKED = 'so its transactions need a post-quantum signature too';

export async function readBinding(address: string, fetchImpl: typeof fetch = fetch): Promise<BindingRead> {
  try {
    const res = await fetchImpl(`${PATH}/${encodeURIComponent(address)}`);
    if (res.status === 404) return { state: 'none' };
    if (!res.ok) return { state: 'unreachable', detail: `HTTP ${res.status}` };
    const body = await res.json() as { binding?: Binding; state?: string; expires_at?: number; on_chain?: boolean };
    if (!body.binding || (body.state !== 'pending' && body.state !== 'active')) return { state: 'unreachable', detail: 'an unreadable binding' };
    return { state: body.state, binding: body.binding, expiresAt: Number(body.expires_at ?? 0), onChain: body.on_chain === true };
  } catch (err) {
    return { state: 'unreachable', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Claim (or renew) a pending binding. The claim is a signed request too
 * (purpose pq-claim over "<address>.<binding digest>"), so a copy of a public
 * binding cannot renew or revive a claim (owner's decision, 2026-12-12).
 */
export async function claimBinding(secret: Uint8Array, b: Binding, chainId: string,
  fetchImpl: typeof fetch = fetch): Promise<ClaimResult> {
  const digest = bindingDigest(b);
  if (!digest) return 'refused';
  try {
    const res = await fetchImpl(PATH, {
      method: 'POST',
      headers: { ...signedHeaders(secret, 'pq-claim', chainId, `${b.address}.${digest}`), 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
    if (res.ok) return 'ok';
    if (res.status === 409) return 'conflict';
    return res.status === 0 || res.status === 429 || res.status >= 500 ? 'unreachable' : 'refused';
  } catch {
    return 'unreachable';
  }
}

/**
 * The sponsor's address once this account's allowance covers MsgBindPQKeys,
 * or null. A stored account already sponsored at the list is not asked again
 * (only who sponsors is read); otherwise the request is signed with this
 * secret (purpose sponsor), which the API re-grants once for an older list.
 * The list recorded is the one the API answered with (sponsorListOf).
 */
async function sponsorFor(secret: Uint8Array, address: string, ctx: ActivateContext & { chain: PqChain }): Promise<string | null> {
  const f = ctx.fetchImpl ?? fetch;
  const { chain } = ctx;
  const stored = readAccount(ctx.store);
  const mine = stored?.address === address ? stored : null;
  try {
    if (mine?.sponsored && (mine.sponsorList ?? 1) >= chain.sponsorList) {
      const res = await f(chain.sponsorUrl);
      if (!res.ok) return null;
      const granter = (await res.json() as { granter?: unknown }).granter;
      return typeof granter === 'string' && granter !== '' ? granter : null;
    }
    const res = await f(chain.sponsorUrl, { method: 'POST', headers: signedHeaders(secret, 'sponsor', ctx.chainId, address) });
    if (!res.ok) return null;
    const answer = await res.json() as { granter?: unknown; list?: unknown };
    const granter = answer.granter;
    if (typeof granter !== 'string' || granter === '') return null;
    if (mine) {
      // The list the API granted, not chain.sponsorList: an answer without one is recorded as stale.
      try { updateAccount({ sponsored: true, sponsorList: sponsorListOf(answer) }, ctx.store); } catch { /* forgotten meanwhile */ }
    }
    return granter;
  } catch {
    return null;
  }
}

async function chainSigner(signer: OfflineSigner, options: SignerOptions): Promise<Submitter> {
  // Loaded when a transaction is sent: the accounts page, which sends none, never loads CosmJS's client for it.
  const { ChainSigner } = await import('../../sdk/src/signing.ts');
  return new ChainSigner(signer, options);
}

/**
 * Make the binding this secret claimed active: the account binds its keys on
 * chain with MsgBindPQKeys, signed with its own key, the sponsor as fee
 * granter. `secret` is the account secret; it is not kept, and the copy of its
 * signing key the transaction is signed with is zeroed afterwards.
 */
export async function activateBinding(secret: Uint8Array, b: Binding, ctx: ActivateContext): Promise<ActivateResult> {
  if (!ctx.chain) return 'unreachable';
  if (!bindingDigest(b)) return 'conflict';
  const chain = ctx.chain;
  const granter = await sponsorFor(secret, b.address, { ...ctx, chain });
  if (!granter) return 'unreachable';
  const key = signingKey(secret).slice();
  let submitter: Submitter | null = null;
  try {
    const { DirectSecp256k1Wallet } = await import('@cosmjs/proto-signing');
    const wallet = await DirectSecp256k1Wallet.fromKey(key, 'yml');
    const options: SignerOptions = {
      rpcUrl: chain.rpcUrl, chainId: ctx.chainId, gasPrice: chain.gasPrice ?? 0, feeGranter: granter,
      // Nothing is bound the first time, and the transaction is signed once. A
      // repeat, after an answer that was lost, finds these keys bound.
      cosigner: pqCosigner(async (use) => use(secret)),
    };
    submitter = chain.connect ? chain.connect(wallet, options) : await chainSigner(wallet, options);
    const out = await submitter.submit([bindMessage(b, b.address)], '', BIND_PQ_GAS);
    if (out.succeeded) return 'ok';
    const log = `${out.raw?.rawLog ?? ''} ${out.error?.raw ?? ''}`;
    return log.includes(OTHER_KEYS_BOUND) || log.includes(SECOND_SIGNATURE_ASKED) ? 'conflict' : 'unreachable';
  } catch {
    return 'unreachable';
  } finally {
    try { submitter?.disconnect(); } catch { /* nothing held */ }
    key.fill(0);
  }
}
