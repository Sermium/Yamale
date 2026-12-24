import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { ask, cancel, confirm, isPublished, keyToShow, standingOf, termsHash, type Message, type Notice, type Steps } from './selfcustody.ts';

const root = new URL('../../../', import.meta.url);
const shipped = readFileSync(new URL('x/selfcustody/types/acknowledgement-v2.md', root), 'utf8');
const terms = { version: '2026-12-1', hash: termsHash(shipped), delaySeconds: 172_800, expirySeconds: 2_592_000 };

function steps(over: Partial<Steps> = {}, notice: Notice = 'sent') {
  const log: string[] = [];
  const messages: Message[] = [];
  const s: Steps = {
    address: 'yml1me', terms, now: () => 1000,
    notify: async (stage, at) => { log.push(`mail ${stage} ${at}`); return notice; },
    submit: async (m) => { log.push(m.typeUrl.split('.').pop()!); messages.push(m); return { ok: true }; },
    ...over,
  };
  return { s, log, messages };
}

test('the text shown is the published one, whatever the line endings', () => {
  const lf = shipped.replace(/\r\n/g, '\n');
  assert.equal(termsHash(lf.replace(/\n/g, '\r\n')), termsHash(lf));
  assert.ok(isPublished(shipped, terms));
  assert.ok(!isPublished(`${shipped} `, terms), 'one more space is another text');
  assert.ok(!isPublished(shipped, { ...terms, version: '2026-09-1' }));
  const copy = readFileSync(new URL('docs/legal/key-disclosure-acknowledgement-v2.md', root), 'utf8');
  assert.equal(termsHash(copy), terms.hash, 'the copy people can read online is the same text');
});

test('where a request stands follows the chain clock', () => {
  assert.equal(standingOf(200, 900, 199).step, 'waiting');
  assert.equal(standingOf(200, 900, 200).step, 'ready');
  assert.equal(standingOf(200, 900, 900).step, 'none', 'lapsed');
});

test('asking writes to the owner first, then sends the request with the terms', async () => {
  const { s, log, messages } = steps();
  assert.deepEqual(await ask(s), { ok: true });
  assert.deepEqual(log, ['mail requested 173800', 'MsgRequestDisclosure']);
  assert.deepEqual(messages[0]!.value, { account: 'yml1me', acknowledgementVersion: '2026-12-1', acknowledgementHash: terms.hash });
});

test('a request whose notice failed is not sent', async () => {
  for (const [notice, why] of [['failed', 'notice'], ['too-soon', 'notice-too-soon']] as const) {
    const { s, messages } = steps({}, notice);
    assert.deepEqual(await ask(s), { ok: false, why });
    assert.equal(messages.length, 0);
  }
});

test('an account with no email registered can still ask', async () => {
  const { s, log } = steps({ notify: null });
  assert.deepEqual(await ask(s), { ok: true });
  assert.deepEqual(log, ['MsgRequestDisclosure']);
});

test('cancelling and confirming do not depend on the email', async () => {
  for (const [run, name] of [[cancel, 'MsgCancelDisclosure'], [confirm, 'MsgConfirmDisclosure']] as const) {
    const { s, log } = steps({ notify: async () => { throw new Error('no mail'); } });
    assert.deepEqual(await run(s), { ok: true });
    assert.deepEqual(log, [name]);
  }
});

test('a refusal by the chain is passed on, and announced to nobody', async () => {
  const { s, log } = steps({ submit: async () => ({ ok: false, message: 'too early', next: 'wait' }) });
  assert.deepEqual(await confirm(s), { ok: false, why: 'chain', message: 'too early', next: 'wait' });
  assert.deepEqual(log, []);
});

test('the key shown is the signing key alone, not the post-quantum seed', () => {
  const key = new Uint8Array(32).fill(7);
  const seed = new Uint8Array(32).fill(9);
  assert.equal(keyToShow(secretV2(key, seed)), '07'.repeat(32));
  assert.equal(keyToShow(key), '07'.repeat(32));
});
