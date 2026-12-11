# Post-quantum step 3: hand-off version 2 and the escrow spec Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the Sign in with Yamale hand-off from a secp256k1 ECDH box to X-Wing (ML-KEM-768 + X25519), keep the version 1 hand-off working through the transition, switch the email escrow spec's sealed boxes to X-Wing on paper, and record that the card vault is deferred to step 4.

**Architecture:** The app's one-time key becomes a random X-Wing seed in session storage; its public key travels as `kem=`. The accounts page reads both `kem` (version 2) and the old `pk` (version 1) and seals the box version the request asked for. Apps still open a version 1 box for a hand-off an older bundle started. The documentation changes record the escrow's X-Wing boxes and the card vault's deferral.

**Tech Stack:** TypeScript (Node 24 test runner with `--experimental-strip-types`, Vite, React), `@noble/post-quantum` 0.7.1 via `clients/sdk/src/xwing.ts`, `@noble/curves`, `@noble/hashes`, `@noble/ciphers`.

**Design:** `docs/superpowers/specs/2026-12-03-post-quantum-design.md`, "### Step 3" and "**Step 3 in detail (approved 2026-12-11).**", as amended by the owner on 2026-12-11 (card vault deferred to step 4).

## Scope change recorded (owner, 2026-12-11)

The card vault is deferred to step 4. The approved KEM seed would be derived from the account key, whose public half is on chain. A quantum attacker who recovers that key also derives the vault key, and could sign as the shop anyway. So a vault version 2 box protects nothing until accounts have post-quantum signing keys. In step 4 the vault's KEM key will come from the new post-quantum account secret. Nothing in `tools/traceabilityapi`, `clients/traceability/src/card` or a `clients/sdk/src/accountkem.ts` is created or changed by this plan.

## Global Constraints

- Hybrid, never post-quantum alone: every key agreement is X-Wing (ML-KEM-768 + X25519).
- Every format carries a version. The version 1 hand-off stays readable during the transition.
- Hand-off v2: the app's one-time key is an X-Wing seed kept in session storage; its 1,216-byte public key travels in the query. The box is the KEM ciphertext, a nonce and ChaCha20-Poly1305 under HKDF-SHA256 of the shared secret; the info binds the returning origin, the state, the KEM ciphertext and the one-time public key.
- Decision C: the accounts page accepts both the old `pk` and the new `kem` form; apps send only `kem=`.
- The card vault does not change (deferred to step 4).
- No chain change: nothing in `x/`, `proto/` or `app/upgrades.go`. Nothing in `tools/traceabilityapi`.
- Commit messages carry no trailer of any kind.
- The repository is public: never write a host's IP address into any file.
- Working-copy files may be CRLF (`core.autocrlf=true`). Patch existing files with the Edit tool only. Never use a bash heredoc that contains backslashes. After editing a CRLF file, `file <path>` must not report "CRLF, LF line terminators" and `git diff --stat <path>` must show only the lines you meant to change.
- Line endings of the files touched: CRLF: `docs/scope/gaps.md`, `docs/superpowers/specs/2026-12-03-post-quantum-design.md`. LF: `clients/shared/account/handoff.ts`, `handoff.test.ts`, `clients/accounts/src/App.tsx`, `docs/superpowers/specs/2026-11-26-email-escrow-design.md`.
- Deployment is not part of this plan. When the owner deploys: the accounts page first, then the apps (pay, Jewels).

## Wire formats decided by this plan

| Item | Format |
| --- | --- |
| Hand-off query, new form | `kem=<base64url, no padding, 1,216 bytes = 1,622 chars>&state=<32 lower-case hex>&return=<url>` |
| Hand-off query, old form (still read) | `pk=<base64url, 33-byte compressed secp256k1>&state=…&return=…` |
| Request rules | Both `kem` and `pk`, or neither, is `invalid`. `kem` must decode to 1,216 bytes with a usable X25519 half (not low-order) and a usable ML-KEM half. `pk` must decode to 33 bytes. |
| Session storage | v2 seed (hex) under `yamale.handoff2.<state>`; v1 key stays under `yamale.handoff.<state>`, so a tab that began on an old bundle still opens its v1 box. |
| Box v2 | `0x02 || kem_ciphertext (1,120) || nonce (12) || ChaCha20-Poly1305(JSON + 16-byte tag)`. Key = HKDF-SHA256(ikm = shared secret, salt = none, info = `"yamale-accounts/handoff/v2:<origin>:<state>" || 0x00 || kem_ciphertext || one-time public key`, 32). AEAD associated data = the version byte `0x02`. |
| Fragment | Unchanged name: `yamale-handoff=<base64url box>&state=<state>`. The JSON inside keeps `"v": 1` (its content did not change; the box carries the version). |
| Email escrow box (paper) | `0x01 || kem_ciphertext (1,120) || nonce (12) || ChaCha20-Poly1305(1,024 + 16)` = 2,173 bytes; info `"yamale/emailpay/seal/v1:" || chain_id || 0x00 || commitment || kem_ciphertext || seal_pubkey`; AAD `0x01`; `seal_pubkey` is a 1,216-byte X-Wing key from a random 32-byte seed. |

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `clients/shared/account/handoff.ts` | Modify | v2 seal/open, `readHandoffRequest`, `AppKey`, `handoffUrl` sends `kem`, `receiveHandoff` opens v2 and v1 |
| `clients/shared/account/handoff.test.ts` | Modify | v2 and decision C tests; existing tests moved to `appKey` |
| `clients/accounts/src/App.tsx` | Modify | Use `readHandoffRequest`; seal with `request.appKey` |
| `docs/superpowers/specs/2026-11-26-email-escrow-design.md` | Modify | Boxes to X-Wing |
| `docs/superpowers/specs/2026-12-03-post-quantum-design.md` | Modify | Mark the vault bullets deferred, Built note, one line under Step 4 |
| `docs/scope/gaps.md` | Modify | One row |

