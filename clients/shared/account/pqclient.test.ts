import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
import { signBinding } from '../../sdk/src/pqbinding.ts';
import { BIND_PQ_GAS } from '../../sdk/src/pqchain.ts';
import { adoptKey, readAccount, updateAccount, type KeyStore } from './device.ts';
import { activateBinding, readBinding, type ActivateContext, type PqChain } from './pqclient.ts';

const key = new Uint8Array(32).fill(7);
const seed = new Uint8Array(32).fill(1);
const address = addressOfPublicKey(compressedPublicKey(key));
const binding = signBinding(key, seed);
const SPONSOR = '/api/test/v1/sponsor';
const GRANTER = 'yml1sponsor';

function memory(): KeyStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: (k) => { m.delete(k); } };
}

type Outcome = { succeeded: boolean; code: number; raw: { rawLog?: string } } | Error;

/**
 * The sponsor route and a chain, as far as activation sees them. Every call
 * goes into one log, in order, so the test can say what came first.
 */
function harness(opts: { sponsor?: number; list?: number | null; outcome?: Outcome; connectThrows?: boolean } = {}) {
  const log: string[] = [];
  const sent: Array<{ signer: string; typeUrl: string; value: Record<string, unknown>; gas?: number; granter?: string; rpcUrl: string; chainId: string }> = [];
  let signedSponsor = false;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    log.push(`${method} ${url}`);
    if (url === SPONSOR) {
      if (method === 'POST') signedSponsor = !!(init?.headers as Record<string, string> | undefined)?.['X-Yamale-Signature'];
      const status = opts.sponsor ?? 200;
      // The API's list: 5 unless the test says otherwise; null leaves it out, as an API that predates it did.
      const list = opts.list === undefined ? { list: 5 } : opts.list === null ? {} : { list: opts.list };
      return new Response(JSON.stringify(status === 200 ? { granted: true, granter: GRANTER, ...list } : { error: 'no' }), { status });
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const chain: PqChain = {
    rpcUrl: 'http://rpc.test', sponsorUrl: SPONSOR, sponsorList: 5,
    connect: (signer, options) => {
      if (opts.connectThrows) throw new Error('connection refused');
      return {
        async submit(messages, _memo, gas) {
          log.push('BIND');
          const [account] = await signer.getAccounts();
          for (const m of messages) {
            sent.push({ signer: account!.address, typeUrl: m.typeUrl, value: m.value as Record<string, unknown>, gas,
              granter: options.feeGranter, rpcUrl: options.rpcUrl, chainId: options.chainId });
          }
          const out = opts.outcome ?? { succeeded: true, code: 0, raw: { rawLog: '' } };
          if (out instanceof Error) throw out;
          return out as never;
        },
        disconnect() { log.push('disconnect'); },
      };
    },
  };
  const store = memory();
  const ctx: ActivateContext = { chainId: 'yamale-test-1', chain, fetchImpl, store };
  return { ctx, log, sent, store, signed: () => signedSponsor };
}

test('activation asks the sponsor first, then broadcasts one MsgBindPQKeys with the sponsor as fee granter', async () => {
  const h = harness();
  await adoptKey(key, 'a@b.c', 'the long password', h.store);
  const secret = secretV2(key, seed);
  assert.equal(await activateBinding(secret, binding, h.ctx), 'ok');
  assert.deepEqual(h.log, [`POST ${SPONSOR}`, 'BIND', 'disconnect']);
  assert.ok(h.signed(), 'the sponsorship request is signed');
  assert.equal(h.sent.length, 1);
  const [m] = h.sent;
  assert.equal(m!.typeUrl, '/blockchain.alias.v1.MsgBindPQKeys');
  assert.equal(m!.signer, address, 'signed with the account\'s own key');
  assert.equal(m!.value.signer, address);
  assert.equal(m!.granter, GRANTER);
  assert.equal(m!.gas, BIND_PQ_GAS);
  assert.equal(m!.rpcUrl, 'http://rpc.test');
  assert.equal(m!.chainId, 'yamale-test-1');
  assert.deepEqual(secret, secretV2(key, seed), 'the caller\'s secret is left as it was');
  const stored = readAccount(h.store)!;
  assert.equal(stored.sponsored, true);
  assert.equal(stored.sponsorList, 5, 'recorded, so the next activation does not ask again');
  assert.ok(!h.log.some((c) => c.endsWith('/activate')), 'the retired route is never called');
});

test('an account already sponsored at the list only reads who sponsors', async () => {
  const h = harness();
  await adoptKey(key, 'a@b.c', 'the long password', h.store);
  updateAccount({ sponsored: true, sponsorList: 5 }, h.store);
  assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'ok');
  assert.deepEqual(h.log, [`GET ${SPONSOR}`, 'BIND', 'disconnect']);
  assert.equal(h.sent[0]!.granter, GRANTER);
});

