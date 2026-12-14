import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
import { bindingDigest, bindingMatchesSeed, signBinding, type Binding } from '../../sdk/src/pqbinding.ts';
import { activate, firstOpen, type FirstOpenDeps, type FirstOpenInput } from './pqfirstopen.ts';
import type { BindingRead } from './pqclient.ts';

const DAY = 24 * 3600;
const key = new Uint8Array(32).fill(7);
const address = addressOfPublicKey(compressedPublicKey(key));

/** The traceability API's rules table (spec section 3), in memory, on a clock the test moves. */
function fakeApi() {
  let now = 1_800_000_000;
  let up = true;
  // onChain: activated by MsgBindPQKeys; an active record without it is one the API activated before part 4.
  const rec = new Map<string, { binding: Binding; state: 'pending' | 'active'; expiresAt: number; onChain?: boolean }>();
  const live = (r?: { state: string; expiresAt: number }) => !!r && (r.state === 'active' || r.expiresAt > now);
  const same = (a: Binding, b: Binding) => a.xwing_public_key === b.xwing_public_key && a.mldsa65_public_key === b.mldsa65_public_key;
  return {
    rec,
    advance(days: number) { now += days * DAY; },
    down() { up = false; },
    async read(a: string): Promise<BindingRead> {
      if (!up) return { state: 'unreachable', detail: 'down' };
      const r = rec.get(a);
      return live(r) ? { state: r!.state, binding: r!.binding, expiresAt: r!.expiresAt, onChain: r!.onChain === true } : { state: 'none' };
    },
    async claim(_secret: Uint8Array, b: Binding) {
      if (!up) return 'unreachable' as const;
      const r = rec.get(b.address);
      if (!live(r)) { rec.set(b.address, { binding: b, state: 'pending', expiresAt: now + 7 * DAY }); return 'ok' as const; }
      if (!same(r!.binding, b)) return 'conflict' as const;
      if (r!.state === 'pending') r!.expiresAt = now + 7 * DAY;
      return 'ok' as const;
    },
    async activate(_secret: Uint8Array, b: Binding) {
      if (!up) return 'unreachable' as const;
      const r = rec.get(b.address);
      if (!live(r)) return 'gone' as const;
      if (bindingDigest(r!.binding) !== bindingDigest(b)) return 'conflict' as const;
      r!.state = 'active';
      r!.onChain = true;
      return 'ok' as const;
    },
  };
}

/** One app's copy: what it keeps, and the deps its first open runs with. */
function copy(api: ReturnType<typeof fakeApi>, seedByte: number, opts: { password?: boolean; servicesUp?: boolean } = {}) {
  const kept: Uint8Array[] = [];
  const bound: Binding[] = [];
  let seeds = 0;
  const deps: FirstOpenDeps = {
    read: (a) => api.read(a),
    claim: (s, b) => api.claim(s, b),
    activate: (s, b) => api.activate(s, b),
    bindOnChain: (_s, b) => { bound.push(b); },
    ...(opts.password === false ? {} : { keep: async (s: Uint8Array) => { kept.push(s.slice()); } }),
    servicesUp: async () => opts.servicesUp ?? true,
    newSeed: () => { seeds++; return new Uint8Array(32).fill(seedByte); },
  };
  return { deps, kept, bound, seeds: () => seeds };
}

const input = (secret: Uint8Array, more: Partial<FirstOpenInput> = {}): FirstOpenInput =>
  ({ address, secret, sealed: secret.length === 65 ? 2 : 1, enrolled: false, ...more });
const v2 = (seedByte: number) => secretV2(key, new Uint8Array(32).fill(seedByte));

test('a version 1 copy that is not enrolled claims, keeps, and activates', async () => {
  const api = fakeApi();
  const a = copy(api, 1);
  const out = await firstOpen(input(key), a.deps);
  assert.equal(out.outcome, 'ready');
  assert.deepEqual(out.secret, v2(1));
  assert.deepEqual(a.kept, [v2(1)], 'sealed again as version 2');
  assert.equal(api.rec.get(address)!.state, 'active');
});

test('an active binding this copy holds the seed of needs nothing', async () => {
  const api = fakeApi();
  await firstOpen(input(key), copy(api, 1).deps);
  const again = copy(api, 2);
  const out = await firstOpen(input(v2(1)), again.deps);
  assert.equal(out.outcome, 'ready');
  assert.equal(again.seeds(), 0);
  assert.deepEqual(again.kept, []);
});