Apps that use the hand-off (`clients/app/src/main.tsx` and `App.tsx`, `clients/traceability/src/main.tsx` and `src/account/Account.tsx`) call `receiveHandoffHere`, `handoffOutcome`, `canSignInWithYamale` and `signInWithYamale`, whose signatures do not change. They need a rebuild, not an edit. `clients/wallet` does not use the hand-off.

---

### Task 1: Sign in with Yamale, hand-off version 2

**Files:**
- Modify: `clients/shared/account/handoff.ts`
- Modify: `clients/accounts/src/App.tsx:20,32-44,119,131,193`
- Test: `clients/shared/account/handoff.test.ts`

**Interfaces:**
- Consumes (existing, `clients/sdk/src/xwing.ts`): `XWING_CIPHERTEXT_BYTES` (1120), `XWING_PUBLIC_KEY_BYTES` (1216), `XWING_SEED_BYTES` (32), `xwingEncapsulate(pk): { sharedSecret, cipherText }`, `xwingDecapsulate(ct, seed): Uint8Array`, `xwingPublicKey(seed): Uint8Array`, `xwingX25519Part(pk): Uint8Array`. From `clients/sdk/src/jewel.ts`: `fromBase64Url`, `toBase64Url`, `toHex`, `fromHex`, `addressOfPublicKey`, `compressedPublicKey`.
- Produces (`clients/shared/account/handoff.ts`):
  - `export type AppKey = { v: 1; pk: Uint8Array } | { v: 2; kem: Uint8Array }`
  - `export interface HandoffRequest { appKey: AppKey; state: string; returnUrl: string; origin: string }`
  - `export function readHandoffRequest(search: string, apps?: Record<string, string>): HandoffRequest | 'invalid' | null`
  - `export function sealForApp(account: StoredAccount, appKey: AppKey, origin: string, state: string, random?: (n: number) => Uint8Array, openKey?: Uint8Array | null): string` (the second parameter changes from `string`)
  - `handoffUrl(returnUrl, session?, random?): string`: same signature, now sends `kem`.
  - `receiveHandoff(hash, origin, session?, store?)`: same signature, now opens v2, and still v1.

- [ ] **Step 1: Install the workspace's locked dependencies**

`@noble/post-quantum` 0.7.1 is in `clients/package-lock.json` but was not installed in this checkout's `clients/node_modules` (checked 2026-12-11: only `ciphers`, `curves`, `hashes` under `node_modules/@noble`).

Run: `cd /d/Sermium/Yamale/Blockchain/clients && npm install && ls node_modules/@noble/post-quantum/package.json && git diff --stat package-lock.json`
Expected: the package.json path prints; `git diff --stat package-lock.json` prints nothing. If the lock file changed, stop and report; do not commit it.

Run: `cd /d/Sermium/Yamale/Blockchain/clients/sdk && node --experimental-strip-types --test src/xwing.test.ts`
Expected: PASS (the X-Wing building block resolves before anything is built on it).

- [ ] **Step 2: Write the failing tests**

In `clients/shared/account/handoff.test.ts`, replace:

```ts
import { accountsSettingsUrl, appOrigin, handoffUrl, receiveHandoff, returnFrom, sealForApp } from './handoff.ts';
import type { KeyStore, StoredAccount } from './device.ts';
```

with:

```ts
import { secp256k1 } from '@noble/curves/secp256k1';

import { fromBase64Url, toBase64Url, toHex } from '../../sdk/src/jewel.ts';
import { xwingPublicKey } from '../../sdk/src/xwing.ts';
import { accountsSettingsUrl, appOrigin, handoffUrl, readHandoffRequest, receiveHandoff, returnFrom, sealForApp } from './handoff.ts';
import type { KeyStore, StoredAccount } from './device.ts';
```

Replace:

```ts
/** The app's side up to the redirect: the one-time key, and the query the accounts page reads. */
function start(session: KeyStore) {
  const url = new URL(handoffUrl(`${PAY}/app/`, session));
  return { pk: url.searchParams.get('pk')!, state: url.searchParams.get('state')!, ret: url.searchParams.get('return')! };
}
```

with:

