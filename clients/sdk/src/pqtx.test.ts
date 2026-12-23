import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fromBase64 } from '@cosmjs/encoding';
import { DirectSecp256k1Wallet, makeSignDoc } from '@cosmjs/proto-signing';
import { MsgExec } from 'cosmjs-types/cosmos/authz/v1beta1/tx.js';
import { TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx.js';

import { secretV2 } from './accountsecret.ts';
import { describeTxResult, translateError } from './errors.ts';
import { fromHex, toHex } from './jewel.ts';
import { signBinding } from './pqbinding.ts';
import { bindMessage } from './pqchain.ts';
import { pqSign } from './pqsign.ts';
import { attachPqSignatures, cosignRequest, encodeTxRaw, PQ_TX_CONTEXT, PQ_TX_GAS, type PqCosigner } from './pqtx.ts';
import { chainRegistry } from './registry.ts';
import { ChainSigner, send, type SignerOptions } from './signing.ts';

const FILE = fileURLToPath(new URL('../../../testdata/vectors/pq-tx.json', import.meta.url));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const KEY = fill(32, 0x11);
const SEED = fill(32, 0x22);
const CHAIN = 'yamale-pq-test';
const ACCOUNT = { accountNumber: 5, sequence: 3 };

const cosigner = (ready: boolean): PqCosigner => ({
  ready: async () => ready,
  sign: async (bytes) => pqSign(secretV2(KEY, SEED), bytes, PQ_TX_CONTEXT, { deterministic: true }),
});

/** A ChainSigner over a node that only remembers what it was sent. */
async function signerOver(options: Partial<SignerOptions>) {
  const wallet = await DirectSecp256k1Wallet.fromKey(KEY, 'yml');
  const address = (await wallet.getAccounts())[0]!.address;
  const signer = new ChainSigner(wallet, { rpcUrl: 'http://node', chainId: CHAIN, ...options });
  const sent: { broadcast?: Uint8Array; classic?: unknown[] } = {};
  const answer = { code: 0, transactionHash: 'AB', height: 1, rawLog: '', gasUsed: 1n };
  (signer as any).client = {
    getSequence: async () => ACCOUNT,
    broadcastTx: async (bytes: Uint8Array) => { sent.broadcast = bytes; return answer; },
    signAndBroadcast: async (...args: unknown[]) => { sent.classic = args; return answer; },
  };
  return { signer, address, sent };
}

// Go reads this file and runs the transaction through the node's whole ante
// chain (app/ante_pq_test.go), so the bytes are the ones a node would accept.
test('a transaction signed twice is what the chain verifies', async () => {
  const { signer, address, sent } = await signerOver({ cosigner: cosigner(true), feeGranter: undefined });
  const out = await signer.submit([send(address, address, [{ denom: 'uyml', amount: '1' }])], 'rent', 200_000);
  assert.equal(out.succeeded, true);
  assert.equal(sent.classic, undefined);
  const binding = signBinding(KEY, SEED, { deterministic: true });
  const vector = {
    note: 'Written by clients/sdk/src/pqtx.test.ts with YAMALE_WRITE_VECTORS=1. Read by app/ante_pq_test.go, which puts tx_hex through the node\'s ante chain; regenerate deliberately or both suites go red.',
    chain_id: CHAIN,
    address,
    account_number: ACCOUNT.accountNumber,
    sequence: ACCOUNT.sequence,
    gas_limit: 200_000 + PQ_TX_GAS,
    bind_message_hex: toHex(chainRegistry().encode(bindMessage(binding, address) as never)),
    tx_hex: toHex(sent.broadcast!),
  };
  if (process.env.YAMALE_WRITE_VECTORS === '1') writeFileSync(FILE, JSON.stringify(vector, null, 2) + '\n');
  assert.deepEqual(JSON.parse(readFileSync(FILE, 'utf8')), vector);
});

test('an account that does not sign twice sends as before', async () => {
  for (const options of [{}, { cosigner: cosigner(false) }]) {
    const { signer, address, sent } = await signerOver(options);
    await signer.submit([send(address, address, [])], 'rent', 200_000);
    assert.equal(sent.broadcast, undefined);
    assert.equal((sent.classic![2] as { gas: string }).gas, '200000', 'and pays for no second signature');
  }
});

// The Wallet receives an application's bytes and returns them changed. What
// comes out must be the very transaction Go already checked.
test('a wallet asked by another app produces the transaction the chain verifies', async () => {
  const vector = JSON.parse(readFileSync(FILE, 'utf8'));
  const want = TxRaw.decode(fromHex(vector.tx_hex));
  const signatures = attachPqSignatures(new Uint8Array(), [{ signer: vector.address, mldsa65Signature: new Uint8Array(3309) }]).length;
  const plain = want.bodyBytes.slice(0, want.bodyBytes.length - signatures);
  const tx = { bodyBytes: plain, authInfoBytes: want.authInfoBytes, chainId: CHAIN, accountNumber: BigInt(ACCOUNT.accountNumber) };

  const body = await cosignRequest(cosigner(true), vector.address, tx);
  const wallet = await DirectSecp256k1Wallet.fromKey(KEY, 'yml');
  const { signature } = await wallet.signDirect(vector.address, makeSignDoc(body, tx.authInfoBytes, CHAIN, ACCOUNT.accountNumber));
  assert.equal(toHex(encodeTxRaw(body, tx.authInfoBytes, fromBase64(signature.signature))), vector.tx_hex);

  assert.equal(await cosignRequest(cosigner(false), vector.address, tx), plain, 'not bound: as it came');
  assert.equal(await cosignRequest(undefined, vector.address, tx), plain, 'no second key here: as it came');
  assert.equal(await cosignRequest(cosigner(true), vector.address, { ...tx, bodyBytes: body }), body, 'never two extensions');
});

test('the second key is never lent to another app for self-custody', async () => {
  const wrapped = (typeUrl: string) => TxBody.encode(TxBody.fromPartial({ messages: [{
    typeUrl: '/cosmos.authz.v1beta1.MsgExec',
    value: MsgExec.encode(MsgExec.fromPartial({ grantee: 'yml1a', msgs: [{ typeUrl, value: new Uint8Array([10, 1, 97]) }] })).finish(),
  }] })).finish();
  const ask = (typeUrl: string, c = cosigner(true)) => cosignRequest(c, 'yml1a',
    { bodyBytes: wrapped(typeUrl), authInfoBytes: new Uint8Array(), chainId: CHAIN, accountNumber: 1n });
  for (const step of ['MsgRequestDisclosure', 'MsgConfirmDisclosure']) {
    await assert.rejects(ask(`/blockchain.selfcustody.v1.${step}`), (err: Error) => /does not sign this/.test(translateError(err.message).message));
    assert.ok(await ask(`/blockchain.selfcustody.v1.${step}`, cosigner(false)), 'an account with one key is no concern of this rule');
  }
  assert.ok(await ask('/blockchain.selfcustody.v1.MsgCancelDisclosure'), 'cancelling protects the account');
});

test('an app signing through the wallet leaves gas for the second signature', async () => {
  for (const [bound, gas] of [[true, 200_000 + PQ_TX_GAS], [false, 200_000]] as const) {
    const { signer, address, sent } = await signerOver({ mayBeCosigned: async () => bound });
    await signer.submit([send(address, address, [])], '', 200_000);
    assert.equal((sent.classic![2] as { gas: string }).gas, String(gas));
  }
});

test('the chain’s refusals say what to do', () => {
  const required = describeTxResult(27, 'yml1abc: this account has post-quantum keys bound, so its transactions need a post-quantum signature too');
  assert.match(required.error!.nextStep!, /reload/);
  const invalid = describeTxResult(28, 'yml1abc: the post-quantum signature does not verify: that is not a valid post-quantum signature of this transaction');
  assert.match(invalid.error!.message, /second signature/);
});