test('a copy that never saw the seed is told the account was set up elsewhere, and still holds its key', async () => {
  const api = fakeApi();
  await firstOpen(input(key), copy(api, 1).deps);
  for (const password of [true, false]) {
    const other = copy(api, 2, { password });
    const out = await firstOpen(input(key), other.deps);
    assert.equal(out.outcome, 'elsewhere');
    assert.deepEqual(out.secret, key);
    assert.equal(other.seeds(), 0);
    assert.deepEqual(other.kept, []);
  }
});

test('two copies racing: one claim wins, the other discards its seed and keeps nothing', async () => {
  const api = fakeApi();
  const a = copy(api, 1);
  const b = copy(api, 2);
  // Both looked before either claimed.
  const stale: FirstOpenDeps = { ...b.deps, read: async () => ({ state: 'none' }) };
  assert.equal((await firstOpen(input(key), a.deps)).outcome, 'ready');
  const out = await firstOpen(input(key), stale);
  assert.equal(out.outcome, 'elsewhere');
  assert.deepEqual(out.secret, key, 'the losing copy stays version 1');
  assert.deepEqual(b.kept, []);
  assert.ok(bindingMatchesSeed(api.rec.get(address)!.binding, new Uint8Array(32).fill(1)));
});

test('another copy\'s live pending claim: wait, make no seed', async () => {
  const api = fakeApi();
  await firstOpen(input(key, { enrolled: true }), copy(api, 1, { servicesUp: false }).deps);
  const other = copy(api, 2);
  const out = await firstOpen(input(key), other.deps);
  assert.equal(out.outcome, 'waiting');
  assert.equal(other.seeds(), 0);
});

test('an enrolled copy stops at the back-up, and its own pending claim is renewed on the next open', async () => {
  const api = fakeApi();
  const a = copy(api, 1, { servicesUp: false });
  const first = await firstOpen(input(key, { enrolled: true }), a.deps);
  assert.equal(first.outcome, 'backup-waiting');
  assert.deepEqual(a.kept, [v2(1)], 'kept before the back-up');
  const claimedUntil = api.rec.get(address)!.expiresAt;
  api.advance(3);
  const up = copy(api, 9, { servicesUp: true });
  const second = await firstOpen(input(v2(1), { enrolled: true }), up.deps);
  assert.equal(second.outcome, 'backup');
  assert.equal(up.seeds(), 0, 'the same seed, not a second one');
  assert.ok(api.rec.get(address)!.expiresAt > claimedUntil, 'renewed');
  // The app backs it up, then activates.
  assert.equal((await activate(up.deps, second.secret, second.binding!)).outcome, 'ready');
});

test('a back-up already made, or an account created with its seed, goes straight to activation', async () => {
  const api = fakeApi();
  const a = copy(api, 1, { servicesUp: false });
  const first = await firstOpen(input(key, { enrolled: true }), a.deps);
  const done = await firstOpen(input(v2(1), { enrolled: true, backedUp: bindingDigest(first.binding!)! }), copy(api, 9).deps);
  assert.equal(done.outcome, 'ready');

  const fresh = fakeApi();
  const created = await firstOpen(input(v2(5), { enrolled: true, fresh: true }), copy(fresh, 9).deps);
  assert.equal(created.outcome, 'ready');
});

test('a pending claim that expires is free again, and its copy then learns it lost', async () => {
  const api = fakeApi();
  const a = copy(api, 1, { servicesUp: false });
  assert.equal((await firstOpen(input(key, { enrolled: true }), a.deps)).outcome, 'backup-waiting');
  api.advance(8);
  const b = copy(api, 2);
  assert.equal((await firstOpen(input(key), b.deps)).outcome, 'ready');
  const loser = copy(api, 9);
  const again = await firstOpen(input(v2(1), { enrolled: true }), loser.deps);
  assert.equal(again.outcome, 'elsewhere');
  assert.deepEqual(again.secret, key, 'the lost seed is dropped');
  assert.deepEqual(loser.kept.at(-1), key, 'sealed again as version 1');
});

test('a version 2 copy meeting an active binding that is not its own goes back to version 1', async () => {
  const api = fakeApi();
  await firstOpen(input(key), copy(api, 1).deps);
  const loser = copy(api, 9);
  const out = await firstOpen(input(v2(2)), loser.deps);
  assert.equal(out.outcome, 'elsewhere');
  assert.deepEqual(out.secret, key);
  assert.deepEqual(loser.kept, [key]);
  assert.equal(loser.seeds(), 0);
});

test('a version 2 copy meeting a pending binding that is not its own goes back to version 1', async () => {
  const api = fakeApi();
  await firstOpen(input(key, { enrolled: true }), copy(api, 1, { servicesUp: false }).deps);
  const loser = copy(api, 9);
  const out = await firstOpen(input(v2(2)), loser.deps);
  assert.equal(out.outcome, 'waiting');
  assert.deepEqual(out.secret, key);
  assert.deepEqual(loser.kept, [key]);
});

