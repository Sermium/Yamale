import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { bindingDigest, bindingMatchesSeed, type Binding } from '../../sdk/src/pqbinding.ts';
import { adoptKey, forgetAccount, readAccount, resealAccount, sealedVersion, unlockAccount, updateAccount, type KeyStore } from './device.ts';
import { backedUpElsewhere, backupPending, finishBackup, forgetPq, heldSecret, lookOnly, pqState, requestBackupCode, staleHere, startFirstOpen, type PqContext } from './pqstate.ts';
import { changePassword } from './reset.ts';

const PASSWORD = 'the long password';
const key = () => new Uint8Array(32).fill(7);

function memory(): KeyStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: (k) => { m.delete(k); } };
}

/** The traceability API's bindings and both account services, enough for these flows. */
function world(opts: { activateConflict?: boolean; on?: (call: string) => Promise<void> | void } = {}) {
  const calls: string[] = [];
  let binding: { b: Binding; state: 'pending' | 'active' } | null = null;
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url}`);
    // Something the app does while this request is in flight (a lock, another open).
    await opts.on?.(`${method} ${url}`);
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

/** An enrolled account opened with its password: its claim is pending and a back-up waits for the second step. */
async function waitingForBackup(w: ReturnType<typeof world>) {
  await adoptKey(key(), 'a@b.c', PASSWORD, w.ctx.store);
  updateAccount({ protection: 'enrolled' }, w.ctx.store);
  const held = await startFirstOpen(key(), PASSWORD, w.ctx);
  assert.equal(pqState().outcome, 'backup');
  return held;
}

test('a back-up that finishes after a lock publishes nothing, activates nothing, and leaves a newer open\'s back-up alone', async () => {
  forgetPq();
  let lockAt: string | null = null;
  let held: Uint8Array | null = null;
  const w = world({ on: async (call) => {
    if (call !== lockAt) return;
    lockAt = null;
    forgetPq(); // the app locks while the services take the new holdings
    held = await startFirstOpen(await unlockAccount(readAccount(w.ctx.store)!, PASSWORD), PASSWORD, w.ctx); // and is opened again
  } });
  await waitingForBackup(w);
  assert.ok((await requestBackupCode()).ok);
  lockAt = 'POST http://custodian/v1/password';
  await finishBackup({ factor: 'totp', answer: '123456' });
  assert.ok(!w.calls.some((c) => c.endsWith('/activate')), 'nothing activated after the lock');
  assert.equal(w.binding()!.state, 'pending');
  assert.equal(pqState().outcome, 'backup', 'the newer open\'s state, not the old back-up\'s');
  assert.ok(backupPending(), 'the newer open\'s back-up is still held');
  // And it is intact: its own back-up completes.
  assert.ok((await requestBackupCode()).ok);
  assert.equal(await finishBackup({ factor: 'totp', answer: '123456' }), 'ready');
  assert.equal(w.binding()!.state, 'active');
  assert.ok(held!.some((b) => b !== 0));
});

test('a lock while the activation runs: nothing published, and a refused activation drops no seed', async () => {
  for (const activateConflict of [false, true]) {
    forgetPq();
    let armed = false;
    const w = world({ activateConflict, on: (call) => { if (armed && call.endsWith('/activate')) { armed = false; forgetPq(); } } });
    await waitingForBackup(w);
    assert.ok((await requestBackupCode()).ok);
    armed = true;
    await finishBackup({ factor: 'totp', answer: '123456' });
    assert.equal(pqState().outcome, null, `no banner after the lock (conflict: ${activateConflict})`);
    assert.equal(backupPending(), false);
    assert.equal(sealedVersion(readAccount(w.ctx.store)!), 2, 'not resealed as version 1 after the lock');
  }
});

test('a back-up that throws says the back-up failed instead of leaving the banner busy', async () => {
  forgetPq();
  const w = world();
  await waitingForBackup(w);
  assert.ok((await requestBackupCode()).ok);
  forgetAccount(w.ctx.store); // recording the back-up then throws: no account on this device
  assert.equal(await finishBackup({ factor: 'totp', answer: '123456' }), 'backup-waiting');
  assert.deepEqual(pqState(), { outcome: 'backup-waiting', backup: 'failed' });
});

test('asking for the back-up code after a lock sends no code and publishes nothing', async () => {
  forgetPq();
  let armed = false;
  const w = world({ on: (call) => { if (armed && call.endsWith('/v1/health')) { armed = false; forgetPq(); } } });
  await waitingForBackup(w);
  armed = true;
  const asked = await requestBackupCode();
  assert.ok(!asked.ok);
  assert.ok(!w.calls.some((c) => c.endsWith('/v1/signin/start')), 'no sign-in started with the held password');
  assert.equal(pqState().outcome, null);
});

test('a password change reported after a lock publishes nothing and leaves a newer open\'s back-up alone', async () => {
  forgetPq();
  // The newer open is of another account (its own store and server), so its state cannot be mistaken for the old one's.
  const later = world();
  await adoptKey(key(), 'a@b.c', PASSWORD, later.ctx.store);
  updateAccount({ protection: 'enrolled' }, later.ctx.store);
  let armed = false;
  const w = world({ on: async (call) => {
    if (!armed || !call.endsWith('/activate')) return;
    armed = false;
    forgetPq(); // locked while the activation runs
    await startFirstOpen(key(), PASSWORD, later.ctx); // and opened again
  } });
  const held = await waitingForBackup(w);
  armed = true;
  await backedUpElsewhere(held);
  assert.equal(pqState().outcome, 'backup', 'the newer open\'s state, not \'ready\' from the old one');
  assert.ok(backupPending(), 'the newer open\'s back-up is not dropped');
  assert.ok((await requestBackupCode()).ok);
  assert.equal(await finishBackup({ factor: 'totp', answer: '123456' }), 'ready', 'and it is intact');
  assert.equal(later.binding()!.state, 'active');
});

test('a password change whose reset copy a service refused leaves the binding pending, and the next password open asks again', async () => {
  forgetPq();
  const w = world();
  const NEW_PASSWORD = 'the new long password';
  const held = await waitingForBackup(w);
  const refusing = (async (url: string, init?: RequestInit) => url === 'http://recovery/v1/reset/deposit'
    ? new Response('{"error":"down"}', { status: 503 }) : w.ctx.fetchImpl!(url, init)) as unknown as typeof fetch;
  const out = await changePassword(w.ctx.services, 'a@b.c', held, PASSWORD, NEW_PASSWORD, { factor: 'totp', answer: '123456' }, '', refusing);
  assert.ok(out.ok && !out.resetCopy);
  // What the password screen does then (clients/accounts/src/Reset.tsx): reseal, and report no back-up.
  await resealAccount(held, NEW_PASSWORD, w.ctx.store);
  assert.equal(w.binding()!.state, 'pending');
  assert.equal(readAccount(w.ctx.store)!.pqBackup, undefined);
  forgetPq();
  await startFirstOpen(await unlockAccount(readAccount(w.ctx.store)!, NEW_PASSWORD), NEW_PASSWORD, w.ctx);
  assert.equal(pqState().outcome, 'backup', 'the back-up step is offered again');
});
