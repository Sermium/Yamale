/**
 * Post-quantum bindings on chain (docs/superpowers/specs/2026-12-14-pq-step4-part4-bindings-on-chain-design.md).
 *
 * The binding the browser already signs (pqbinding.ts) becomes the transaction
 * MsgBindPQKeys, and the chain answers for it at
 * /yamale/blockchain/alias/v1/pq_binding/{address}. Nothing here builds the
 * binding message or its signatures again; it only moves them between the
 * traceability API's shape (base64 strings) and the chain's (bytes).
 */

import type { EncodeObject } from '@cosmjs/proto-signing';

import { abciQuery, decoded, type Outcome } from './abci.ts';
import { QueryPQBindingRequest, QueryPQBindingResponse } from './generated/blockchain/alias/v1/query.ts';
import { toBase64 } from './jewel.ts';
import type { Binding } from './pqbinding.ts';

/**
 * Gas limit for a transaction carrying one MsgBindPQKeys.
 *
 * Reasoned, not measured on a live chain. The handler charges
 * types.PQBindGas = 400,000 for the ML-DSA-65 verification
 * (x/alias/keeper/msg_server_pq_binding.go). On top of that, with the SDK's
 * defaults: the transaction is about 6.6 KB and costs TxSizeCostPerByte = 10
 * per byte (about 66,000); the secp256k1 signature check is 1,000; the
 * binding is written to the store at 30 gas per byte of value (about 200,000
 * for ~6.6 KB) plus 2,000 flat per write, for the binding and the digest
 * index; reads cost 1,000 flat plus 3 per byte. That adds to roughly
 * 700,000, so 1,500,000 leaves more than double for fees, events and the
 * ante chain. Gas is only charged for what is used, so the margin costs the
 * sender nothing but a larger reserved fee.
 */
export const BIND_PQ_GAS = 1_500_000;

function fromB64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The message that binds `signer`'s post-quantum keys on chain. The signer must be the binding's address. */
export function bindMessage(b: Binding, signer: string): EncodeObject {
  if (b.address !== signer) throw new Error('the binding names another address than the signer');
  return {
    typeUrl: '/blockchain.alias.v1.MsgBindPQKeys',
    value: {
      signer,
      secp256k1PublicKey: fromB64(b.secp256k1_public_key),
      xwingPublicKey: fromB64(b.xwing_public_key),
      mldsa65PublicKey: fromB64(b.mldsa65_public_key),
      secp256k1Signature: fromB64(b.secp256k1_signature),
      mldsa65Signature: fromB64(b.mldsa65_signature),
    },
  };
}

/**
 * The binding the chain holds for an address, or null when it holds none
 * (the REST gateway answers 404). Any other failure throws, so a node that is
 * down is never read as "no binding".
 */
export async function readChainBinding(
  rest: string, address: string, fetchImpl: typeof fetch = fetch,
): Promise<Binding | null> {
  const url = `${rest.replace(/\/+$/, '')}/yamale/blockchain/alias/v1/pq_binding/${encodeURIComponent(address)}`;
  const res = await fetchImpl(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`the chain answered ${res.status} for the post-quantum binding of ${address}`);
  const body = (await res.json()) as { binding?: Partial<Binding> | null };
  const b = body?.binding;
  if (!b) return null;
  const keys: Array<keyof Binding> = [
    'address', 'secp256k1_public_key', 'xwing_public_key', 'mldsa65_public_key', 'secp256k1_signature', 'mldsa65_signature',
  ];
  for (const k of keys) if (typeof b[k] !== 'string') throw new Error(`the chain's binding has no ${k}`);
  return {
    address: b.address!, secp256k1_public_key: b.secp256k1_public_key!, xwing_public_key: b.xwing_public_key!,
    mldsa65_public_key: b.mldsa65_public_key!, secp256k1_signature: b.secp256k1_signature!,
    mldsa65_signature: b.mldsa65_signature!,
  };
}


/**
 * The binding the chain holds for an address, over the node's RPC, which is
 * where a transaction is about to go; null when it holds none. The public
 * gateways do not serve every REST path to a browser, and every app has the RPC.
 */
export async function readBoundKeys(address: string): Promise<Outcome<Binding | null>> {
  const out = await abciQuery('/blockchain.alias.v1.Query/PQBinding',
    QueryPQBindingRequest.encode(QueryPQBindingRequest.fromPartial({ address })).finish());
  if (!out.ok) return out.reason === 'not-found' || /no post-quantum/i.test(out.detail) ? { ok: true, height: 0, value: null } : out;
  const d = decoded(out, (b) => QueryPQBindingResponse.decode(b));
  if (!d.ok) return d;
  const b = d.value.binding;
  return { ok: true, height: d.height, value: b ? {
    address: b.address, secp256k1_public_key: toBase64(b.secp256k1PublicKey), xwing_public_key: toBase64(b.xwingPublicKey),
    mldsa65_public_key: toBase64(b.mldsa65PublicKey), secp256k1_signature: toBase64(b.secp256k1Signature),
    mldsa65_signature: toBase64(b.mldsa65Signature),
  } : null };
}

/**
 * Whether an account may have keys bound: true unless the chain says it has
 * none. Only for making room in the gas limit, where a wrong yes costs nothing
 * and a wrong no loses the transaction.
 */
export async function hasBoundKeys(address: string): Promise<boolean> {
  const bound = await readBoundKeys(address);
  return !bound.ok || bound.value !== null;
}