test('activation answering 409 sends the copy back to version 1', async () => {
  const api = fakeApi();
  const other = fakeApi();
  await firstOpen(input(key), copy(other, 5).deps);
  const a = copy(api, 1);
  const deps: FirstOpenDeps = { ...a.deps, activate: async () => {
    api.rec.set(address, other.rec.get(address)!); // another copy's binding became the live one
    return 'conflict';
  } };
  const out = await firstOpen(input(key), deps);
  assert.equal(out.outcome, 'elsewhere');
  assert.deepEqual(out.secret, key);
  assert.deepEqual(a.kept, [v2(1), key], 'kept as version 2, then sealed again as version 1');
});

test('a seed made while storage is already version 2 is still kept', async () => {
  const api = fakeApi();
  const a = copy(api, 1);
  const out = await firstOpen(input(key, { sealed: 2 }), a.deps);
  assert.equal(out.outcome, 'ready');
  assert.deepEqual(a.kept, [v2(1)]);
});

test('a seed that cannot be kept is zeroed', async () => {
  const api = fakeApi();
  const a = copy(api, 1);
  let made: Uint8Array | null = null;
  const deps: FirstOpenDeps = { ...a.deps, keep: async (s) => { made = s; throw new Error('storage full'); } };
  await assert.rejects(firstOpen(input(key), deps), /storage full/);
  assert.ok(made && (made as Uint8Array).every((b) => b === 0));
});

test('a version 2 copy whose own pending claim lost goes back to version 1', async () => {
  const api = fakeApi();
  const a = copy(api, 1, { servicesUp: false });
  const first = await firstOpen(input(key, { enrolled: true }), a.deps);
  api.advance(8);
  await firstOpen(input(key, { enrolled: true }), copy(api, 2, { servicesUp: false }).deps);
  // A looked while its own claim still stood, then renewed after it had lapsed and another won.
  const reopened = copy(api, 9);
  const stale: FirstOpenDeps = { ...reopened.deps, read: (() => {
    let once = true;
    return async (x: string) => (once ? (once = false, { state: 'pending' as const, binding: first.binding!, expiresAt: 0, onChain: false }) : api.read(x));
  })() };
  const out = await firstOpen(input(v2(1), { enrolled: true }), stale);
  assert.equal(out.outcome, 'waiting');
  assert.deepEqual(out.secret, key, 'the seed is discarded');
  assert.deepEqual(reopened.kept, [key], 'sealed again as version 1');
  assert.equal(reopened.seeds(), 0);
});

test('without the password, or without the API, nothing is made', async () => {
  const api = fakeApi();
  const nopw = copy(api, 1, { password: false });
  assert.equal((await firstOpen(input(key), nopw.deps)).outcome, 'later');
  assert.equal(nopw.seeds(), 0);
  api.down();
  const a = copy(api, 1);
  assert.equal((await firstOpen(input(key), a.deps)).outcome, 'later');
  assert.equal(a.seeds(), 0);
  assert.equal(api.rec.size, 0);
});

test('a binding the API activated before part 4 is sent on chain at every open, with or without the password', async () => {
  const api = fakeApi();
  const theirs = signBinding(key, new Uint8Array(32).fill(1));
  api.rec.set(address, { binding: theirs, state: 'active', expiresAt: 0 }); // activated at the API, never on chain
  for (const password of [true, false, true]) {
    const a = copy(api, 9, { password });
    const out = await firstOpen(input(v2(1)), a.deps);
    assert.equal(out.outcome, 'ready', 'live meanwhile: the app is not held up by it');
    assert.equal(a.bound.length, 1, 'one bind per open');
    assert.equal(bindingDigest(a.bound[0]!), bindingDigest(theirs), 'the same keys');
    assert.equal(a.seeds(), 0);
  }
});

test('a binding already on chain, or one this copy does not hold the seed of, sends nothing', async () => {
  const api = fakeApi();
  await firstOpen(input(key), copy(api, 1).deps); // activated by the transaction
  assert.equal(api.rec.get(address)!.onChain, true);
  const again = copy(api, 9);
  assert.equal((await firstOpen(input(v2(1)), again.deps)).outcome, 'ready');
  assert.deepEqual(again.bound, []);

  const offChain = fakeApi();
  offChain.rec.set(address, { binding: signBinding(key, new Uint8Array(32).fill(1)), state: 'active', expiresAt: 0 });
  const stranger = copy(offChain, 9);
  assert.equal((await firstOpen(input(key), stranger.deps)).outcome, 'elsewhere');
  assert.deepEqual(stranger.bound, [], 'only the seed\'s holder can bind it');
});