```ts
/** The app's side up to the redirect, and what the accounts page reads from it. */
function start(session: KeyStore) {
  const url = new URL(handoffUrl(`${PAY}/app/`, session));
  const req = readHandoffRequest(url.search);
  if (!req || req === 'invalid') throw new Error('the accounts page refused the request the app built');
  return { appKey: req.appKey, state: req.state, ret: req.returnUrl };
}
```

Then, each with the Edit tool:
- `const { pk, state, ret } = start(session);` → `const { appKey, state, ret } = start(session);`
- `const { pk, state } = start(session);` → `const { appKey, state } = start(session);` (`replace_all`, 4 occurrences)
- `sealForApp(account, pk, ` → `sealForApp(account, appKey, ` (`replace_all`, 4 occurrences)
- `sealForApp(account, s2.pk, ` → `sealForApp(account, s2.appKey, `
- `sealForApp(mine, pk, ` → `sealForApp(mine, appKey, `
- `sealForApp(mine, r2.pk, ` → `sealForApp(mine, r2.appKey, `

Append at the end of the file:

```ts

test('an app asks with a one-time X-Wing key, and gets a version 2 box', () => {
  const session = memory();
  const url = new URL(handoffUrl(`${PAY}/app/`, session));
  assert.equal(url.searchParams.get('pk'), null, 'apps send only the new form');
  const kem = url.searchParams.get('kem')!;
  assert.equal(kem.length, 1622);
  assert.equal(fromBase64Url(kem).length, 1216);
  const state = url.searchParams.get('state')!;
  const seed = Uint8Array.from(Buffer.from(session.map.get('yamale.handoff2.' + state)!, 'hex'));
  assert.deepEqual(xwingPublicKey(seed), fromBase64Url(kem));
  const req = readHandoffRequest(url.search);
  assert.ok(req && req !== 'invalid' && req.appKey.v === 2);
  const box = fromBase64Url(new URLSearchParams(sealForApp(account, req.appKey, PAY, state)).get('yamale-handoff')!);
  assert.equal(box[0], 2);
  assert.equal(box.length, 1 + 1120 + 12 + JSON.stringify({ v: 1, account }).length + 16);
});

test('a version 2 box opens only with the seed of the tab that asked', () => {
  const session = memory();
  const { appKey, state } = start(session);
  const fragment = sealForApp(account, appKey, PAY, state);
  const other = memory();
  other.setItem('yamale.handoff2.' + state, toHex(new Uint8Array(32).fill(4)));
  assert.equal(receiveHandoff('#' + fragment, PAY, other, memory()).outcome, 'failed');
  assert.equal(receiveHandoff('#' + fragment, PAY, session, memory()).outcome, 'imported');
});

test('the accounts page still answers a tab that sent the old pk form (decision C)', () => {
  const session = memory();
  const priv = new Uint8Array(32).fill(5);
  const state = 'ab'.repeat(16);
  session.setItem('yamale.handoff.' + state, toHex(priv));
  const q = new URLSearchParams({ pk: toBase64Url(secp256k1.getPublicKey(priv, true)), state, return: `${PAY}/app/` });
  const req = readHandoffRequest('?' + q);
  assert.ok(req && req !== 'invalid' && req.appKey.v === 1);
  const out = receiveHandoff('#' + sealForApp(account, req.appKey, req.origin, req.state), PAY, session, memory());
  assert.equal(out.outcome, 'imported');
  assert.equal(session.map.size, 0, 'the one-time key is gone');
});

test('a request with both forms, neither, or an unusable key is refused', () => {
  const url = new URL(handoffUrl(`${PAY}/app/`, memory()));
  const kem = url.searchParams.get('kem')!;
  const state = url.searchParams.get('state')!;
  const ret = url.searchParams.get('return')!;
  const ask = (p: Record<string, string>) => readHandoffRequest('?' + new URLSearchParams(p));
  assert.equal(ask({ kem, pk: toBase64Url(secp256k1.getPublicKey(new Uint8Array(32).fill(5), true)), state, return: ret }), 'invalid');
  assert.equal(ask({ state, return: ret }), 'invalid');
  assert.equal(ask({ kem: kem.slice(0, -8), state, return: ret }), 'invalid');
  assert.equal(ask({ pk: 'AAAA', state, return: ret }), 'invalid');
  // The X25519 half replaced by the low-order point u = 1.
  const lowOrder = fromBase64Url(kem);
  const u1 = new Uint8Array(32);
  u1[0] = 1;
  lowOrder.set(u1, 1184);
  assert.equal(ask({ kem: toBase64Url(lowOrder), state, return: ret }), 'invalid');
  assert.equal(ask({ kem, state, return: 'https://evil.example/app/' }), 'invalid');
  assert.equal(ask({ kem, state: 'not-hex', return: ret }), 'invalid');
  assert.equal(readHandoffRequest(''), null);
});
```

- [ ] **Step 3: Run them to see them fail**

Run: `cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm test`
Expected: FAIL with `SyntaxError: The requested module './handoff.ts' does not provide an export named 'readHandoffRequest'`.

- [ ] **Step 4: Implement handoff.ts**

Edit 1 (header box description). Replace:

