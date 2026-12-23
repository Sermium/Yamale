/**
 * A transaction's post-quantum signature
 * (docs/superpowers/specs/2026-12-22-pq-step4-part5-transaction-signatures-design.md).
 *
 * An account that has bound post-quantum keys on chain signs each transaction
 * twice. The ML-DSA-65 signature is over the SignDoc of the transaction without
 * it, and is then appended to the body as the extension PQTxSignatures, which
 * has to be the body's last field. The secp256k1 signature comes last, over
 * everything.
 */

import { makeSignBytes } from '@cosmjs/proto-signing';
import { TxBody } from 'cosmjs-types/cosmos/tx/v1beta1/tx.js';

import { PQTxSignatures } from './generated/blockchain/alias/v1/pq_tx_signature.ts';

/** The ML-DSA context string of a transaction signature (pqSign); pqsig.TxContext in Go. */
export const PQ_TX_CONTEXT = 'yamale/tx/v1';
export const PQ_TX_SIGNATURES_TYPE_URL = '/blockchain.alias.v1.PQTxSignatures';

/**
 * What a post-quantum signature adds to a transaction's gas limit: about
 * 33,000 for its size, 21,000 to read the binding and 10,000 to verify it.
 * TestPQSignatureGas (app/ante_pq_test.go) holds the chain under 90,000.
 */
export const PQ_TX_GAS = 100_000;

/**
 * Signs transactions with an account's post-quantum key, when it has one to
 * sign with.
 */
export interface PqCosigner {
  /** Whether this account signs twice. Asked before the fee is fixed. */
  ready(address: string): Promise<boolean>;
  /** The ML-DSA-65 signature of these bytes, with the context PQ_TX_CONTEXT. */
  sign(signBytes: Uint8Array): Promise<Uint8Array>;
}

function varint(n: number): number[] {
  const out: number[] = [];
  for (; n > 0x7f; n >>>= 7) out.push((n & 0x7f) | 0x80);
  out.push(n);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** One length-delimited protobuf field (wire type 2). */
const field = (number: number, bytes: Uint8Array): Uint8Array =>
  concat(Uint8Array.from([...varint((number << 3) | 2), ...varint(bytes.length)]), bytes);

/**
 * The transaction body with its post-quantum signatures attached.
 *
 * Appended to the encoded body rather than set on the message and encoded
 * again: the chain takes these exact bytes off the end, and what is left has to
 * be, byte for byte, what was signed.
 */
export function attachPqSignatures(body: Uint8Array, signatures: { signer: string; mldsa65Signature: Uint8Array }[]): Uint8Array {
  const option = concat( // google.protobuf.Any
    field(1, new TextEncoder().encode(PQ_TX_SIGNATURES_TYPE_URL)),
    field(2, PQTxSignatures.encode({ signatures }).finish()));
  return concat(body, field(1023, option)); // TxBody.extension_options
}

/** A transaction as it stands before its secp256k1 signature. */
export interface UnsignedTx {
  bodyBytes: Uint8Array;
  authInfoBytes: Uint8Array;
  chainId: string;
  accountNumber: bigint;
}

/** The body of `tx` carrying the signer's post-quantum signature, ready for the secp256k1 one. */
export async function cosignBody(cosigner: PqCosigner, signer: string, tx: UnsignedTx): Promise<Uint8Array> {
  const mldsa65Signature = await cosigner.sign(makeSignBytes(tx));
  return attachPqSignatures(tx.bodyBytes, [{ signer, mldsa65Signature }]);
}

/** What the Wallet answers an application that asks for one of these. errors.ts explains it. */
export const NOT_FOR_ANOTHER_APP = 'self-custody is not signed for another application';

const WAY_OUT = ['MsgRequestDisclosure', 'MsgConfirmDisclosure'].map((m) => `/blockchain.selfcustody.v1.${m}`);

/** Whether the bytes name a self-custody step at any depth: a type URL is always plain text. */
function namesWayOut(body: Uint8Array): boolean {
  const text = new TextDecoder('latin1').decode(body);
  return WAY_OUT.some((url) => text.includes(url));
}

/**
 * The same for a transaction another application built (the Wallet's approval
 * window): signed a second time when the account has a key for it, and left as
 * it came otherwise. A body that already carries an extension is left alone:
 * the chain accepts one signature list, in last place, and refuses the rest.
 *
 * The two steps of self-custody are refused. They end the account's protection
 * for good, the chain asks for this signature on them so that nobody else can
 * take them, and a request from outside is exactly somebody else.
 */
export async function cosignRequest(cosigner: PqCosigner | undefined, signer: string, tx: UnsignedTx): Promise<Uint8Array> {
  if (!cosigner || TxBody.decode(tx.bodyBytes).extensionOptions.length > 0) return tx.bodyBytes;
  if (!(await cosigner.ready(signer))) return tx.bodyBytes;
  if (namesWayOut(tx.bodyBytes)) throw new Error(NOT_FOR_ANOTHER_APP);
  return cosignBody(cosigner, signer, tx);
}

/** The transaction as it is broadcast (cosmos.tx.v1beta1.TxRaw), with one signer. */
export function encodeTxRaw(body: Uint8Array, authInfo: Uint8Array, signature: Uint8Array): Uint8Array {
  return concat(field(1, body), field(2, authInfo), field(3, signature));
}
