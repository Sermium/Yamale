import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { bindingDigest, bindingMatchesSeed, type Binding } from '../../sdk/src/pqbinding.ts';
import { adoptKey, readAccount, resealAccount, sealedVersion, unlockAccount, updateAccount, type KeyStore } from './device.ts';
import { backedUpElsewhere, backupPending, finishBackup, forgetPq, heldSecret, lookOnly, pqState, requestBackupCode, staleHere, startFirstOpen, type PqContext } from './pqstate.ts';

const PASSWORD = 'the long password';
const key = () => new Uint8Array(32).fill(7);

function memory(): KeyStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: (k) => { m.delete(k); } };
}

/** The traceability API's bindings and both account services, enough for these flows. */
function world(opts: { activateConflict?: boolean } = {}) {
  const calls: string[] = [];
  let binding: { b: Binding; state: 'pending' | 'active' } | null = null;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    if (url.endsWith('/v1/health')) return json({ ok: true });
    if (url.includes('/v1/pq/binding')) {
      if (method === 'GET') return binding ? json({ binding: binding.b, state: binding.state, expires_at: 1 }) : json({ error: 'none' }, 404);
      if (url.endsWith('/activate')) {
        if (!binding) return json({ error: 'none' }, 404);
        if (opts.activateConflict) return json({ error: 'another binding is live' }, 409);
        binding.state = 'active';
        return json({});
      }
      // A claim is a signed request (pq-claim), as the API requires since the Task 4 review.
      if (!(init?.headers as Record<string, string> | undefined)?.['X-Yamale-Signature']) return json({ error: 'unsigned' }, 401);
      const b = JSON.parse(String(init!.body)) as Binding;
      if (binding && bindingDigest(binding.b) !== bindingDigest(b)) return json({ error: 'taken' }, 409);
      binding = binding ?? { b, state: 'pending' };
      return json({});
    }
    if (url.endsWith('/v1/signin/start')) return json({ factor: 'totp' });
    return json({ address: 'x' });
  }) as unknown as typeof fetch;
  const ctx: PqContext = { services: { custodianUrl: 'http://custodian', recoveryUrl: 'http://recovery' }, chainId: 'yamale-test-1', fetchImpl, store: memory() };
  return { ctx, calls, binding: () => binding };
}

test('an account only on this device is upgraded and its binding made active in one open', async () => {
  forgetPq();
  const w = world();
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  const opened = await unlockAccount(readAccount(w.ctx.store)!, PASSWORD);
  const next = await startFirstOpen(opened, PASSWORD, w.ctx);
  assert.notEqual(next, opened, 'a new array, for the app to swap in');
  assert.deepEqual(opened, key(), 'the one passed in is left to the caller');
  assert.equal(next.length, 65);
  assert.equal(pqState().outcome, 'ready');
  assert.equal(w.binding()!.state, 'active');
  const here = readAccount(w.ctx.store)!;
  assert.equal(sealedVersion(here), 2);
  assert.deepEqual(await unlockAccount(here, PASSWORD), next);
  assert.ok(bindingMatchesSeed(w.binding()!.b, next.subarray(33)));
});

test('an enrolled account waits for the second step, then backs up and activates', async () => {
  forgetPq();
  const w = world();
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  const next = await startFirstOpen(key(), PASSWORD, w.ctx);
  assert.equal(pqState().outcome, 'backup');
  assert.equal(w.binding()!.state, 'pending');
  const started = await requestBackupCode();
  assert.ok(started.ok && started.factor === 'totp');
  assert.equal(await finishBackup({ factor: 'totp', answer: '123456' }), 'ready');
  assert.equal(w.binding()!.state, 'active');
  assert.equal(readAccount(w.ctx.store)!.pqBackup, bindingDigest(w.binding()!.b));
  for (const u of ['POST http://custodian/v1/password', 'POST http://recovery/v1/password', 'POST http://custodian/v1/reset/deposit', 'POST http://recovery/v1/reset/deposit']) {
    assert.ok(w.calls.includes(u), u);
  }
  // Opened again later: nothing more to do.
  const again = await startFirstOpen(next, PASSWORD, w.ctx);
  assert.equal(again, next);
  assert.equal(pqState().outcome, 'ready');
});

test('a password change that deposits the new secret itself completes the back-up', async () => {
  forgetPq();
  const w = world();
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  const next = await startFirstOpen(key(), PASSWORD, w.ctx);
  assert.equal(pqState().outcome, 'backup');
  await backedUpElsewhere(secretV2(key(), new Uint8Array(32).fill(1)));
  assert.equal(w.binding()!.state, 'pending', 'another secret does not complete it');
  await backedUpElsewhere(next);
  assert.equal(w.binding()!.state, 'active');
  assert.equal(pqState().outcome, 'ready');
});