```ts
 * Box: ephemeral secp256k1 key (33 bytes), nonce (12), ChaCha20-Poly1305 of
 * the JSON account, keyed by HKDF-SHA256 over the ECDH secret and bound to the
 * returning origin and the state.
 */
```

with:

```ts
 * Box, version 2 (what every app now asks for): the app's one-time key is an
 * X-Wing seed (ML-KEM-768 + X25519) and its 1,216-byte public key travels in
 * the query as `kem`. The box is 0x02, the KEM ciphertext (1,120), a nonce (12)
 * and ChaCha20-Poly1305 of the JSON account with the version byte as
 * associated data, keyed by HKDF-SHA256 over the shared secret with info
 * "yamale-accounts/handoff/v2:<origin>:<state>" || 0x00 || kem_ciphertext ||
 * the one-time public key.
 *
 * Box, version 1 (still sealed and opened, for tabs running an older bundle,
 * decision C): an ephemeral secp256k1 key (33 bytes), nonce (12),
 * ChaCha20-Poly1305 of the JSON account, keyed by HKDF-SHA256 over the ECDH
 * secret and bound to the returning origin and the state; the app's key
 * travels as `pk`.
 */
```

Edit 2 (imports). Replace:

```ts
import { secp256k1 } from '@noble/curves/secp256k1';
```

with:

```ts
import { x25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1';
```

Edit 3 (imports). Replace:

```ts
import { addressOfPublicKey, compressedPublicKey, fromBase64Url, toBase64Url, toHex, fromHex } from '../../sdk/src/jewel.ts';
```

with:

```ts
import { addressOfPublicKey, compressedPublicKey, fromBase64Url, toBase64Url, toHex, fromHex } from '../../sdk/src/jewel.ts';
import {
  XWING_CIPHERTEXT_BYTES, XWING_PUBLIC_KEY_BYTES, XWING_SEED_BYTES,
  xwingDecapsulate, xwingEncapsulate, xwingPublicKey, xwingX25519Part,
} from '../../sdk/src/xwing.ts';
```

Edit 4 (constants and types). Replace:

```ts
const SESSION_PREFIX = 'yamale.handoff.';
const utf8 = new TextEncoder();
const info = (origin: string, state: string) => utf8.encode(`yamale-accounts/handoff/v1:${origin}:${state}`);
```

with:

```ts
const SESSION_PREFIX = 'yamale.handoff.';
/** Version 2's one-time seed has its own prefix, so a tab that began on an older bundle still opens its version 1 box. */
const SESSION_PREFIX_V2 = 'yamale.handoff2.';
const utf8 = new TextEncoder();
const info = (origin: string, state: string) => utf8.encode(`yamale-accounts/handoff/v1:${origin}:${state}`);

const BOX_V2 = 0x02;
const NONCE = 12;
const TAG = 16;
const infoV2 = (origin: string, state: string, kemCiphertext: Uint8Array, appKey: Uint8Array) =>
  concat(utf8.encode(`yamale-accounts/handoff/v2:${origin}:${state}`), new Uint8Array([0]), kemCiphertext, appKey);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The app's one-time public key, in the form its request carried. */
export type AppKey = { v: 1; pk: Uint8Array } | { v: 2; kem: Uint8Array };

export interface HandoffRequest { appKey: AppKey; state: string; returnUrl: string; origin: string }
```

Edit 5 (before the v1 `seal`). Replace:

```ts
function seal(plain: Uint8Array, recipient: Uint8Array, origin: string, state: string,
```

with:

```ts
function decoded(s: string): Uint8Array | null {
  try {
    return fromBase64Url(s);
  } catch {
    return null;
  }
}

/**
 * Whether anything can be sealed to this X-Wing key. Go's
 * xwing.ValidatePublicKey refuses a low-order X25519 half by a trial agreement;
 * noble's x25519 throws on a low-order point, so the same trial refuses the same
 * keys here. The trial encapsulation refuses an ML-KEM half that cannot be used.
 */
function usableXWingKey(key: Uint8Array): boolean {
  if (key.length !== XWING_PUBLIC_KEY_BYTES) return false;
  try {
    x25519.getSharedSecret(x25519.utils.randomSecretKey(), xwingX25519Part(key));
    xwingEncapsulate(key);
    return true;
  } catch {
    return false;
  }
}

/**
 * On the accounts page: what the asking app sent, if it is a Yamale app and its
 * key is usable; 'invalid' otherwise; null when nothing was asked. Both forms
 * are read (decision C): `kem`, the X-Wing key every current app sends, and
 * `pk`, the secp256k1 key of a tab still running an older bundle. A request
 * carrying both is refused, so no one can choose the weaker form for an app.
 */
export function readHandoffRequest(search: string, apps: Record<string, string> = APPS): HandoffRequest | 'invalid' | null {
  const q = new URLSearchParams(search);
  const kem = q.get('kem');
  const pk = q.get('pk');
  const state = q.get('state');
  const returnUrl = q.get('return');
  if (kem === null && pk === null && state === null && returnUrl === null) return null;
  const origin = returnUrl ? appOrigin(returnUrl, apps) : null;
  if (!state || !returnUrl || !origin || !/^[0-9a-f]{32}$/.test(state)) return 'invalid';
  if ((kem === null) === (pk === null)) return 'invalid';
  let appKey: AppKey | null = null;
  if (kem !== null) {
    const k = decoded(kem);
    if (k && usableXWingKey(k)) appKey = { v: 2, kem: k };
  } else {
    const k = decoded(pk!);
    if (k && k.length === 33) appKey = { v: 1, pk: k };
  }
  return appKey ? { appKey, state, returnUrl, origin } : 'invalid';
}

function sealV2(plain: Uint8Array, appKey: Uint8Array, origin: string, state: string,
  random: (n: number) => Uint8Array): Uint8Array {
  const { sharedSecret, cipherText } = xwingEncapsulate(appKey);
  const key = hkdf(sha256, sharedSecret, undefined, infoV2(origin, state, cipherText, appKey), 32);
  const header = new Uint8Array([BOX_V2]);
  const nonce = random(NONCE);
  return concat(header, cipherText, nonce, chacha20poly1305(key, nonce, header).encrypt(plain));
}

function openV2(box: Uint8Array, seed: Uint8Array, origin: string, state: string): Uint8Array | null {
  const at = 1 + XWING_CIPHERTEXT_BYTES;
  if (box.length < at + NONCE + TAG || box[0] !== BOX_V2 || seed.length !== XWING_SEED_BYTES) return null;
  try {
    const kemCiphertext = box.slice(1, at);
    const shared = xwingDecapsulate(kemCiphertext, seed);
    const key = hkdf(sha256, shared, undefined, infoV2(origin, state, kemCiphertext, xwingPublicKey(seed)), 32);
    return chacha20poly1305(key, box.slice(at, at + NONCE), box.slice(0, 1)).decrypt(box.slice(at + NONCE));
  } catch {
    return null;
  }
}

function seal(plain: Uint8Array, recipient: Uint8Array, origin: string, state: string,
```

Edit 6 (`sealForApp`). Replace:

```ts
/** On the accounts page: the account sealed for the app that asked, as a fragment. */
export function sealForApp(account: StoredAccount, appPublicKey: string, origin: string, state: string,
  random: (n: number) => Uint8Array = defaultRandom, openKey: Uint8Array | null = null): string {
  const payload = { v: 1, account, ...(openKey ? { key: toHex(openKey) } : {}) };
  const box = seal(utf8.encode(JSON.stringify(payload)), fromBase64Url(appPublicKey), origin, state, random);
  return `yamale-handoff=${toBase64Url(box)}&state=${encodeURIComponent(state)}`;
}
```

with:

```ts
/**
 * On the accounts page: the account sealed for the app that asked, as a
 * fragment, in the box version the app's request asked for. The payload's own
 * `v` stays 1: what it holds did not change, the box around it did.
 */
export function sealForApp(account: StoredAccount, appKey: AppKey, origin: string, state: string,
  random: (n: number) => Uint8Array = defaultRandom, openKey: Uint8Array | null = null): string {
  const payload = { v: 1, account, ...(openKey ? { key: toHex(openKey) } : {}) };
  const plain = utf8.encode(JSON.stringify(payload));
  const box = appKey.v === 2 ? sealV2(plain, appKey.kem, origin, state, random) : seal(plain, appKey.pk, origin, state, random);
  return `yamale-handoff=${toBase64Url(box)}&state=${encodeURIComponent(state)}`;
}
```

Edit 7 (`handoffUrl`). Replace:

```ts
  const priv = random(32);
  const state = toHex(random(16));
  session.setItem(SESSION_PREFIX + state, toHex(priv));
  const q = new URLSearchParams({
    pk: toBase64Url(secp256k1.getPublicKey(priv, true)),
    state,
    return: returnUrl,
  });
  return `${ACCOUNTS_ORIGIN}${ACCOUNTS_PATH}?${q}`;
```

with:

```ts
  const seed = random(XWING_SEED_BYTES);
  const state = toHex(random(16));
  session.setItem(SESSION_PREFIX_V2 + state, toHex(seed));
  const q = new URLSearchParams({
    kem: toBase64Url(xwingPublicKey(seed)),
    state,
    return: returnUrl,
  });
  seed.fill(0);
  return `${ACCOUNTS_ORIGIN}${ACCOUNTS_PATH}?${q}`;
```

Edit 8 (`receiveHandoff`). Replace:

```ts
  const privHex = session.getItem(SESSION_PREFIX + state);
  session.removeItem(SESSION_PREFIX + state);
  if (!privHex) return { outcome: 'failed' };
  const plain = open(fromBase64Url(boxed), fromHex(privHex), origin, state);
  if (!plain) return { outcome: 'failed' };
```

with:

```ts
  // A seed under the version 2 prefix opens a version 2 box; a key under the
  // old prefix is a hand-off an older bundle of this app started, and its
  // version 1 box still opens.
  const seedHex = session.getItem(SESSION_PREFIX_V2 + state);
  const privHex = session.getItem(SESSION_PREFIX + state);
  session.removeItem(SESSION_PREFIX_V2 + state);
  session.removeItem(SESSION_PREFIX + state);
  if (!seedHex && !privHex) return { outcome: 'failed' };
  const box = fromBase64Url(boxed);
  const plain = seedHex ? openV2(box, fromHex(seedHex), origin, state) : open(box, fromHex(privHex!), origin, state);
  if (!plain) return { outcome: 'failed' };
```