test('an account sponsored at an older list asks again', async () => {
  const h = harness();
  await adoptKey(key, 'a@b.c', 'the long password', h.store);
  updateAccount({ sponsored: true, sponsorList: 4 }, h.store);
  assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'ok');
  assert.equal(h.log[0], `POST ${SPONSOR}`);
  assert.equal(readAccount(h.store)!.sponsorList, 5);
});

test('the list recorded is the one the API answered with, not the app\'s own', async () => {
  const h = harness({ list: 6 });
  await adoptKey(key, 'a@b.c', 'the long password', h.store);
  assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'ok');
  assert.equal(readAccount(h.store)!.sponsorList, 6, 'chain.sponsorList is 5; the API said 6');
});

test('a sponsor answer without a list is recorded as stale, so the next activation asks again', async () => {
  const h = harness({ list: null });
  await adoptKey(key, 'a@b.c', 'the long password', h.store);
  assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'ok', 'the granter is still used');
  const stored = readAccount(h.store)!;
  assert.equal(stored.sponsored, true);
  assert.equal(stored.sponsorList, undefined);
  h.log.length = 0;
  assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'ok');
  assert.equal(h.log[0], `POST ${SPONSOR}`, 'asked again, signed, to be re-granted');
});

test('the chain asking for the second signature is a conflict too: other keys are bound', async () => {
  const h = harness({ outcome: { succeeded: false, code: 27, raw: { rawLog: 'yml1x: this account has post-quantum keys bound, so its transactions need a post-quantum signature too' } } as never });
  await adoptKey(key, 'a@b.c', 'the long password', h.store);
  assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'conflict');
});

test('the chain refusing other keys is a conflict', async () => {
  const h = harness({ outcome: { succeeded: false, code: 1107, raw: {
    rawLog: 'failed to execute message; message index: 0: this address already has post-quantum keys bound; only governance can clear them: post-quantum binding exists',
  } } });
  assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'conflict');
});

test('any other refusal, a sponsor that cannot grant, or a chain that cannot be reached is unreachable', async () => {
  const cases: Array<[string, Parameters<typeof harness>[0]]> = [
    ['another refusal', { outcome: { succeeded: false, code: 13, raw: { rawLog: 'fee allowance expired' } } }],
    ['a network failure while broadcasting', { outcome: new Error('fetch failed') }],
    ['a node that cannot be connected to', { connectThrows: true }],
    ['a sponsor that is down', { sponsor: 502 }],
    ['a sponsor that refuses', { sponsor: 401 }],
  ];
  for (const [name, opts] of cases) {
    const h = harness(opts);
    assert.equal(await activateBinding(secretV2(key, seed), binding, h.ctx), 'unreachable', name);
    if (opts?.sponsor) assert.ok(!h.log.includes('BIND'), `${name}: nothing is broadcast without a granter`);
    assert.ok(!h.log.some((c) => c.endsWith('/activate')), name);
  }
});

test('without a chain (the accounts page) nothing is sent and the next open in an app activates', async () => {
  const h = harness();
  assert.equal(await activateBinding(secretV2(key, seed), binding, { ...h.ctx, chain: undefined }), 'unreachable');
  assert.deepEqual(h.log, []);
});

test('the read route says whether the binding is the chain\'s', async () => {
  const answer = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const onChain = await readBinding(address, answer({ binding, state: 'active', on_chain: true }));
  assert.ok(onChain.state === 'active' && onChain.onChain === true);
  const atApi = await readBinding(address, answer({ binding, state: 'active', on_chain: false }));
  assert.ok(atApi.state === 'active' && atApi.onChain === false);
  const older = await readBinding(address, answer({ binding, state: 'pending', expires_at: 5 }));
  assert.ok(older.state === 'pending' && older.onChain === false && older.expiresAt === 5);
});