test('a version 1 copy is stale once the account\'s binding is active', async () => {
  forgetPq();
  const w = world();
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  assert.equal(await staleHere(w.ctx), false);
  const elsewhere = { ...w.ctx, store: memory() };
  await adoptKey(key(), 'a@b.c', PASSWORD, elsewhere.store);
  await startFirstOpen(key(), PASSWORD, elsewhere);
  assert.equal(await staleHere(w.ctx), true);
  assert.equal(await staleHere(elsewhere), false);
});

test('a back-up whose activation is refused with 409 drops the seed and seals the copy as version 1', async () => {
  forgetPq();
  const w = world({ activateConflict: true });
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  await startFirstOpen(key(), PASSWORD, w.ctx);
  assert.equal(sealedVersion(readAccount(w.ctx.store)!), 2);
  assert.ok((await requestBackupCode()).ok);
  const outcome = await finishBackup({ factor: 'totp', answer: '123456' });
  assert.notEqual(outcome, 'ready');
  assert.equal(sealedVersion(readAccount(w.ctx.store)!), 1, 'sealed again as version 1');
  assert.deepEqual(await unlockAccount(readAccount(w.ctx.store)!, PASSWORD), key());
  assert.equal(pqState().outcome, outcome);
});

test('a password change whose activation is refused with 409 reseals nothing: the new password still opens this device', async () => {
  forgetPq();
  const w = world({ activateConflict: true });
  const NEW_PASSWORD = 'the new long password';
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  const next = await startFirstOpen(key(), PASSWORD, w.ctx); // p.password is the old one
  assert.equal(pqState().outcome, 'backup');
  // The password screen reseals under the new password, then reports the deposit.
  await resealAccount(next, NEW_PASSWORD, w.ctx.store);
  await backedUpElsewhere(next);
  assert.equal(pqState().outcome, 'elsewhere');
  assert.deepEqual(await unlockAccount(readAccount(w.ctx.store)!, NEW_PASSWORD), next, 'still sealed under the new password');
  await assert.rejects(unlockAccount(readAccount(w.ctx.store)!, PASSWORD));
});

test('a held version 2 secret becomes its version 1 key once the outcome says its seed lost, and not before', async () => {
  forgetPq();
  const w = world({ activateConflict: true });
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  const held = await startFirstOpen(key(), PASSWORD, w.ctx);
  assert.equal(held.length, 65);
  assert.equal(heldSecret(held), held, 'the backup is still to come: the seed is still good');
  assert.ok((await requestBackupCode()).ok);
  await finishBackup({ factor: 'totp', answer: '123456' });
  // This stand-in server keeps showing this copy's own pending claim, so the second look says 'waiting'; the real one shows the winner's.
  assert.ok(['elsewhere', 'waiting'].includes(pqState().outcome!), String(pqState().outcome));
  const demoted = heldSecret(held);
  assert.notEqual(demoted, held);
  assert.deepEqual(demoted, key(), 'the 32-byte version 1 key');
  assert.ok(held.every((b) => b === 0), 'the old one is zeroed');
  assert.equal(heldSecret(demoted), demoted, 'a version 1 secret is left alone');
});

test('a look-only open never shows the back-up step: an enrolled account whose own claim is pending gives no backup outcome', async () => {
  forgetPq();
  const w = world();
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  const held = await startFirstOpen(key(), PASSWORD, w.ctx); // claims, keeps, waits for the second step
  assert.equal(pqState().outcome, 'backup');
  assert.ok(backupPending());
  forgetPq(); // the app locks; a biometric open follows with the stored version 2 copy
  assert.equal(backupPending(), false);
  await lookOnly(held, w.ctx);
  assert.notEqual(pqState().outcome, 'backup');
  assert.equal(backupPending(), false, 'nothing for requestBackupCode to continue');
  const asked = await requestBackupCode();
  assert.ok(!asked.ok);
});

test('a first open that finishes after forgetPq keeps no password, no secret and publishes nothing', async () => {
  forgetPq();
  const w = world();
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  const running = startFirstOpen(key(), PASSWORD, w.ctx);
  forgetPq(); // locked while it runs
  const out = await running;
  assert.equal(backupPending(), false, 'no pending back-up holds the password');
  assert.equal(pqState().outcome, null, 'no banner after the lock');
  assert.equal(out.length, 32, 'the caller gets back what it passed');
  const looking = lookOnly(key(), w.ctx);
  forgetPq();
  await looking;
  assert.equal(pqState().outcome, null);
});