- [ ] **Step 5: Point the accounts page at it**

`clients/accounts/src/App.tsx`. Replace:

```ts
import { APPS, appOrigin, returnFrom, sealForApp } from '../../shared/account/handoff.ts';
```

with:

```ts
import { APPS, readHandoffRequest, returnFrom, sealForApp, type HandoffRequest } from '../../shared/account/handoff.ts';
```

Replace the following block with an empty string (`readHandoffRequest` replaces it and accepts both forms):

```ts
interface Request { pk: string; state: string; returnUrl: string; origin: string }

/** What the asking app sent, if it is a Yamale app; 'invalid' when it is not. */
function readRequest(): Request | 'invalid' | null {
  const q = new URLSearchParams(location.search);
  const pk = q.get('pk');
  const state = q.get('state');
  const returnUrl = q.get('return');
  if (!pk && !state && !returnUrl) return null;
  const origin = returnUrl ? appOrigin(returnUrl) : null;
  if (!pk || !state || !returnUrl || !origin || !/^[0-9a-f]{32}$/.test(state)) return 'invalid';
  return { pk, state, returnUrl, origin };
}

```

Replace:

```ts
  account: StoredAccount; request: Request; openKey: Uint8Array | null; onNotMe: () => void;
```

with:

```ts
  account: StoredAccount; request: HandoffRequest; openKey: Uint8Array | null; onNotMe: () => void;
```

Replace:

```ts
    const fragment = sealForApp(account, request.pk, request.origin, request.state, undefined, key);
```

with:

```ts
    const fragment = sealForApp(account, request.appKey, request.origin, request.state, undefined, key);
```

Replace:

```ts
  const [request] = useState(readRequest);
```

with:

```ts
  // Both the new (kem) and the old (pk) request are answered: decision C.
  const [request] = useState(() => readHandoffRequest(location.search));
```

- [ ] **Step 6: Run the tests and the typechecks**

Run: `cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm test && npm run typecheck`
Expected: every hand-off test PASS (the eight original, rewritten to `appKey`, and the four new ones); typecheck clean.

Run: `cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm test && npm run typecheck && cd ../app && npm run typecheck`
Expected: PASS and clean. Traceability's suite also runs `../shared/account/*.test.ts`. `app` imports the hand-off functions whose signatures did not change.

- [ ] **Step 7: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add clients/shared/account/handoff.ts clients/shared/account/handoff.test.ts clients/accounts/src/App.tsx
git commit -m "accounts: Sign in with Yamale hand-off version 2 - the app's one-time key is an X-Wing seed whose public key travels as kem, the box is 0x02, the KEM ciphertext, a nonce and ChaCha20-Poly1305 bound to origin, state, ciphertext and key; the accounts page still answers the old pk form, apps send only the new one, and an app still opens a version 1 box its older bundle asked for"
```

---

### Task 2: Docs - the escrow spec on X-Wing, the vault deferred, the Built note, the backlog row

**Files:**
- Modify: `docs/superpowers/specs/2026-11-26-email-escrow-design.md:3,101,115-117,130-131,166-167,203-206,305`
- Modify: `docs/superpowers/specs/2026-12-03-post-quantum-design.md:152,154,157,168,189-191,193`
- Modify: `docs/scope/gaps.md:375` (one row inserted after)

**Interfaces:**
- Consumes: the wire formats in the table at the top of this plan; the hand-off as built in Task 1.
- Produces: documentation only.

- [ ] **Step 1: Switch the email escrow spec to X-Wing**

In `docs/superpowers/specs/2026-11-26-email-escrow-design.md` (LF), with the Edit tool:

Replace:

```
Status: decisions taken 2026-11-26 (see the end); nothing built yet.
```

with:

```
Status: decisions taken 2026-11-26 (see the end); nothing built yet. The sealed
boxes were switched to X-Wing on 2026-12-11, before any code (post-quantum
step 3).
```

Replace:

```
  bytes seal_pubkey = 3;     // secp256k1, compressed, 33 bytes, a different key
```

with:

```
  bytes seal_pubkey = 3;     // X-Wing (ML-KEM-768 + X25519), 1,216 bytes
```

Replace:

```
`sealed` box is an ECIES box (secp256k1 ECDH + HKDF-SHA256 + ChaCha20-Poly1305,
the construction already used in clients/shared/account/handoff.ts), sealed to
one attestor's `seal_pubkey`. It holds `{email, salt, note}`, padded to 1,024
```

with:

```
`sealed` box is sealed to one attestor's `seal_pubkey` with X-Wing, the hybrid
of ML-KEM-768 and X25519, so a copy of the chain kept today cannot be opened
later by a quantum computer alone: ML-KEM would have to fall too
(docs/superpowers/specs/2026-12-03-post-quantum-design.md, step 3). The seal
key is a random 32-byte X-Wing seed, derived from nothing else. The
construction is that of hand-off version 2 in clients/shared/account/handoff.ts:

    box = 0x01 || kem_ciphertext (1,120) || nonce (12) || ChaCha20-Poly1305 (1,024 + 16)
    key = HKDF-SHA256(ikm = X-Wing shared secret, salt = none, length 32,
                      info = "yamale/emailpay/seal/v1:" || chain_id || 0x00 ||
                             commitment || kem_ciphertext || seal_pubkey)
    aad = the version byte, 0x01

so every box is exactly 2,173 bytes. It holds `{email, salt, note}`, padded to 1,024
```

Replace:

```
- `commitment` is 32 bytes. `len(sealed)` equals `len(attestors)`, and each box is
  at most 1,100 bytes.
```

with:

```
- `commitment` is 32 bytes. `len(sealed)` equals `len(attestors)`, and each box is
  exactly 2,173 bytes and begins with the version byte 0x01.
```

Replace:

```
- the keys are 33 bytes and parse;
- the sign keys are distinct, and no sign key equals a seal key;
```

with:

```
- the sign keys are 33 bytes and parse; the seal keys pass
  `xwing.ValidatePublicKey` (1,216 bytes, no low-order X25519 half);
- the sign keys are distinct, and so are the seal keys;
```

Replace:

```
Each service gets two new secp256k1 keys:
- the release-signing key: `/etc/yamale/custodian.emailpay-sign-key`, and
  `/etc/yamale/recovery.emailpay-sign-key` on the Pi;
- the seal key: `/etc/yamale/custodian.emailpay-seal-key`, and
```

with:

```
Each service gets two new keys:
- the release-signing key, secp256k1: `/etc/yamale/custodian.emailpay-sign-key`, and
  `/etc/yamale/recovery.emailpay-sign-key` on the Pi;
- the seal key, a 32-byte X-Wing seed: `/etc/yamale/custodian.emailpay-seal-key`, and
```

Replace:

```
  digest and an ECIES box from fixed inputs and must agree byte for byte, so the
```

with:

```
  digest and an X-Wing box from fixed inputs (the encapsulation randomness
  included, as testdata/vectors/xwing-draft.json does) and must agree byte for byte, so the
```

Run: `grep -n "ECIES\|33 bytes, a different key\|1,100" docs/superpowers/specs/2026-11-26-email-escrow-design.md`
Expected: no output.

- [ ] **Step 2: Amend Step 3 in the post-quantum spec, and point Step 4 at the vault**

In `docs/superpowers/specs/2026-12-03-post-quantum-design.md` (CRLF), with the Edit tool:

Replace:

```
**Step 3 in detail (approved 2026-12-11).**
```

with:

```
**Step 3 in detail (approved 2026-12-11; card vault deferred to step 4 the same day).**

The owner deferred the card vault to step 4. The KEM seed below would be
derived from the account key, whose public half is on chain. A quantum attacker
who recovers that key also derives the vault key, and could sign as the shop
anyway. So a vault version 2 box protects nothing until accounts have
post-quantum signing keys. In step 4 the vault's KEM key comes from the new
post-quantum account secret instead. The three bullets marked "Deferred to
step 4" are kept as the record of what was approved, and are not built.
```

Replace:

```
- **The account's KEM key.** The 32-byte X-Wing seed is
```

with:

```
- **Deferred to step 4. The account's KEM key.** The 32-byte X-Wing seed is
```

Replace:

```
- **A KEM key is signed by its account (decision A).** The server is not
```

with:

```
- **Deferred to step 4. A KEM key is signed by its account (decision A).** The server is not
```

Replace:

```
- **Card vault, box version 2.**
```

with:

```
- **Deferred to step 4. Card vault, box version 2 (and decision B).**
```

Replace:

```
- **Deployment** of the traceability API, the traceability app and the accounts
  page is a separate step that needs the owner's approval. None of it touches
  the chain.
```

with:

```
- **Deployment** of the traceability API, the traceability app and the accounts
  page is a separate step that needs the owner's approval. None of it touches
  the chain.

**Built 2026-12-11 (plan `docs/superpowers/plans/2026-12-11-pq-step3-app-boxes.md`). Not deployed.**

- **Hand-off version 2** is in `clients/shared/account/handoff.ts`.
  - The app sends `kem` (base64url, 1,622 characters) and no `pk`. It keeps its
    seed in session storage under `yamale.handoff2.<state>`.
  - The box is `0x02 || kem_ciphertext (1,120) || nonce (12) ||
    ChaCha20-Poly1305`, with the version byte as associated data. The fragment
    keeps its name, `yamale-handoff`.
  - The accounts page answers both forms and refuses a request carrying both.
  - An app still opens a version 1 box for a hand-off its older bundle started.
  - Deploy the accounts page first, then the apps (pay, Jewels). Otherwise
    their "Sign in with Yamale" fails.
- **Email escrow spec.** Its boxes are X-Wing: 2,173 bytes, version byte 0x01,
  the chain id and the commitment in the HKDF info, and a seal key that is a
  random X-Wing seed.
- **Card vault.** Unchanged: deferred to step 4, as above.
```

Replace:

```
### Step 4: signatures (planning, not building)
```

with:

```
### Step 4: signatures (planning, not building)

- **The card vault moves here from step 3:** its KEM key will come from the new post-quantum account secret, not from the secp256k1 account key.
```

Run: `file docs/superpowers/specs/2026-12-03-post-quantum-design.md`
Expected: `with CRLF line terminators` (not "CRLF, LF").

- [ ] **Step 3: Add the backlog row**

In `docs/scope/gaps.md` (CRLF), replace:

```
until the x/emailpay upgrade carries this change |
```

with (the old text, a line break, then one new table row):

```
until the x/emailpay upgrade carries this change |
| Post-quantum step 3: hand-off, escrow spec, card vault | Sign in with Yamale hand-off version 2 (X-Wing one-time key sent as `kem`, the accounts page reading both forms); the email escrow spec's sealed boxes switched to X-Wing on paper; the card vault left on version 1 | hand-off **built and tested 2026-12-11, not deployed**: the accounts page first, then pay and Jewels. Escrow spec **updated 2026-12-11**. Card vault **deferred to step 4**: its KEM seed would derive from the account key, whose public half is on chain, so a quantum attacker who recovers that key could open the vault and sign as the shop anyway; step 4 derives the vault key from the post-quantum account secret. No chain change |
```

Run: `file docs/scope/gaps.md && git diff --stat`
Expected: `with CRLF line terminators` (not "CRLF, LF"); the diff stat lists the three docs only.

- [ ] **Step 4: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add docs/superpowers/specs/2026-11-26-email-escrow-design.md docs/superpowers/specs/2026-12-03-post-quantum-design.md docs/scope/gaps.md
git commit -m "docs: post-quantum step 3 - the email escrow seals to X-Wing keys (2,173-byte boxes, version byte, chain and commitment in the info), hand-off version 2 built, and the card vault deferred to step 4 because a KEM seed derived from the on-chain account key falls with that key"
```

---

### Task 3: Verify everything affected

**Files:** none changed.

**Interfaces:**
- Consumes: Tasks 1 and 2.
- Produces: a report of each command's result. No deployment.

- [ ] **Step 1: Nothing outside the scope changed**

Run: `cd /d/Sermium/Yamale/Blockchain && git diff --name-only f2f520e -- x/ proto/ app/upgrades.go tools/traceabilityapi/ clients/traceability/src/card/ clients/sdk/src/`
Expected: no output.

- [ ] **Step 2: Suites and typechecks**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/app && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/sdk && node --experimental-strip-types --test src/xwing.test.ts
```

Expected: every suite PASS, every typecheck clean. The accounts suite is `shared/account/handoff.test.ts`; traceability's runs every `shared/account/*.test.ts`. The sdk is not changed; its X-Wing test is run only because the hand-off now depends on it.

- [ ] **Step 3: Build every app that carries the hand-off**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm run build
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm run build
cd /d/Sermium/Yamale/Blockchain/clients/app && npm run build
```

Expected: each writes `dist/` (ignored by `.gitignore`) without errors. The bundles grow by the ML-KEM code; note the sizes Vite prints.

- [ ] **Step 4: Check the tree and stop**

Run: `cd /d/Sermium/Yamale/Blockchain && git status --short && git log --oneline -3 && git log -2 --format=%B | grep -ci "co-authored\|signed-off"`
Expected: no tracked file modified (the pre-existing untracked `clients/.impeccable/` and `joa-pieces-example.csv` may remain); two new commits on top of `f2f520e`; the trailer count prints `0`.

Report the results. Deployment (the accounts page, then pay and Jewels) is the owner's step.

---

## Self-review

- **Spec coverage (as amended).** Hand-off v2 (seed in session storage, 1,216-byte key in the query, box and info binding origin, state, KEM ciphertext and one-time key): Task 1. Decision C (accounts page reads both forms, apps send only `kem`, v1 still opened for a hand-off an older bundle started): Task 1. Escrow spec on X-Wing: Task 2 Step 1. Vault bullets marked deferred with the reason, Built note, Step 4 line: Task 2 Step 2. gaps.md: Task 2 Step 3. Scope check (no chain change, no traceabilityapi, no vault, no sdk change): Task 3 Step 1. Deployment excluded: stated.
- **Placeholder scan.** No TBD or TODO; every code and doc step has its complete text; no step refers to another task's code.
- **Type consistency.** `AppKey` (`{ v: 1; pk }` / `{ v: 2; kem }`) is produced by `readHandoffRequest` and consumed by `sealForApp`, `App.tsx` (`request.appKey`) and the tests; `HandoffRequest` replaces the deleted local `Request` in `App.tsx`; `usableXWingKey` is local to `handoff.ts` (no `accountkem.ts` exists in this plan); every `xwing.ts` name imported exists there today (`XWING_CIPHERTEXT_BYTES`, `XWING_PUBLIC_KEY_BYTES`, `XWING_SEED_BYTES`, `xwingDecapsulate`, `xwingEncapsulate`, `xwingPublicKey`, `xwingX25519Part`).
