# Post-quantum step 4, part one: the account secret, the binding and card vault version 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every Yamale account a post-quantum seed inside its account secret (version 2: `0x02 || secp256k1 key || seed`), publish a binding of each address to the X-Wing and ML-DSA-65 keys that seed gives (signed now with the secp256k1 key, pending then active at the traceability API), and seal the shop card vault to those X-Wing keys (box version 2), while every reader keeps accepting version 1.

**Architecture:** Two new SDK modules (`accountsecret.ts`, `pqbinding.ts`) and a third for the vault box (`vaultbox.ts`) carry the formats, pinned by a shared vector file that the Go side also reads. Every place that signs takes the 32-byte signing key out of either secret version, so existing callers keep working. A shared "first open" (`clients/shared/account/pqfirstopen.ts`, pure logic, and `pqstate.ts`, its effects) runs whenever an app opens an account with its password: look, claim, keep, back up (enrolled accounts, with the second step), activate. The traceability API stores one binding file per address and widens its vault box check per version; the custodian widens its reset-copy size check. Jewels seals version 2 boxes to colleagues whose active binding verifies, pins those keys per browser, and upgrades its own version 1 boxes.

**Tech Stack:** TypeScript (Node 24 test runner with `--experimental-strip-types`, Vite, React), `@noble/post-quantum` 0.7.1 (`ml_dsa65`, `ml_kem768_x25519`), `@noble/hashes`, `@noble/ciphers`, `@noble/curves`, `@cosmjs/crypto`; Go (`tools/traceabilityapi`, `tools/custodian`, standard library and the modules already in `go.mod`).

**Design:** `docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md` (approved by the owner 2026-12-12), the first part of "### Step 4" in `docs/superpowers/specs/2026-12-03-post-quantum-design.md`.

## Global Constraints

- Never add Co-Authored-By or any other trailer to commit messages.
- No chain change: nothing under `x/`, `proto/`, `app/` (Go chain app), and no blockchaind build or deployment.
- The repo is public: never write the server's IP address; say "yamale-us".
- Preserve each file's existing line endings (some docs are CRLF, e.g. `docs/scope/gaps.md`; check with `git ls-files --eol <file>` and say which in each task touching docs). Do not use bash heredocs that contain backslashes to write files.
- No new Go dependency in this plan (the server does not verify ML-DSA).
- TypeScript post-quantum library: `@noble/post-quantum` 0.7.1 only (already installed).
- Windows app-control may refuse to run Go test binaries ("fork/exec … stratégie de contrôle"). That is policy, not a failing test. The implementer reports it rather than "fixing" code.
- The account secret: version 1 is the bare 32-byte secp256k1 key; version 2 is `0x02 || secp256k1 private key (32) || seed (32)`, 65 bytes. Any other length, or a first byte other than 0x02 at 65 bytes, is refused.
- The X-Wing seed is `HKDF-SHA256(ikm = seed, salt = none, info = "yamale/pq/xwing/v1", 32)`; the ML-DSA-65 key-generation seed is `HKDF-SHA256(ikm = seed, salt = none, info = "yamale/pq/mldsa65/v1", 32)`. Nothing is derived from the secp256k1 key, and the seed is never sent anywhere unsealed.
- The binding message is `"yamale/pq-binding/v1" || 0x00 || address (bech32, ASCII) || 0x00 || xwing_public_key (1,216) || mldsa65_public_key (1,952)`. The secp256k1 signature is over SHA-256 of the message, low-S, 64 bytes r‖s; the ML-DSA-65 signature is over the message itself with context `yamale/pq-binding/v1`.
- Pending expires 7 days after it was claimed; a claim of the identical binding renews it; active is permanent; a different binding while one is live is 409; activate is 404 for nothing or an expired pending.
- Vault box version 2: `0x02 || kem_ciphertext (1,120) || nonce (12) || ChaCha20-Poly1305(card secret (32)) with tag (16)`, 1,181 bytes, 1,576 base64 characters; HKDF-SHA256 over the X-Wing shared secret with info `yamale-traceability/cardvault/v2:<jewel>:<member>` || 0x00 || kem_ciphertext || xwing_public_key; associated data `0x02`. A version 1 box is 124 characters.
- Decision B: a member may never overwrite a colleague's box; the one exception is a member replacing its own version 1 box with a version 2 box.
- The messages of spec section 6, word for word: "This account was set up on another device. Sign in with Yamale to bring it here." / "Your account's quantum-safe key is waiting for the backup service. It will finish the next time you open the app." / "A colleague's quantum-safe key could not be checked. Their card stays protected the old way until it can be." / "The server no longer shows a colleague's quantum-safe key it showed before. Their cards were not re-sealed." The technical detail stays behind a disclosure.
- Working-copy files may be CRLF (`core.autocrlf=true`). Patch existing files with the Edit tool only, never with sed or a script. After editing a CRLF file, `file <path>` must not report "CRLF, LF line terminators" and `git diff --stat <path>` must show only the lines meant to change.
- Line endings of the existing files touched (working tree, `git ls-files --eol`). CRLF: `.gitattributes`, `clients/sdk/src/{xwing.ts,jewel.ts,traceabilityauth.ts,catalogues.ts}`, `clients/shared/account/{device.ts,handoff.ts}`, `clients/wallet/src/account/enrol.ts`, `clients/accounts/src/App.tsx`, `clients/app/src/App.tsx`, `clients/traceability/src/App.tsx`, `clients/traceability/src/atelier/piece/AtelierJewel.tsx`, `tools/traceabilityapi/{main.go,cardvault.go,cardvault_test.go}`, `docs/scope/gaps.md`, `docs/superpowers/specs/2026-12-03-post-quantum-design.md`. LF: `clients/shared/account/{reset.ts,biometric.ts}`, `clients/wallet/src/account/deposit.ts`, `clients/accounts/src/Reset.tsx`, `clients/app/src/account.ts`, `clients/traceability/src/account/session.tsx`, `clients/traceability/src/card/{vault.ts,vaultSync.ts,KeptCards.tsx,PrintCards.tsx}`, `tools/custodian/{reset.go,reset_test.go}`, `deploy/nginx/{yamale-account.conf,yamale-apps.conf}`, `deploy/yamale-us/traceability/install-traceability.sh`. New files are written LF.
- Every command is run from Git Bash. Go needs `export PATH="/c/Program Files/Go/bin:$PATH"` first; there is no `make`.
- Deployment is not part of this plan (see the last section).

## Wire formats decided by this plan

| Item | Format |
| --- | --- |
| Account secret | v1: 32 bytes. v2: `0x02 || key (32) || seed (32)` = 65 bytes. A sealed copy is 48 (v1) or 81 (v2) bytes, so its version is read without the password (`sealedSecretVersion`). |
| Device seal, holdings, reset copy, hand-off `key` | The plaintext is the secret as held, 32 or 65 bytes. The custodian's reset-copy check accepts a 48- or 81-byte ciphertext. |
| Binding (JSON, at the API and in the apps) | `{"address", "secp256k1_public_key", "xwing_public_key", "mldsa65_public_key", "secp256k1_signature", "mldsa65_signature"}`, every byte string standard padded base64 (Go `[]byte`). |
| Binding digest | SHA-256 of the binding message, lower-case hex: names a binding whatever its signatures' randomness. |
| `GET /v1/pq/binding/{address}` | 200 `{"binding", "state": "pending"\|"active", "expires_at"}` (`expires_at` omitted once active); 404 for none or an expired pending; 400 for a bad address. Public. |
| `POST /v1/pq/binding` | Body: the binding (at most 16 KiB, unknown fields refused). 200 with the view above; 400 malformed; 401 key not the address's or bad secp256k1 signature; 409 a different binding is live. Headers `X-Yamale-*` with purpose `pq-claim` over subject `<address>.<digest>` (owner's decision 2026-12-12, after the Task 4 review): 401 also for missing or bad headers, 403 when the signer is not the binding's address. |
| `POST /v1/pq/binding/{address}/activate` | Body `{"digest": "<64 lower-case hex>"}`, headers `X-Yamale-*` with purpose `pq-activate` over subject `<address>.<digest>`. 200 (now or already active); 401 bad signature; 403 signer is not the address; 404 nothing live; 409 another binding is live. |
| Storage | `<dir>/pqbinding/<address>.json` = `{"binding", "state", "claimed_at", "expires_at", "activated_at"}`. |
| Apps reach it | `/api/accounts/v1/pq/binding…` (nginx `yamale-account.conf`, both gate server blocks). |
| Request signature purposes | `pq-activate` and `pq-claim` (added to `TraceabilityPurpose`). |
| Vault box | v1: 124 chars (93 bytes). v2: 1,576 chars (1,181 bytes, first byte 0x02). The API's PUT body limit rises from 64 KiB to 256 KiB. |
| Browser pins | `localStorage["yamale.pq.pins"]` = `{"<address>": "<binding digest>"}`. |
| `StoredAccount.pqBackup` | The binding digest whose seed both account services hold. |
| Vectors | `testdata/vectors/pq-account.json`, written by `clients/sdk/src/pqaccount.test.ts` with `YAMALE_WRITE_VECTORS=1`, read by it and by `tools/traceabilityapi/pqbinding_test.go`. |

## Where the code contradicts or goes beyond the spec (flag to the owner)

1. **Route prefix.** The spec writes `/pq/binding…`; every route of the traceability API is under `/v1/`, so the plan mounts `/v1/pq/binding…` and the apps call `/api/accounts/v1/pq/binding…`.
2. **Activation names its binding.** The spec says only "signed, purpose `pq-activate`". A delayed activation could otherwise make permanent another copy's claim that replaced an expired one. The body carries the binding digest, the signature covers `<address>.<digest>`, and a different live binding answers 409.
3. **A fifth format.** The biometric copy (`clients/shared/account/biometric.ts`, used by all three apps) also carries the opened secret, and the spec's table omits it. At "Keep", a `device`-mode copy is sealed again at once; a `prf`-mode copy cannot be without the finger or the face, so biometrics are turned off and the person turns them on again.
4. **"Sign in with Yamale to bring it here" did not bring anything.** `receiveHandoff` never replaced an app's own stored copy of the same account. The plan makes a handed version 2 copy replace a local version 1 copy of the same address (its flags kept). The accounts page itself only holds what it signed in with, so it now checks whether its copy is version 1 while the binding is active and offers "Sign in again".
5. **First open without the password.** Biometric and hand-off opens cannot seal a new seed into the device copy, so they only look (and show message 1 if the account was set up elsewhere); the claim waits for the next password open.
6. **`replacePassword` is private.** The back-up needs it with the current password, so `reset.ts` gains `backUpSecret`. The custodian's `/v1/password` sends its "password changed" email on that call; **Owner's decision (2026-12-12): reword it.** Task 3 changes that one notice, outside a reset, to say the password or the account's backup was updated (English and French), with no request flag to choose or skip it.
7. **The custodian deploy is needed.** `tools/custodian/reset.go` refuses any reset copy but 48 bytes; it is widened to 48 or 81. The recovery service (the same binary) needs the same build when the Pi returns.
8. **Jewels' index is already no-cache.** `deploy/yamale-us/gate/traceability.conf` has `location = /index.html { expires -1; … }`. Only Pay's `/app/index.html` gets `expires epoch`.
9. **The vault PUT limit.** One PUT carries a box per member; at 64 KiB a shop of about 38 members would be refused once its boxes are version 2. The limit becomes 256 KiB.
10. **An unreadable binding.** When a colleague's binding cannot be read (API error), nothing is sealed to that colleague that round, rather than a version 1 box; the spec covers only none and pending (version 1).
11. **The accounts page's password screens.** A password change runs the first open before the change, so the new holdings already carry the seed and no second code is needed; a reset runs it after, and the banner asks for one more code.
12. **No unpin.** After an operator clears a binding, colleagues' browsers that pinned the old key keep refusing to seal to that account until the `yamale.pq.pins` entry is removed by hand. The spec names no way back; the plan adds none.
13. **A claim is a signed request (owner's decision, 2026-12-12, after the Task 4 review).** The spec said a claim "needs no request headers". A binding is public and its signatures never change, so anyone could re-post a copy to renew a pending claim forever, or revive it after it lapsed, leaving the owner with 409 until an operator cleared it. Every claim and renewal now also carries `X-Yamale-*` headers, purpose `pq-claim` over `<address>.<digest>`: 401 when missing or bad, 403 when another account signs. Done in Task 4 (commit fe99a88); Task 6's `claimBinding` takes the secret and the chain id to sign it.

## File structure

| File | Action | Responsibility |
| --- | --- | --- |
| `clients/sdk/src/xwing.ts` | Modify | Encapsulation randomness passthrough; `usableXWingKey` moved here |
| `clients/sdk/src/pqbinding.ts` | Create | Seed to keys, binding message, sign, verify, digest |
| `clients/sdk/src/vaultbox.ts` | Create | Vault box version 2 seal and open |
| `clients/sdk/src/pqaccount.test.ts` | Create | Vectors, sizes, refusals |
| `testdata/vectors/pq-account.json` | Create (generated) | Shared vectors |
| `clients/sdk/src/accountsecret.ts` | Create | Secret versions, signing key, seed |
| `clients/sdk/src/jewel.ts` | Modify | `signArbitrary`, `compressedPublicKey` take either version |
| `clients/sdk/src/traceabilityauth.ts` | Modify | Purposes `pq-activate`, `pq-claim` |
| `clients/sdk/src/catalogues.ts` | Modify | `pq.*` strings in five locales |
| `clients/wallet/src/account/{deposit.ts,enrol.ts}` | Modify | cosmjs calls take the signing key |
| `clients/shared/account/device.ts` | Modify | New accounts are version 2; `sealedVersion`; `pqBackup` |
| `clients/shared/account/reset.ts` | Modify | Signing key in `keySigned`; `backUpSecret` |
| `clients/shared/account/handoff.ts` | Modify | Shared `usableXWingKey`; either version; v2 copy replaces v1 |
| `clients/shared/account/biometric.ts` | Modify | Address check cannot throw; `resealBiometrics` |
| `clients/shared/account/accountsecret.test.ts` | Create | Both versions in every format |
| `clients/shared/account/pqclient.ts` | Create | The three binding endpoints |
| `clients/shared/account/pqfirstopen.ts` (+ `.test.ts`) | Create | The first open, every branch |
| `clients/shared/account/pqstate.ts` (+ `.test.ts`) | Create | Its effects and the state the banner reads |
| `clients/shared/account/PqKeyBanner.tsx` | Create | The messages, the back-up code form, the vault notes |
| `clients/traceability/src/account/session.tsx`, `src/App.tsx` | Modify | First open on create, unlock, adopt; banner |
| `clients/app/src/account.ts`, `src/App.tsx` | Modify | First open on sign-up and sign-in; banner |
| `clients/accounts/src/App.tsx`, `src/Reset.tsx` | Modify | First open at sign-in, reset and change; stale copy |
| `clients/traceability/src/card/vaultpq.ts` (+ `.test.ts`) | Create | Recipient per member, pins |
| `clients/traceability/src/card/{vault.ts,vaultSync.ts,KeptCards.tsx,PrintCards.tsx}`, `src/atelier/piece/AtelierJewel.tsx` | Modify | Version 2 seal, open, own-box upgrade, notes |
| `tools/custodian/reset.go` (+ `reset_test.go`) | Modify | 48- or 81-byte reset copy |
| `tools/traceabilityapi/pqbinding.go` (+ `_test.go`) | Create | Binding store and endpoints |
| `tools/traceabilityapi/main.go` | Modify | `pqMu`, three routes |
| `tools/traceabilityapi/cardvault.go` (+ `_test.go`) | Modify | Per-version box, own-box upgrade, 256 KiB |
| `deploy/nginx/yamale-account.conf` | Modify | `/api/accounts/v1/pq/binding` |
| `deploy/nginx/yamale-apps.conf` | Modify | Pay's index never cached |
| `deploy/yamale-us/traceability/pq-binding-clear` | Create | Operator clear |
| `deploy/yamale-us/traceability/install-traceability.sh`, `.gitattributes` | Modify | Ship it, LF |
| `docs/scope/gaps.md`, `docs/superpowers/specs/2026-12-03-post-quantum-design.md` | Modify | Backlog row, Built note |

---

### Task 1: SDK primitives - seed to keys, the binding, vault box version 2, shared vectors

**Files:**
- Modify: `clients/sdk/src/xwing.ts` (CRLF)
- Modify: `clients/shared/account/handoff.ts` (CRLF): import `usableXWingKey` instead of its local copy
- Create: `clients/sdk/src/pqbinding.ts`, `clients/sdk/src/vaultbox.ts`
- Test: `clients/sdk/src/pqaccount.test.ts` (create), `testdata/vectors/pq-account.json` (generated)

**Interfaces:**
- Consumes (existing): `clients/sdk/src/jewel.ts` `addressOfPublicKey(pub: Uint8Array): string`, `compressedPublicKey(key: Uint8Array): Uint8Array`, `signArbitrary(key: Uint8Array, msg: Uint8Array): Uint8Array`, `verifyArbitrary(pub: Uint8Array, msg: Uint8Array, sig: Uint8Array): boolean`, `toBase64(b: Uint8Array): string`, `toHex(b: Uint8Array): string`; `xwing.ts` `XWING_PUBLIC_KEY_BYTES`, `XWING_CIPHERTEXT_BYTES`, `XWING_SEED_BYTES`, `xwingPublicKey(seed)`, `xwingDecapsulate(ct, seed)`, `xwingX25519Part(pk)`; `@noble/post-quantum/ml-dsa.js` `ml_dsa65`.
- Produces (`xwing.ts`): `XWING_ENCAPSULATION_RANDOMNESS_BYTES = 64`; `xwingEncapsulate(publicKey: Uint8Array, randomness?: Uint8Array): { sharedSecret: Uint8Array; cipherText: Uint8Array }`; `usableXWingKey(key: Uint8Array): boolean`.
- Produces (`pqbinding.ts`): `PQ_SEED_BYTES` (32), `MLDSA65_PUBLIC_KEY_BYTES` (1952), `MLDSA65_SIGNATURE_BYTES` (3309), `SECP256K1_PUBLIC_KEY_BYTES` (33), `SECP256K1_SIGNATURE_BYTES` (64), `BINDING_DOMAIN`; `interface PqKeys { xwingSeed; xwingPublicKey; mldsaSeed; mldsaSecretKey; mldsaPublicKey: Uint8Array }`; `newPqSeed(): Uint8Array`; `pqKeys(seed: Uint8Array): PqKeys`; `bindingMessage(address: string, xwing: Uint8Array, mldsa: Uint8Array): Uint8Array`; `interface Binding { address; secp256k1_public_key; xwing_public_key; mldsa65_public_key; secp256k1_signature; mldsa65_signature: string }`; `signBinding(signingKey: Uint8Array, seed: Uint8Array, opts?: { deterministic?: boolean }): Binding`; `type BindingCheck = { ok: true; xwingPublicKey: Uint8Array; mldsaPublicKey: Uint8Array; message: Uint8Array } | { ok: false; reason: string }`; `verifyBinding(b: Binding, address: string): BindingCheck`; `bindingMatchesSeed(b: Binding, seed: Uint8Array): boolean`; `bindingDigest(b: Binding): string | null`.
- Produces (`vaultbox.ts`): `VAULT_BOX_V1_CHARS` (124), `VAULT_BOX_V2_BYTES` (1181), `VAULT_BOX_V2_CHARS` (1576); `vaultBoxVersion(box: string): 1 | 2 | null`; `sealVaultBoxV2(secret: Uint8Array, xwing: Uint8Array, jewelId: string, member: string, random?: (n: number) => Uint8Array, encapsulationRandomness?: Uint8Array): string`; `openVaultBoxV2(box: string, xwingSeed: Uint8Array, jewelId: string, me: string): Uint8Array | null`.

Verified against `@noble/post-quantum` 0.7.1 before writing this plan: `ml_dsa65.keygen(seed32)` returns `{ publicKey (1952), secretKey (4032) }`; `sign(msg, sk, { context, extraEntropy: false })` is deterministic; `verify` returns false (does not throw) for a short signature or a missing context; `ml_kem768_x25519.encapsulate(pk, rand)` needs 64 bytes of randomness and throws on 32.

- [ ] **Step 1: Write the failing test**

Create `clients/sdk/src/pqaccount.test.ts`:

```ts
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { addressOfPublicKey, compressedPublicKey, fromHex, toHex } from './jewel.ts';
import {
  BINDING_DOMAIN, bindingDigest, bindingMatchesSeed, bindingMessage, pqKeys, signBinding, verifyBinding, type Binding,
} from './pqbinding.ts';
import { openVaultBoxV2, sealVaultBoxV2, vaultBoxVersion, VAULT_BOX_V2_CHARS } from './vaultbox.ts';
import { usableXWingKey, xwingPublicKey } from './xwing.ts';

const FILE = fileURLToPath(new URL('../../../testdata/vectors/pq-account.json', import.meta.url));
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

interface Vectors {
  note: string;
  keys: Array<{ seed_hex: string; xwing_seed_hex: string; xwing_public_key_hex: string; mldsa65_seed_hex: string; mldsa65_public_key_hex: string }>;
  binding: Array<{ secp256k1_private_key_hex: string; seed_hex: string; address: string; message_hex: string; digest_hex: string; binding: Binding }>;
  vault_box_v2: Array<{ member_seed_hex: string; member: string; jewel_id: string; card_secret_hex: string; encapsulation_randomness_hex: string; nonce_hex: string; box: string }>;
}

/** Everything the file pins, computed from fixed inputs. */
function build(): Vectors {
  const seed = fill(32, 0x07);
  const k = pqKeys(seed);
  const key = fill(32, 0x11);
  const bseed = fill(32, 0x22);
  const binding = signBinding(key, bseed, { deterministic: true });
  const bk = pqKeys(bseed);
  const memberSeed = fill(32, 0x33);
  const member = addressOfPublicKey(compressedPublicKey(fill(32, 0x44)));
  const memberXwing = xwingPublicKey(pqKeys(memberSeed).xwingSeed);
  const box = sealVaultBoxV2(fill(32, 0x55), memberXwing, '7', member, (n) => fill(n, 0x77), fill(64, 0x66));
  return {
    note: 'Written by clients/sdk/src/pqaccount.test.ts with YAMALE_WRITE_VECTORS=1. Read by it and by tools/traceabilityapi/pqbinding_test.go (the binding message, its digest and its secp256k1 signature); regenerate deliberately or both suites go red.',
    keys: [{
      seed_hex: toHex(seed), xwing_seed_hex: toHex(k.xwingSeed), xwing_public_key_hex: toHex(k.xwingPublicKey),
      mldsa65_seed_hex: toHex(k.mldsaSeed), mldsa65_public_key_hex: toHex(k.mldsaPublicKey),
    }],
    binding: [{
      secp256k1_private_key_hex: toHex(key), seed_hex: toHex(bseed), address: binding.address,
      message_hex: toHex(bindingMessage(binding.address, bk.xwingPublicKey, bk.mldsaPublicKey)),
      digest_hex: bindingDigest(binding)!, binding,
    }],
    vault_box_v2: [{
      member_seed_hex: toHex(memberSeed), member, jewel_id: '7', card_secret_hex: toHex(fill(32, 0x55)),
      encapsulation_randomness_hex: toHex(fill(64, 0x66)), nonce_hex: toHex(fill(12, 0x77)), box,
    }],
  };
}

test('the shared post-quantum vectors are what this code computes', () => {
  const built = build();
  if (process.env.YAMALE_WRITE_VECTORS === '1') writeFileSync(FILE, JSON.stringify(built, null, 2) + '\n');
  const stored = JSON.parse(readFileSync(FILE, 'utf8')) as Vectors;
  assert.deepEqual(built, stored);
});

test('the binding carries keys of the sizes the spec names, and verifies', () => {
  const key = fill(32, 0x11);
  const seed = fill(32, 0x22);
  const b = signBinding(key, seed);
  assert.equal(b64(b.xwing_public_key).length, 1216);
  assert.equal(b64(b.mldsa65_public_key).length, 1952);
  assert.equal(b64(b.mldsa65_signature).length, 3309);
  assert.equal(b64(b.secp256k1_signature).length, 64);
  assert.equal(b64(b.secp256k1_public_key).length, 33);
  const check = verifyBinding(b, b.address);
  assert.ok(check.ok, check.ok ? '' : check.reason);
  assert.ok(bindingMatchesSeed(b, seed));
  assert.equal(bindingMatchesSeed(b, fill(32, 0x23)), false);
  // The ML-DSA signature is made under the context string, not without it.
  const msg = bindingMessage(b.address, b64(b.xwing_public_key), b64(b.mldsa65_public_key));
  assert.equal(ml_dsa65.verify(b64(b.mldsa65_signature), msg, b64(b.mldsa65_public_key)), false);
  assert.ok(ml_dsa65.verify(b64(b.mldsa65_signature), msg, b64(b.mldsa65_public_key), { context: new TextEncoder().encode(BINDING_DOMAIN) }));
});

test('a binding that fails any check is refused', () => {
  const key = fill(32, 0x11);
  const b = signBinding(key, fill(32, 0x22));
  const other = signBinding(fill(32, 0x12), fill(32, 0x22));
  assert.equal(verifyBinding(b, other.address).ok, false, 'another address');
  assert.equal(verifyBinding({ ...b, secp256k1_public_key: other.secp256k1_public_key }, b.address).ok, false, 'a key of another address');
  assert.equal(verifyBinding({ ...b, secp256k1_signature: other.secp256k1_signature }, b.address).ok, false, 'a secp256k1 signature over other bytes');
  assert.equal(verifyBinding({ ...b, mldsa65_signature: signBinding(key, fill(32, 0x21)).mldsa65_signature }, b.address).ok, false, 'an ML-DSA signature by another key');
  assert.equal(verifyBinding({ ...b, mldsa65_signature: 'AAAA' }, b.address).ok, false, 'a short signature');
  // The X25519 half replaced by the low-order point u = 1: the server would accept it, a browser does not.
  const xwing = b64(b.xwing_public_key);
  const u1 = new Uint8Array(32);
  u1[0] = 1;
  xwing.set(u1, 1184);
  assert.equal(usableXWingKey(xwing), false);
});

test('a version 2 vault box opens with the member seed it was sealed to, and nothing else', () => {
  const v = (JSON.parse(readFileSync(FILE, 'utf8')) as Vectors).vault_box_v2[0];
  assert.equal(v.box.length, VAULT_BOX_V2_CHARS);
  assert.equal(vaultBoxVersion(v.box), 2);
  const seed = pqKeys(fromHex(v.member_seed_hex)).xwingSeed;
  assert.equal(toHex(openVaultBoxV2(v.box, seed, v.jewel_id, v.member)!), v.card_secret_hex);
  assert.equal(openVaultBoxV2(v.box, seed, '8', v.member), null, 'bound to the piece');
  assert.equal(openVaultBoxV2(v.box, pqKeys(fill(32, 0x34)).xwingSeed, v.jewel_id, v.member), null, 'another member');
  assert.equal(vaultBoxVersion('x'.repeat(124)), 1);
  assert.equal(vaultBoxVersion('x'.repeat(125)), null);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `cd /d/Sermium/Yamale/Blockchain/clients/sdk && node --experimental-strip-types --test src/pqaccount.test.ts`
Expected: FAIL, `ERR_MODULE_NOT_FOUND` for `src/pqbinding.ts`.

- [ ] **Step 3: Pass the encapsulation randomness through, and move `usableXWingKey` into `xwing.ts`**

In `clients/sdk/src/xwing.ts` (CRLF, Edit tool):

Edit 1. Replace:

```ts
import { shake256 } from '@noble/hashes/sha3.js';
```

with:

```ts
import { x25519 } from '@noble/curves/ed25519.js';
import { shake256 } from '@noble/hashes/sha3.js';
```

Edit 2. Replace:

```ts
export const XWING_CIPHERTEXT_BYTES = 1120;
```

with:

```ts
export const XWING_CIPHERTEXT_BYTES = 1120;
/** The encapsulation randomness X-Wing draws (the draft's eseed). */
export const XWING_ENCAPSULATION_RANDOMNESS_BYTES = 64;
```

Edit 3. Replace:

```ts
export function xwingEncapsulate(publicKey: Uint8Array): { sharedSecret: Uint8Array; cipherText: Uint8Array } {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  const { sharedSecret, cipherText } = ml_kem768_x25519.encapsulate(publicKey);
  return { sharedSecret, cipherText };
}
```

with:

```ts
/**
 * Encapsulate to an X-Wing public key. `randomness` is for test vectors only:
 * 64 fixed bytes make the ciphertext reproducible. Everything else leaves it
 * out and the library draws it from the platform's secure random source.
 */
export function xwingEncapsulate(publicKey: Uint8Array, randomness?: Uint8Array): { sharedSecret: Uint8Array; cipherText: Uint8Array } {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  if (randomness !== undefined && randomness.length !== XWING_ENCAPSULATION_RANDOMNESS_BYTES) {
    throw new Error(`X-Wing encapsulation randomness is ${XWING_ENCAPSULATION_RANDOMNESS_BYTES} bytes, got ${randomness.length}`);
  }
  const { sharedSecret, cipherText } = randomness === undefined
    ? ml_kem768_x25519.encapsulate(publicKey)
    : ml_kem768_x25519.encapsulate(publicKey, randomness);
  return { sharedSecret, cipherText };
}

/**
 * Whether anything can be sealed to this X-Wing key. Go's
 * xwing.ValidatePublicKey refuses a low-order X25519 half by a trial agreement;
 * noble's x25519 throws on a low-order point, so the same trial refuses the same
 * keys here. The trial encapsulation refuses an ML-KEM half that cannot be used.
 * Shared by the hand-off (an app's one-time key) and the binding (an account's key).
 */
export function usableXWingKey(key: Uint8Array): boolean {
  if (key.length !== XWING_PUBLIC_KEY_BYTES) return false;
  try {
    x25519.getSharedSecret(x25519.utils.randomSecretKey(), xwingX25519Part(key));
    xwingEncapsulate(key);
    return true;
  } catch {
    return false;
  }
}
```

In `clients/shared/account/handoff.ts` (CRLF), drop the local copy and import the shared one:

Edit 1. Replace:

```ts
import { x25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1';
```

with:

```ts
import { secp256k1 } from '@noble/curves/secp256k1';
```

Edit 2. Replace:

```ts
import {
  XWING_CIPHERTEXT_BYTES, XWING_PUBLIC_KEY_BYTES, XWING_SEED_BYTES,
  xwingDecapsulate, xwingEncapsulate, xwingPublicKey, xwingX25519Part,
} from '../../sdk/src/xwing.ts';
```

with:

```ts
import {
  XWING_CIPHERTEXT_BYTES, XWING_SEED_BYTES, usableXWingKey, xwingDecapsulate, xwingEncapsulate, xwingPublicKey,
} from '../../sdk/src/xwing.ts';
```

Edit 3. Replace:

```ts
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
```

with:

```ts

```

- [ ] **Step 4: Create `clients/sdk/src/pqbinding.ts`**

```ts
/**
 * An account's post-quantum keys, and the binding that ties them to its address
 * (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * sections 1 and 3).
 *
 * One random 32-byte seed, kept inside the account secret and never sent
 * anywhere unsealed, gives two key pairs through HKDF-SHA256 (no salt):
 *
 *   - X-Wing (ML-KEM-768 + X25519), from info "yamale/pq/xwing/v1";
 *   - ML-DSA-65, from info "yamale/pq/mldsa65/v1".
 *
 * Nothing is derived from the secp256k1 key: its public half is on chain, and
 * whatever came from it would fall with it.
 *
 * The binding message is
 *
 *   "yamale/pq-binding/v1" || 0x00 || address || 0x00 || xwing (1,216) || mldsa65 (1,952)
 *
 * signed twice: with the account's secp256k1 key as Cosmos signs (SHA-256,
 * low-S, r‖s), which is what the traceability API checks, and with the ML-DSA
 * key under the context "yamale/pq-binding/v1", which only browsers check.
 * tools/traceabilityapi/pqbinding.go builds the same bytes; both are held to
 * testdata/vectors/pq-account.json.
 */

import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { addressOfPublicKey, compressedPublicKey, signArbitrary, toBase64, toHex, verifyArbitrary } from './jewel.ts';
import { XWING_PUBLIC_KEY_BYTES, usableXWingKey, xwingPublicKey } from './xwing.ts';

export const PQ_SEED_BYTES = 32;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SIGNATURE_BYTES = 3309;
export const SECP256K1_PUBLIC_KEY_BYTES = 33;
export const SECP256K1_SIGNATURE_BYTES = 64;
/** The binding message's domain, and the ML-DSA context string. */
export const BINDING_DOMAIN = 'yamale/pq-binding/v1';

const XWING_INFO = 'yamale/pq/xwing/v1';
const MLDSA_INFO = 'yamale/pq/mldsa65/v1';
const utf8 = new TextEncoder();

export interface PqKeys {
  xwingSeed: Uint8Array;
  xwingPublicKey: Uint8Array;
  mldsaSeed: Uint8Array;
  mldsaSecretKey: Uint8Array;
  mldsaPublicKey: Uint8Array;
}

/** A fresh seed from the platform's secure random source. */
export function newPqSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(PQ_SEED_BYTES));
}

/** Both key pairs a seed gives. The caller zeroes the secret parts it does not keep. */
export function pqKeys(seed: Uint8Array): PqKeys {
  if (seed.length !== PQ_SEED_BYTES) throw new Error(`a post-quantum seed is ${PQ_SEED_BYTES} bytes, got ${seed.length}`);
  const xwingSeed = hkdf(sha256, seed, undefined, utf8.encode(XWING_INFO), 32);
  const mldsaSeed = hkdf(sha256, seed, undefined, utf8.encode(MLDSA_INFO), 32);
  const { publicKey, secretKey } = ml_dsa65.keygen(mldsaSeed);
  return { xwingSeed, xwingPublicKey: xwingPublicKey(xwingSeed), mldsaSeed, mldsaSecretKey: secretKey, mldsaPublicKey: publicKey };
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

export function bindingMessage(address: string, xwing: Uint8Array, mldsa: Uint8Array): Uint8Array {
  if (xwing.length !== XWING_PUBLIC_KEY_BYTES) throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes`);
  if (mldsa.length !== MLDSA65_PUBLIC_KEY_BYTES) throw new Error(`an ML-DSA-65 public key is ${MLDSA65_PUBLIC_KEY_BYTES} bytes`);
  const zero = new Uint8Array([0]);
  return concat(utf8.encode(BINDING_DOMAIN), zero, utf8.encode(address), zero, xwing, mldsa);
}

/** A binding as the traceability API stores and serves it: every byte string in standard base64. */
export interface Binding {
  address: string;
  secp256k1_public_key: string;
  xwing_public_key: string;
  mldsa65_public_key: string;
  secp256k1_signature: string;
  mldsa65_signature: string;
}

function fromBase64(s: unknown): Uint8Array | null {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * The binding of this account's address to the keys its seed gives, signed
 * with both keys. `deterministic` is for test vectors only: it turns off the
 * ML-DSA signature's fresh randomness so the bytes can be pinned.
 */
export function signBinding(signingKey: Uint8Array, seed: Uint8Array, opts: { deterministic?: boolean } = {}): Binding {
  const keys = pqKeys(seed);
  try {
    const pub = compressedPublicKey(signingKey);
    const address = addressOfPublicKey(pub);
    const msg = bindingMessage(address, keys.xwingPublicKey, keys.mldsaPublicKey);
    const mldsaSig = ml_dsa65.sign(msg, keys.mldsaSecretKey, {
      context: utf8.encode(BINDING_DOMAIN), ...(opts.deterministic ? { extraEntropy: false as const } : {}),
    });
    return {
      address,
      secp256k1_public_key: toBase64(pub),
      xwing_public_key: toBase64(keys.xwingPublicKey),
      mldsa65_public_key: toBase64(keys.mldsaPublicKey),
      secp256k1_signature: toBase64(signArbitrary(signingKey, msg)),
      mldsa65_signature: toBase64(mldsaSig),
    };
  } finally {
    keys.xwingSeed.fill(0);
    keys.mldsaSeed.fill(0);
    keys.mldsaSecretKey.fill(0);
  }
}

export type BindingCheck =
  | { ok: true; xwingPublicKey: Uint8Array; mldsaPublicKey: Uint8Array; message: Uint8Array }
  | { ok: false; reason: string };

/**
 * Everything a browser checks before it seals anything to a binding: what the
 * server checks (sizes, the key hashing to the address, the secp256k1
 * signature), and what it does not (the ML-DSA signature, and that the X-Wing
 * key can be sealed to, by the hand-off's own test).
 */
export function verifyBinding(b: Binding, address: string): BindingCheck {
  if (!b || b.address !== address) return { ok: false, reason: 'the binding names another address' };
  const pub = fromBase64(b.secp256k1_public_key);
  const xwing = fromBase64(b.xwing_public_key);
  const mldsa = fromBase64(b.mldsa65_public_key);
  const secpSig = fromBase64(b.secp256k1_signature);
  const mldsaSig = fromBase64(b.mldsa65_signature);
  if (!pub || pub.length !== SECP256K1_PUBLIC_KEY_BYTES || !xwing || xwing.length !== XWING_PUBLIC_KEY_BYTES
    || !mldsa || mldsa.length !== MLDSA65_PUBLIC_KEY_BYTES || !secpSig || secpSig.length !== SECP256K1_SIGNATURE_BYTES
    || !mldsaSig || mldsaSig.length !== MLDSA65_SIGNATURE_BYTES) {
    return { ok: false, reason: 'a key or a signature has the wrong size' };
  }
  let keyAddress: string;
  try {
    keyAddress = addressOfPublicKey(pub);
  } catch {
    return { ok: false, reason: 'the secp256k1 key does not parse' };
  }
  if (keyAddress !== address) return { ok: false, reason: 'the secp256k1 key is not this address’s' };
  const message = bindingMessage(address, xwing, mldsa);
  if (!verifyArbitrary(pub, message, secpSig)) return { ok: false, reason: 'the secp256k1 signature does not match' };
  let mldsaOk = false;
  try {
    mldsaOk = ml_dsa65.verify(mldsaSig, message, mldsa, { context: utf8.encode(BINDING_DOMAIN) });
  } catch {
    mldsaOk = false;
  }
  if (!mldsaOk) return { ok: false, reason: 'the ML-DSA signature does not match' };
  if (!usableXWingKey(xwing)) return { ok: false, reason: 'the X-Wing key cannot be sealed to' };
  return { ok: true, xwingPublicKey: xwing, mldsaPublicKey: mldsa, message };
}

/** Whether a binding names the keys this seed gives: the same binding, whatever its signatures. */
export function bindingMatchesSeed(b: Binding, seed: Uint8Array): boolean {
  const keys = pqKeys(seed);
  try {
    return b.xwing_public_key === toBase64(keys.xwingPublicKey) && b.mldsa65_public_key === toBase64(keys.mldsaPublicKey);
  } finally {
    keys.xwingSeed.fill(0);
    keys.mldsaSeed.fill(0);
    keys.mldsaSecretKey.fill(0);
  }
}

/**
 * SHA-256 of the binding message, in hex: what an activation is signed over
 * (with the address), so it can only activate the binding its sender claimed.
 * Null when the binding's keys do not decode.
 */
export function bindingDigest(b: Binding): string | null {
  const xwing = fromBase64(b.xwing_public_key);
  const mldsa = fromBase64(b.mldsa65_public_key);
  if (!xwing || xwing.length !== XWING_PUBLIC_KEY_BYTES || !mldsa || mldsa.length !== MLDSA65_PUBLIC_KEY_BYTES) return null;
  return toHex(sha256(bindingMessage(b.address, xwing, mldsa)));
}
```

- [ ] **Step 5: Create `clients/sdk/src/vaultbox.ts`**

```ts
/**
 * Card vault box, version 2 (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * section 5): a card secret sealed to a member's X-Wing key from its binding.
 *
 *   0x02 || kem_ciphertext (1,120) || nonce (12) || ChaCha20-Poly1305(card secret (32)) with tag (16)
 *
 * 1,181 bytes, 1,576 characters of standard base64. The key is HKDF-SHA256
 * (no salt) over the X-Wing shared secret, with info
 * "yamale-traceability/cardvault/v2:<jewel>:<member>" || 0x00 || kem_ciphertext
 * || the member's X-Wing public key; the associated data is the version byte.
 * A version 1 box (secp256k1, 93 bytes, 124 characters) is told apart by its
 * length alone, as the traceability API does.
 */

import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

import { toBase64 } from './jewel.ts';
import { XWING_CIPHERTEXT_BYTES, XWING_SEED_BYTES, xwingDecapsulate, xwingEncapsulate, xwingPublicKey } from './xwing.ts';

export const VAULT_BOX_V1_CHARS = 124;
export const VAULT_BOX_V2_BYTES = 1181;
export const VAULT_BOX_V2_CHARS = 1576;
const BOX_V2 = 0x02;
const NONCE = 12;
const CARD_SECRET = 32;
const utf8 = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function fromBase64(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

const info = (jewelId: string, member: string, kemCiphertext: Uint8Array, xwing: Uint8Array) =>
  concat(utf8.encode(`yamale-traceability/cardvault/v2:${jewelId}:${member}`), new Uint8Array([0]), kemCiphertext, xwing);

/** Which box version a stored box is, by its length; null for neither. */
export function vaultBoxVersion(box: string): 1 | 2 | null {
  return box.length === VAULT_BOX_V1_CHARS ? 1 : box.length === VAULT_BOX_V2_CHARS ? 2 : null;
}

/**
 * Seal a card secret to a member's X-Wing key. `encapsulationRandomness` (64
 * bytes) is for test vectors only; leave it out everywhere else.
 */
export function sealVaultBoxV2(secret: Uint8Array, xwing: Uint8Array, jewelId: string, member: string,
  random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
  encapsulationRandomness?: Uint8Array): string {
  if (secret.length !== CARD_SECRET) throw new Error(`a card secret is ${CARD_SECRET} bytes`);
  const { sharedSecret, cipherText } = xwingEncapsulate(xwing, encapsulationRandomness);
  const key = hkdf(sha256, sharedSecret, undefined, info(jewelId, member, cipherText, xwing), 32);
  sharedSecret.fill(0);
  const header = new Uint8Array([BOX_V2]);
  const nonce = random(NONCE);
  const box = concat(header, cipherText, nonce, chacha20poly1305(key, nonce, header).encrypt(secret));
  key.fill(0);
  return toBase64(box);
}

/** The card secret in a version 2 box, opened with this member's X-Wing seed; null when it does not open. */
export function openVaultBoxV2(box: string, xwingSeed: Uint8Array, jewelId: string, me: string): Uint8Array | null {
  const raw = fromBase64(box);
  if (!raw || raw.length !== VAULT_BOX_V2_BYTES || raw[0] !== BOX_V2 || xwingSeed.length !== XWING_SEED_BYTES) return null;
  const at = 1 + XWING_CIPHERTEXT_BYTES;
  try {
    const kemCiphertext = raw.slice(1, at);
    const shared = xwingDecapsulate(kemCiphertext, xwingSeed);
    const key = hkdf(sha256, shared, undefined, info(jewelId, me, kemCiphertext, xwingPublicKey(xwingSeed)), 32);
    shared.fill(0);
    return chacha20poly1305(key, raw.slice(at, at + NONCE), raw.slice(0, 1)).decrypt(raw.slice(at + NONCE));
  } catch {
    return null;
  }
}
```

- [ ] **Step 6: Generate the vectors, then run the tests and see them pass**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/sdk && YAMALE_WRITE_VECTORS=1 node --experimental-strip-types --test src/pqaccount.test.ts
cd /d/Sermium/Yamale/Blockchain/clients/sdk && node --experimental-strip-types --test src/pqaccount.test.ts src/xwing.test.ts
cd /d/Sermium/Yamale/Blockchain/clients/sdk && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm test && npm run typecheck
```

Expected: the first run writes `testdata/vectors/pq-account.json` (about 25 KB) and passes; then 7/7 pass for the two files, the whole sdk suite passes, and the hand-off suite and both typechecks are clean. Check the pinned values: `grep -o '"address": "[^"]*"' /d/Sermium/Yamale/Blockchain/testdata/vectors/pq-account.json` prints `yml1l3e9pgs3mmwuwrh95fecme0s0qtn28803u30cs`, and the binding's `digest_hex` is `3339d3d1d3d46552a2ffd53844ec564fbedf90954c91dd8ae61ee2df8847f9a7`.

- [ ] **Step 7: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add clients/sdk/src/xwing.ts clients/sdk/src/pqbinding.ts clients/sdk/src/vaultbox.ts clients/sdk/src/pqaccount.test.ts testdata/vectors/pq-account.json clients/shared/account/handoff.ts
git commit -m "sdk: post-quantum step 4 primitives - one seed gives an X-Wing and an ML-DSA-65 key by HKDF, the binding of an address to both signed with secp256k1 and ML-DSA, card vault box version 2 on X-Wing, X-Wing encapsulation randomness for vectors, usableXWingKey shared with the hand-off, and testdata/vectors/pq-account.json pinning them for Go"
```

---

### Task 2: The account secret, version 2, in every format

**Files:**
- Create: `clients/sdk/src/accountsecret.ts`
- Modify: `clients/sdk/src/jewel.ts` (CRLF), `clients/wallet/src/account/deposit.ts` (LF), `clients/wallet/src/account/enrol.ts` (CRLF), `clients/shared/account/device.ts` (CRLF), `clients/shared/account/reset.ts` (LF), `clients/shared/account/handoff.ts` (CRLF), `clients/shared/account/biometric.ts` (LF)
- Test: `clients/shared/account/accountsecret.test.ts` (create)

**Interfaces:**
- Consumes: Task 1 (nothing beyond `handoff.ts` as it now stands); `wallet/src/account/seal.ts` `seal(plain, password)`, `open(...)` (length-agnostic); `protect.ts` `protect(secret, password)`; `signin.ts` `signIn(services, answer, fetch)`.
- Produces (`accountsecret.ts`): `SECRET_V1_BYTES` (32), `SECRET_V2_BYTES` (65), `SECRET_V2` (0x02); `interface AccountSecret { version: 1 | 2; key: Uint8Array; seed: Uint8Array | null }`; `class NotAnAccountSecret extends Error`; `parseSecret(secret: Uint8Array): AccountSecret`; `signingKey(secret: Uint8Array): Uint8Array` (a view; 32 bytes pass through); `secretSeed(secret: Uint8Array): Uint8Array | null`; `secretV2(key: Uint8Array, seed: Uint8Array): Uint8Array`; `sealedSecretVersion(sealedBytes: number): 1 | 2 | null`.
- Produces (`device.ts`): `createAccount(email, password, store?, newKey?, newSeed?: () => Uint8Array)` now returns a 65-byte `privateKey`; `unlockAccount` returns 32 or 65 bytes and throws `WrongPassword` for any other shape; `sealedVersion(account: StoredAccount): 1 | 2 | null`; `StoredAccount.pqBackup?: string`.
- Produces (`reset.ts`): `backUpSecret(services: Services, email: string, secret: Uint8Array, password: string, proof: { factor: string; answer: string; nonce?: string; issued?: number }, lang?: string, fetchImpl?: typeof fetch): Promise<{ ok: true; deviceHolding: Holding } | Failure>`.
- Produces (`biometric.ts`): `resealBiometrics(address: string, secret: Uint8Array): Promise<void>`.
- `jewel.ts` `signArbitrary` and `compressedPublicKey` keep their signatures and accept either secret version; `deposit.ts` `signDeposit`/`publicKeyOf`, `enrol.ts` `addressOf`, `reset.ts` `keySigned` likewise.

- [ ] **Step 1: Write the failing test**

Create `clients/shared/account/accountsecret.test.ts`:

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secp256k1 } from '@noble/curves/secp256k1';

import { parseSecret, sealedSecretVersion, secretV2, signingKey } from '../../sdk/src/accountsecret.ts';
import { addressOfPublicKey, compressedPublicKey, signArbitrary, toBase64, toBase64Url } from '../../sdk/src/jewel.ts';
import { seal } from '../../wallet/src/account/seal.ts';
import { protect, ROLE_CUSTODIAN, ROLE_RECOVERY } from '../../wallet/src/account/protect.ts';
import { adoptKey, createAccount, readAccount, resealAccount, sealedVersion, unlockAccount, WrongPassword, type KeyStore, type StoredAccount } from './device.ts';
import { handoffUrl, readHandoffRequest, receiveHandoff, sealForApp } from './handoff.ts';
import { backUpSecret, depositResetCopy, keySignedDigest, makeResetCopy, openResetCopy } from './reset.ts';
import { signIn } from './signin.ts';

function memory(): KeyStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
}
const key = () => new Uint8Array(32).fill(7);
const seed = () => new Uint8Array(32).fill(9);
const v2 = () => secretV2(key(), seed());
const address = addressOfPublicKey(compressedPublicKey(key()));
const PASSWORD = 'the long password';
const services = { custodianUrl: 'http://custodian', recoveryUrl: 'http://recovery' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

test('a secret is 32 bytes, or 65 starting with 0x02; nothing else', () => {
  assert.deepEqual(parseSecret(key()), { version: 1, key: key(), seed: null });
  const p = parseSecret(v2());
  assert.equal(p.version, 2);
  assert.deepEqual(p.key, key());
  assert.deepEqual(p.seed, seed());
  const odd = v2();
  odd[0] = 3;
  assert.throws(() => parseSecret(odd));
  assert.throws(() => parseSecret(new Uint8Array(33)));
  assert.equal(sealedSecretVersion(48), 1);
  assert.equal(sealedSecretVersion(81), 2);
  assert.equal(sealedSecretVersion(64), null);
});

test('whatever needs only the signing key takes the 32 bytes after the version byte', () => {
  assert.deepEqual(signingKey(v2()), key());
  assert.deepEqual(compressedPublicKey(v2()), compressedPublicKey(key()));
  assert.deepEqual(signArbitrary(v2(), new Uint8Array([1, 2, 3])), signArbitrary(key(), new Uint8Array([1, 2, 3])));
});

test('device seal: a new account is version 2, an old one stays version 1, and either opens', async () => {
  const store = memory();
  const { account, privateKey } = await createAccount('a@b.c', PASSWORD, store, key, seed);
  assert.deepEqual(privateKey, v2());
  assert.equal(account.address, address);
  assert.equal(sealedVersion(account), 2);
  assert.deepEqual(await unlockAccount(account, PASSWORD), v2());

  const old = memory();
  const v1 = await adoptKey(key(), 'a@b.c', PASSWORD, old);
  assert.equal(sealedVersion(v1), 1);
  assert.deepEqual(await unlockAccount(v1, PASSWORD), key());
  // Keeping a version 2 secret re-seals the same account.
  const kept = await resealAccount(v2(), PASSWORD, old);
  assert.equal(sealedVersion(kept), 2);
  assert.deepEqual(await unlockAccount(kept, PASSWORD), v2());
});

test('device seal: a sealed secret of any other shape does not open', async () => {
  const account = await adoptKey(key(), 'a@b.c', PASSWORD, memory());
  const odd = v2();
  odd[0] = 3;
  const s = await seal(odd, PASSWORD);
  const forged: StoredAccount = { ...account, sealed: {
    salt: toBase64Url(s.salt), nonce: toBase64Url(s.nonce), ciphertext: toBase64Url(s.ciphertext), time: s.time, memory: s.memory, threads: s.threads,
  } };
  await assert.rejects(unlockAccount(forged, PASSWORD), WrongPassword);
});

test('holdings: the two services\' copies open a version 2 secret whole', async () => {
  const holdings = await protect(v2(), PASSWORD);
  const byRole = new Map(holdings.map((h) => [h.role, h]));
  assert.equal(byRole.get(ROLE_CUSTODIAN)!.share.y.length, 65 + 16);
  const wire = (h: any) => ({ role: h.role, salt: toBase64(h.salt), nonce: toBase64(h.nonce), time: h.time, memory: h.memory,
    threads: h.threads, share: { x: h.share.x, y: toBase64(h.share.y) } });
  const fetchImpl = (async (url: string) => {
    const role = url.startsWith('http://custodian') ? ROLE_CUSTODIAN : ROLE_RECOVERY;
    return json({ role, address, holding: wire(byRole.get(role)) });
  }) as unknown as typeof fetch;
  const out = await signIn(services, { email: 'a@b.c', password: PASSWORD, factor: 'email', answer: '123456' }, fetchImpl);
  assert.ok(out.ok);
  assert.deepEqual(out.privateKey, v2());
  assert.equal(out.address, address);
});

test('reset copy: a version 2 secret is 65 + 16 bytes sealed, signed with the signing key, and opens whole', async () => {
  const copy = makeResetCopy(v2(), address);
  assert.equal(copy.ciphertext.length, 81);
  assert.deepEqual(openResetCopy(copy.ciphertext, copy.nonce, copy.halves.custodian!, copy.halves.recovery!, address), v2());
  const sent: any[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return json({}); }) as unknown as typeof fetch;
  assert.equal(await depositResetCopy(services, 'a@b.c', v2(), fetchImpl), true);
  for (const { url, body } of sent) {
    const role = url.startsWith('http://custodian') ? ROLE_CUSTODIAN : ROLE_RECOVERY;
    assert.equal(unb64(body.ciphertext).length, 81);
    assert.deepEqual(unb64(body.pubkey), compressedPublicKey(key()));
    const payload = new Uint8Array([...new TextEncoder().encode(role), ...unb64(body.ciphertext), ...unb64(body.nonce), ...unb64(body.half)]);
    const digest = keySignedDigest('deposit', 'a@b.c', '', unb64(body.pubkey), body.issued, payload);
    assert.ok(secp256k1.verify(unb64(body.signature), digest, unb64(body.pubkey)), 'tools/custodian verifies this signature');
  }
});

test('backing a secret up keeps the current password and sends the second step to both services', async () => {
  const sent: any[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => { sent.push({ url, body: JSON.parse(String(init.body)) }); return json({ address }); }) as unknown as typeof fetch;
  const out = await backUpSecret(services, 'a@b.c', v2(), PASSWORD, { factor: 'totp', answer: ' 123456 ' }, 'fr', fetchImpl);
  assert.ok(out.ok);
  assert.deepEqual(sent.map((s) => s.url), ['http://custodian/v1/password', 'http://recovery/v1/password',
    'http://custodian/v1/reset/deposit', 'http://recovery/v1/reset/deposit']);
  for (const s of sent.slice(0, 2)) {
    assert.equal(s.body.password, PASSWORD);
    assert.equal(s.body.current, PASSWORD);
    assert.deepEqual(s.body.proof, { factor: 'totp', answer: ' 123456 ' });
    assert.equal(unb64(s.body.holding.share.y).length, 81);
    assert.deepEqual(unb64(s.body.pubkey), compressedPublicKey(key()));
  }
  const failing = (async () => json({ error: 'down' }, 503)) as unknown as typeof fetch;
  assert.equal((await backUpSecret(services, 'a@b.c', v2(), PASSWORD, { factor: 'totp', answer: '1' }, '', failing)).ok, false);
});

test('hand-off: the key travels in either version, and anything else is dropped', () => {
  const PAY = 'https://pay.yamaletech.com';
  const account: StoredAccount = { address, email: 'a@b.c', sealed: { salt: 'c2FsdA', nonce: 'bm9uY2U', ciphertext: 'Y2lwaGVy', time: 3, memory: 65536, threads: 1 },
    createdAt: '2026-12-12T00:00:00Z', protection: 'enrolled', sponsored: false };
  const handOver = (k: Uint8Array) => {
    const session = memory();
    const req = readHandoffRequest(new URL(handoffUrl(`${PAY}/app/`, session)).search);
    if (!req || req === 'invalid') throw new Error('refused');
    return receiveHandoff('#' + sealForApp(account, req.appKey, PAY, req.state, undefined, k), PAY, session, memory());
  };
  assert.deepEqual(handOver(v2()).key, v2());
  assert.deepEqual(handOver(key()).key, key());
  const odd = v2();
  odd[0] = 3;
  const out = handOver(odd);
  assert.equal(out.outcome, 'imported');
  assert.equal(out.key, undefined);
});

test('hand-off: a copy here sealed as version 1 is replaced by a version 2 one handed over', async () => {
  const PAY = 'https://pay.yamaletech.com';
  const here = memory();
  const mine = await adoptKey(key(), 'a@b.c', PASSWORD, here);
  const elsewhere = await adoptKey(v2(), 'a@b.c', PASSWORD, memory());
  const session = memory();
  const req = readHandoffRequest(new URL(handoffUrl(`${PAY}/app/`, session)).search);
  if (!req || req === 'invalid') throw new Error('refused');
  const out = receiveHandoff('#' + sealForApp(elsewhere, req.appKey, PAY, req.state), PAY, session, here);
  assert.equal(out.outcome, 'imported');
  const now = readAccount(here)!;
  assert.equal(sealedVersion(now), 2);
  assert.deepEqual(now.sealed, elsewhere.sealed);
  assert.equal(now.createdAt, mine.createdAt, 'the rest of this app\'s copy stays');
  assert.deepEqual(await unlockAccount(now, PASSWORD), v2());
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `cd /d/Sermium/Yamale/Blockchain/clients/traceability && node --experimental-strip-types --test ../shared/account/accountsecret.test.ts`
Expected: FAIL, `ERR_MODULE_NOT_FOUND` for `clients/sdk/src/accountsecret.ts`.

- [ ] **Step 3: Create `clients/sdk/src/accountsecret.ts`**

```ts
/**
 * The account secret: what every format that carries an account holds
 * (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md, section 2).
 *
 *   version 1: the bare secp256k1 private key (32 bytes);
 *   version 2: 0x02 || secp256k1 private key (32) || post-quantum seed (32), 65 bytes.
 *
 * Any other length, or 65 bytes not starting with 0x02, is refused. A function
 * that needs only the signing key takes the 32 bytes after the version byte
 * (signingKey), so code that signs keeps working whichever version it holds.
 */

export const SECRET_V1_BYTES = 32;
export const SECRET_V2_BYTES = 65;
export const SECRET_V2 = 0x02;
/** A secret sealed by ChaCha20-Poly1305 or XChaCha20-Poly1305 grows by the 16-byte tag. */
const TAG = 16;

export interface AccountSecret {
  version: 1 | 2;
  /** The secp256k1 private key: a view into the secret, not a copy. */
  key: Uint8Array;
  /** The post-quantum seed (version 2), a view into the secret; null in version 1. */
  seed: Uint8Array | null;
}

export class NotAnAccountSecret extends Error {
  constructor(length: number) {
    super(`an account secret is 32 bytes, or 65 bytes starting with 0x02; got ${length}`);
    this.name = 'NotAnAccountSecret';
  }
}

export function parseSecret(secret: Uint8Array): AccountSecret {
  if (secret.length === SECRET_V1_BYTES) return { version: 1, key: secret, seed: null };
  if (secret.length === SECRET_V2_BYTES && secret[0] === SECRET_V2) {
    return { version: 2, key: secret.subarray(1, 33), seed: secret.subarray(33, 65) };
  }
  throw new NotAnAccountSecret(secret.length);
}

/** The 32-byte signing key inside either version, as a view: zeroing the secret zeroes it too. */
export function signingKey(secret: Uint8Array): Uint8Array {
  return parseSecret(secret).key;
}

/** The post-quantum seed, or null for a version 1 secret. */
export function secretSeed(secret: Uint8Array): Uint8Array | null {
  return parseSecret(secret).seed;
}

/** A version 2 secret from a signing key and a seed, as a new array. */
export function secretV2(key: Uint8Array, seed: Uint8Array): Uint8Array {
  if (key.length !== 32 || seed.length !== 32) throw new Error('a version 2 secret is a 32-byte key and a 32-byte seed');
  const out = new Uint8Array(SECRET_V2_BYTES);
  out[0] = SECRET_V2;
  out.set(key, 1);
  out.set(seed, 33);
  return out;
}

/** Which version a sealed secret holds, from the sealed length alone (secret + 16-byte tag); null for neither. */
export function sealedSecretVersion(sealedBytes: number): 1 | 2 | null {
  return sealedBytes === SECRET_V1_BYTES + TAG ? 1 : sealedBytes === SECRET_V2_BYTES + TAG ? 2 : null;
}
```

- [ ] **Step 4: Sign with the signing key wherever a key signs**

`clients/sdk/src/jewel.ts` (CRLF):

Edit 1. Replace:

```ts
import type { EncodeObject } from './signing.ts';
```

with:

```ts
import type { EncodeObject } from './signing.ts';
import { signingKey } from './accountsecret.ts';
```

Edit 2. Replace:

```ts
/** A Cosmos secp256k1 signature: SHA-256 of the message, low-S, r‖s. */
export function signArbitrary(privateKey: Uint8Array, message: Uint8Array): Uint8Array {
  return secp256k1.sign(sha256(message), privateKey, { lowS: true }).toCompactRawBytes();
}
```

with:

```ts
/**
 * A Cosmos secp256k1 signature: SHA-256 of the message, low-S, r‖s.
 * `privateKey` is a 32-byte key or an account secret of either version
 * (accountsecret.ts): only its signing key is used.
 */
export function signArbitrary(privateKey: Uint8Array, message: Uint8Array): Uint8Array {
  return secp256k1.sign(sha256(message), signingKey(privateKey), { lowS: true }).toCompactRawBytes();
}
```

Edit 3. Replace:

```ts
export function compressedPublicKey(privateKey: Uint8Array): Uint8Array {
  return secp256k1.getPublicKey(privateKey, true);
}
```

with:

```ts
/** The compressed public key of a 32-byte key, or of an account secret's signing key. */
export function compressedPublicKey(privateKey: Uint8Array): Uint8Array {
  return secp256k1.getPublicKey(signingKey(privateKey), true);
}
```

`clients/wallet/src/account/deposit.ts` (LF):

Edit 1. Replace:

```ts
import type { Share } from './shamir.ts';
```

with:

```ts
import type { Share } from './shamir.ts';
import { signingKey } from '../../../sdk/src/accountsecret.ts';
```

Edit 2. Replace:

```ts
  const { pubkey } = await Secp256k1.makeKeypair(privateKey);
  const compressed = Secp256k1.compressPubkey(pubkey);
  const digest = depositDigest(email, role, compressed, holding);
  const signature = await Secp256k1.createSignature(digest, privateKey);
```

with:

```ts
  // An account secret of either version signs with its secp256k1 key alone.
  const key = signingKey(privateKey);
  const { pubkey } = await Secp256k1.makeKeypair(key);
  const compressed = Secp256k1.compressPubkey(pubkey);
  const digest = depositDigest(email, role, compressed, holding);
  const signature = await Secp256k1.createSignature(digest, key);
```

Edit 3. Replace:

```ts
export async function publicKeyOf(privateKey: Uint8Array): Promise<Uint8Array> {
  const { pubkey } = await Secp256k1.makeKeypair(privateKey);
```

with:

```ts
export async function publicKeyOf(privateKey: Uint8Array): Promise<Uint8Array> {
  const { pubkey } = await Secp256k1.makeKeypair(signingKey(privateKey));
```

`clients/wallet/src/account/enrol.ts` (CRLF):

Edit 1. Replace:

```ts
import { publicKeyOf, signDeposit, type Holding } from './deposit.ts';
```

with:

```ts
import { publicKeyOf, signDeposit, type Holding } from './deposit.ts';
import { signingKey } from '../../../sdk/src/accountsecret.ts';
```

Edit 2. Replace:

```ts
export async function addressOf(privateKey: Uint8Array, prefix = 'yml'): Promise<string> {
  const { pubkey } = await Secp256k1.makeKeypair(privateKey);
```

with:

```ts
export async function addressOf(privateKey: Uint8Array, prefix = 'yml'): Promise<string> {
  const { pubkey } = await Secp256k1.makeKeypair(signingKey(privateKey));
```

- [ ] **Step 5: The device seal, the reset copy, the hand-off and the biometric copy**

`clients/shared/account/device.ts` (CRLF; `fromBase64Url` is already imported there from `../../sdk/src/jewel.ts`):

Edit 1. Replace:

```ts
import { open, seal, WrongSeal, type Sealed } from '../../wallet/src/account/seal.ts';
```

with:

```ts
import { open, seal, WrongSeal, type Sealed } from '../../wallet/src/account/seal.ts';
import { parseSecret, sealedSecretVersion, secretV2 } from '../../sdk/src/accountsecret.ts';
```

Edit 2. Replace:

```ts
  /** Whether this device has left a reset copy of the key with both services (reset.ts). */
  resetCopy?: boolean;
}
```

with:

```ts
  /** Whether this device has left a reset copy of the key with both services (reset.ts). */
  resetCopy?: boolean;
  /**
   * The binding (SHA-256 of its message, hex; sdk pqbinding.ts) whose seed both
   * account services already hold, so a later open does not back it up a second
   * time (pqfirstopen.ts). Absent until the first back-up.
   */
  pqBackup?: string;
}
```

Edit 3. Replace:

```ts
export async function createAccount(email: string, password: string, store: KeyStore = browserStore(),
  newKey: () => Uint8Array = () => secp256k1.utils.randomPrivateKey()): Promise<{ account: StoredAccount; privateKey: Uint8Array }> {
  if (readAccount(store)) throw new Error(ACCOUNT_EXISTS);
  if (password.length < MIN_PASSWORD) throw new Error(`a password needs at least ${MIN_PASSWORD} characters`);
  const privateKey = newKey();
  return { account: await adoptKey(privateKey, email, password, store), privateKey };
}
```

with:

```ts
/**
 * A new account. Its `privateKey` is the account secret, version 2
 * (sdk/src/accountsecret.ts): the secp256k1 key and a post-quantum seed made
 * together, so a new account never needs the first open's upgrade.
 */
export async function createAccount(email: string, password: string, store: KeyStore = browserStore(),
  newKey: () => Uint8Array = () => secp256k1.utils.randomPrivateKey(),
  newSeed: () => Uint8Array = () => crypto.getRandomValues(new Uint8Array(32))): Promise<{ account: StoredAccount; privateKey: Uint8Array }> {
  if (readAccount(store)) throw new Error(ACCOUNT_EXISTS);
  if (password.length < MIN_PASSWORD) throw new Error(`a password needs at least ${MIN_PASSWORD} characters`);
  const key = newKey();
  const seed = newSeed();
  const privateKey = secretV2(key, seed);
  key.fill(0);
  seed.fill(0);
  return { account: await adoptKey(privateKey, email, password, store), privateKey };
}
```

Edit 4. Replace:

```ts
  if (addressOfPublicKey(compressedPublicKey(key)) !== account.address) {
    key.fill(0);
    throw new WrongPassword();
  }
  return key;
}
```

with:

```ts
  // Version 1 (the bare key) or version 2 (the key and its seed); any other
  // shape is not this account, whatever opened it.
  try {
    parseSecret(key);
  } catch {
    key.fill(0);
    throw new WrongPassword();
  }
  if (addressOfPublicKey(compressedPublicKey(key)) !== account.address) {
    key.fill(0);
    throw new WrongPassword();
  }
  return key;
}

/**
 * Which version of the account secret this copy holds, read from the sealed
 * length without the password: 1 (48 bytes sealed), 2 (81), null for neither.
 */
export function sealedVersion(account: StoredAccount): 1 | 2 | null {
  try {
    return sealedSecretVersion(fromBase64Url(account.sealed.ciphertext).length);
  } catch {
    return null;
  }
}
```

`clients/shared/account/reset.ts` (LF):

Edit 1. Replace:

```ts
import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
```

with:

```ts
import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
import { signingKey } from '../../sdk/src/accountsecret.ts';
```

Edit 2. Replace:

```ts
  const sig = await Secp256k1.createSignature(keySignedDigest(purpose, email, id, pubkey, issued, payload), key);
```

with:

```ts
  const sig = await Secp256k1.createSignature(keySignedDigest(purpose, email, id, pubkey, issued, payload), signingKey(key));
```

Edit 3. Replace:

```ts
/** Change a known password, with the second step. */
```

with:

```ts
/**
 * Leave the account secret as it is now (version 2 once it holds its
 * post-quantum seed) at both services, keeping the current password: new
 * holdings through the same /v1/password a change uses, with the same second
 * step, then a fresh reset copy. The first open of post-quantum step 4 backs
 * the seed up this way (pqfirstopen.ts). The custodian sends its usual notice
 * that the password was replaced, though it is the same one.
 */
export async function backUpSecret(services: Services, email: string, secret: Uint8Array, password: string,
  proof: { factor: string; answer: string; nonce?: string; issued?: number }, lang = '',
  fetchImpl: typeof fetch = fetch): Promise<{ ok: true; deviceHolding: Holding } | Failure> {
  const out = await replacePassword(services, email, secret, password, { current: password, proof }, lang, fetchImpl);
  if (!out.ok) return out;
  if (!(await depositResetCopy(services, email, secret, fetchImpl))) {
    return { ok: false, status: 503, error: 'a service did not take the reset copy' };
  }
  return out;
}

/** Change a known password, with the second step. */
```

`clients/shared/account/handoff.ts` (CRLF):

Edit 1. Replace:

```ts
import { readAccount, writeImportedAccount, type KeyStore, type StoredAccount } from './device.ts';
```

with:

```ts
import { readAccount, sealedVersion, updateAccount, writeImportedAccount, type KeyStore, type StoredAccount } from './device.ts';
```

Edit 2. Replace:

```ts
const defaultRandom = (n: number) => crypto.getRandomValues(new Uint8Array(n));
```

with:

```ts
const defaultRandom = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** Whether an opened account secret, of either version (accountsecret.ts), is this address's. */
function secretOpens(secret: Uint8Array, address: string): boolean {
  try {
    return addressOfPublicKey(compressedPublicKey(secret)) === address;
  } catch {
    return false;
  }
}
```

Edit 3. Replace:

```ts
    if (parsed.key) {
      // Used only if it is the account's own key.
      const k = fromHex(parsed.key);
      if (k.length === 32 && addressOfPublicKey(compressedPublicKey(k)) === account.address) key = k;
      else k.fill(0);
    }
```

with:

```ts
    if (parsed.key) {
      // Used only if it is the account's own secret: the bare key (version 1)
      // or the key and its post-quantum seed (version 2).
      const k = fromHex(parsed.key);
      if (secretOpens(k, account.address)) key = k;
      else k.fill(0);
    }
```

Edit 4. Replace:

```ts
  const here = readAccount(store);
  if (here) {
    if (here.address === account.address) return { outcome: 'imported', account, ...(key ? { key } : {}) };
```

with:

```ts
  const here = readAccount(store);
  if (here) {
    if (here.address === account.address) {
      // This app holds the account sealed as version 1 and is handed it as
      // version 2: the seed comes along, so the copy here is replaced by the
      // newer one. Its flags (protection, sponsorship) stay this app's own.
      if (sealedVersion(here) === 1 && sealedVersion(account) === 2) updateAccount({ sealed: account.sealed }, store);
      return { outcome: 'imported', account, ...(key ? { key } : {}) };
    }
```

`clients/shared/account/biometric.ts` (LF):

Edit 1. Replace:

```ts
  if (addressOfPublicKey(compressedPublicKey(key)) !== address) { key.fill(0); return null; }
  return key;
}
```

with:

```ts
  let ours = false;
  try { ours = addressOfPublicKey(compressedPublicKey(key)) === address; } catch { ours = false; }
  if (!ours) { key.fill(0); return null; }
  return key;
}

/**
 * After the account secret on this device became version 2 (pqfirstopen.ts,
 * "keep"): the biometric copy is sealed again with it, or it would keep opening
 * the version 1 secret. A 'device' copy is sealed again at once, with the
 * browser key it already has. A 'prf' copy cannot be without the finger or the
 * face, so biometrics are turned off instead; the person turns them on again
 * from the settings, which seals the version 2 secret.
 */
export async function resealBiometrics(address: string, secret: Uint8Array): Promise<void> {
  const s = saved();
  if (!s || s.address !== address) return;
  if (s.mode !== 'device') { await disableBiometrics(); return; }
  try {
    const browserKey = await idbDo<CryptoKey | undefined>('readonly', (st) => st.get(address) as IDBRequest<CryptoKey | undefined>);
    if (!browserKey) { await disableBiometrics(); return; }
    const nonce = random(12);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, browserKey, secret as Uint8Array<ArrayBuffer>));
    localStorage.setItem(STORE, JSON.stringify({ ...s, nonce: toBase64Url(nonce), sealed: toBase64Url(sealed) }));
  } catch {
    await disableBiometrics();
  }
}
```

- [ ] **Step 6: Run the tests and see them pass**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/traceability && node --experimental-strip-types --test ../shared/account/accountsecret.test.ts
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/wallet && node --experimental-strip-types --test src/account/*.test.ts
cd /d/Sermium/Yamale/Blockchain/clients/sdk && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/app && npm test && npm run typecheck
```

Expected: `accountsecret.test.ts` 9/9 pass; every suite passes and every typecheck is clean (traceability's suite includes every `shared/account/*.test.ts`).

- [ ] **Step 7: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add clients/sdk/src/accountsecret.ts clients/sdk/src/jewel.ts clients/wallet/src/account/deposit.ts clients/wallet/src/account/enrol.ts clients/shared/account/device.ts clients/shared/account/reset.ts clients/shared/account/handoff.ts clients/shared/account/biometric.ts clients/shared/account/accountsecret.test.ts
git commit -m "accounts: the account secret version 2 (0x02, key, seed) in the device seal, the holdings, the reset copy, the hand-off and the biometric copy - new accounts are made with their seed, every signer takes the 32-byte signing key from either version, a handed version 2 copy replaces a local version 1 one, and backUpSecret re-deposits a secret under the current password"
```

---

### Task 3: The custodian takes a version 2 reset copy

**Files:**
- Modify: `tools/custodian/reset.go:776-779` (LF)
- Test: `tools/custodian/reset_test.go` (LF)

**Interfaces:**
- Consumes (existing test helpers in `reset_test.go`): `newResetPair(t) *resetPair` (fields `custodian`, `recovery *service`, `key *secp256k1.PrivateKey`), `call(t, h, path, body, into) (int, map[string]any)`, `signKey(t, key, purpose, email, id string, issued int64, payload []byte) []byte`, `resetMail`; `Store.Get(index)`, `Store.ResetCopyOf(Account) (ResetCopy, bool, error)`.
- Produces: `handleResetDeposit` accepts a 48- or 81-byte `ciphertext`. No signature changes. Holdings carry no size check (shares of any equal length), so nothing else in the custodian changes.

- [ ] **Step 1: Write the failing test**

In `tools/custodian/reset_test.go`, add a test before `TestAnAuthenticatorAccountNeedsItsCodeToo`:

Edit 1. Replace:

```go
func TestAnAuthenticatorAccountNeedsItsCodeToo(t *testing.T) {
```

with:

```go
// A reset copy holds the account secret sealed: 48 bytes for the bare key,
// 81 for the key and its post-quantum seed. Nothing else is taken.
func TestAResetCopyHoldsEitherVersionOfTheSecret(t *testing.T) {
	p := newResetPair(t)
	deposit := func(size int) int {
		ct, nonce, half := make([]byte, size), make([]byte, 12), make([]byte, 32)
		ct[0] = byte(size)
		issued := p.custodian.clock.Unix()
		payload := append(append(append([]byte(recovery.RoleCustodian), ct...), nonce...), half...)
		status, _ := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", resetDepositRequest{
			Email: resetMail, Ciphertext: ct, Nonce: nonce, Half: half,
			keySigned: keySigned{PubKey: p.key.PubKey().SerializeCompressed(), Issued: issued,
				Signature: signKey(t, p.key, "deposit", resetMail, "", issued, payload)},
		}, nil)
		return status
	}
	require.Equal(t, http.StatusOK, deposit(48))
	require.Equal(t, http.StatusOK, deposit(81))
	account, err := p.custodian.server.store.Get(p.custodian.server.index.Of(resetMail))
	require.NoError(t, err)
	got, ok, err := p.custodian.server.store.ResetCopyOf(account)
	require.NoError(t, err)
	require.True(t, ok)
	require.Len(t, got.Ciphertext, 81, "the newer copy replaced the older")
	for _, size := range []int{32, 49, 65, 80, 82} {
		require.Equal(t, http.StatusBadRequest, deposit(size), "size %d", size)
	}
}

func TestAnAuthenticatorAccountNeedsItsCodeToo(t *testing.T) {
```

- [ ] **Step 2: Run it and see it fail**

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/custodian/ -run TestAResetCopyHoldsEitherVersionOfTheSecret`
Expected: FAIL, `expected: 200, actual: 400` on `deposit(81)`.

- [ ] **Step 3: Widen the check**

In `tools/custodian/reset.go`:

Edit 1. Replace:

```go
	if len(req.Ciphertext) != 48 || len(req.Nonce) != 12 || len(req.Half) != 32 {
		refuse(w, http.StatusBadRequest, "a reset copy is a 48-byte sealed key, a 12-byte nonce and a 32-byte half")
		return
	}
```

with:

```go
	// The sealed account secret: version 1 is the 32-byte key, version 2 the
	// 65-byte key and post-quantum seed (clients/sdk/src/accountsecret.ts),
	// each with a 16-byte tag. The service never opens it.
	if (len(req.Ciphertext) != 48 && len(req.Ciphertext) != 81) || len(req.Nonce) != 12 || len(req.Half) != 32 {
		refuse(w, http.StatusBadRequest, "a reset copy is a 48- or 81-byte sealed account secret, a 12-byte nonce and a 32-byte half")
		return
	}
```

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/custodian/ && go vet ./tools/custodian/`
Expected: `ok  yamale/blockchain/tools/custodian`. (Checked in a scratch copy of the module: the reset tests pass in about 9 s.)

- [ ] **Step 5: Write the failing test for the notice's wording (owner's decision, 2026-12-12)**

The first open backs up an enrolled account's seed through `/v1/password`
with the same password (Task 6, `backUpSecret`), and that route emails
"your password was changed". The owner chose to reword that one notice so it
is true for both a password change and a backup. There is deliberately no
request flag to pick the wording or skip the email, so a real password change
always alerts the owner. The reset wording (`reset == true`) stays as it is.

In `tools/custodian/reset_test.go`, add after `TestAResetCopyHoldsEitherVersionOfTheSecret`:

```go
// The notice /v1/password sends covers both a new password and a backup of
// the account secret under the same password (the post-quantum seed), so it
// says either; a reset keeps its own wording.
func TestThePasswordNoticeAlsoCoversABackup(t *testing.T) {
	at := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	subject, body := passwordChangedEmail("en", at, false)
	require.Equal(t, "Your Yamale password or account backup was updated", subject)
	require.Contains(t, body, "The password or the backup of your Yamale account was updated on 2026-12-12 10:00 UTC.")
	require.Contains(t, body, "If this was not you, contact the platform at once: it can freeze the account.")
	subject, body = passwordChangedEmail("fr", at, false)
	require.Equal(t, "Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour", subject)
	require.Contains(t, body, "Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour le 2026-12-12 10:00 UTC.")
	require.Contains(t, body, "Si ce n'est pas vous, contactez la plateforme sans attendre : elle peut geler le compte.")
	subject, _ = passwordChangedEmail("en", at, true)
	require.Equal(t, "Your Yamale password was reset", subject)
	subject, _ = passwordChangedEmail("fr", at, true)
	require.Equal(t, "Le mot de passe de votre compte Yamale a été réinitialisé", subject)
}
```

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/custodian/ -run TestThePasswordNoticeAlsoCoversABackup`
Expected: FAIL, the English subject is still `Your Yamale password was changed`.

- [ ] **Step 6: Reword the notice**

In `tools/custodian/reset.go`, replace the whole of `passwordChangedEmail`:

```go
func passwordChangedEmail(lang string, at time.Time, reset bool) (string, string) {
	when := at.UTC().Format("2006-01-02 15:04") + " UTC"
	how := "changed"
	if reset {
		how = "reset"
	}
	if strings.HasPrefix(lang, "fr") {
		how = "modifié"
		if reset {
			how = "réinitialisé"
		}
		return "Le mot de passe de votre compte Yamale a été " + how,
			"Le mot de passe de votre compte Yamale a été " + how + " le " + when + ".\n\n" +
				"Si ce n'est pas vous, contactez la plateforme sans attendre : elle peut geler le compte.\n"
	}
	return "Your Yamale password was " + how,
		"The password of your Yamale account was " + how + " on " + when + ".\n\n" +
			"If this was not you, contact the platform at once: it can freeze the account.\n"
}
```

with:

```go
// passwordChangedEmail is the notice /v1/password sends. Outside a reset the
// same call also backs up the account secret under the unchanged password (the
// first open's post-quantum seed), so the notice names both; no request field
// chooses the wording or skips it, so a real password change always alerts.
func passwordChangedEmail(lang string, at time.Time, reset bool) (string, string) {
	when := at.UTC().Format("2006-01-02 15:04") + " UTC"
	if strings.HasPrefix(lang, "fr") {
		if reset {
			return "Le mot de passe de votre compte Yamale a été réinitialisé",
				"Le mot de passe de votre compte Yamale a été réinitialisé le " + when + ".\n\n" +
					"Si ce n'est pas vous, contactez la plateforme sans attendre : elle peut geler le compte.\n"
		}
		return "Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour",
			"Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour le " + when + ".\n\n" +
				"Si ce n'est pas vous, contactez la plateforme sans attendre : elle peut geler le compte.\n"
	}
	if reset {
		return "Your Yamale password was reset",
			"The password of your Yamale account was reset on " + when + ".\n\n" +
				"If this was not you, contact the platform at once: it can freeze the account.\n"
	}
	return "Your Yamale password or account backup was updated",
		"The password or the backup of your Yamale account was updated on " + when + ".\n\n" +
			"If this was not you, contact the platform at once: it can freeze the account.\n"
}
```

- [ ] **Step 7: Run the tests and see them pass**

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/custodian/ && go vet ./tools/custodian/`
Expected: `ok  yamale/blockchain/tools/custodian`. If an existing test pinned the old "was changed" wording, update that assertion to the new wording and name it in the report.

- [ ] **Step 8: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add tools/custodian/reset.go tools/custodian/reset_test.go
git commit -m "custodian: a reset copy is a 48- or 81-byte sealed account secret, so an account secret version 2 (key and post-quantum seed) can be left for a password reset; the /v1/password notice says the password or the account backup was updated, true for both"
```

---

### Task 4: The traceability API keeps the bindings

**Files:**
- Create: `tools/traceabilityapi/pqbinding.go` (LF)
- Modify: `tools/traceabilityapi/main.go` (CRLF): `pqMu` in `server`, three routes
- Test: `tools/traceabilityapi/pqbinding_test.go` (create, LF)

**Interfaces:**
- Consumes (existing): `validAddress(a string) bool`, `strictDecode(body []byte, v any) error`, `writeAtomically(path string, data []byte) error`, `readFailed(w, err, tooBig string)`, `refuse(w, status int, msg string)`, `serverFault(w, err)`, `writeJSON(w, status int, v any)`, `(*server).signer(r, purpose string, subject func(string) string) (string, error)`, `types.VerifySecp256k1(pubKey, msg, sig []byte) (sdk.AccAddress, bool)`; test helpers `testServer`, `testKey`, `addrOf`, `sign`, `request`, `serve`, `hashHex`, `testNow`, `secp256k1PrivKey`; Task 1's `testdata/vectors/pq-account.json`.
- Produces: `type pqBinding struct` with `message() []byte`, `digest() string`, `check() error`; `errPqUnsigned`; `type pqRecord struct` with `live(now time.Time) bool`; `(*server).pqPath`, `loadPq`, `savePq`; handlers `handlePqRead`, `handlePqClaim`, `handlePqActivate`; routes `GET /v1/pq/binding/{address}`, `POST /v1/pq/binding`, `POST /v1/pq/binding/{address}/activate`.

- [ ] **Step 1: Write the failing test**

Create `tools/traceabilityapi/pqbinding_test.go`:

```go
package main

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// testBinding binds filler keys of the right sizes to k's address, signed by
// k as the apps sign. The ML-DSA-65 signature is filler: this server does not
// check it.
func testBinding(t *testing.T, k *secp256k1PrivKey, fill byte) pqBinding {
	t.Helper()
	b := pqBinding{
		Address:      addrOf(k),
		Secp256k1Key: k.PubKey().Bytes(),
		XWingKey:     bytesOf(pqXWingKeyBytes, fill),
		MLDSA65Key:   bytesOf(pqMLDSAKeyBytes, fill+1),
		MLDSA65Sig:   bytesOf(pqMLDSASignatureBytes, fill+2),
	}
	sig, err := k.Sign(b.message())
	require.NoError(t, err)
	b.Secp256k1Sig = sig
	return b
}

func bytesOf(n int, fill byte) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = fill
	}
	return out
}

func claimPq(s *server, b pqBinding) int {
	body, _ := json.Marshal(b)
	return serve(s, request(http.MethodPost, "/v1/pq/binding", body)).Code
}

func readPq(t *testing.T, s *server, address string) (int, pqView) {
	t.Helper()
	w := serve(s, request(http.MethodGet, "/v1/pq/binding/"+address, nil))
	var v pqView
	if w.Code == http.StatusOK {
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &v))
	}
	return w.Code, v
}

func activatePq(t *testing.T, s *server, k *secp256k1PrivKey, address, digest string) int {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"digest": digest})
	r := sign(t, request(http.MethodPost, "/v1/pq/binding/"+address+"/activate", body), k, "pq-activate", address+"."+digest, s.now().Unix())
	return serve(s, r).Code
}

// A clock the test moves.
func movingClock(s *server) func(time.Duration) {
	now := testNow
	s.now = func() time.Time { return now }
	return func(d time.Duration) { now = now.Add(d) }
}

func TestAClaimIsPendingThenActiveForGood(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k := testKey("pq-owner")
	b := testBinding(t, k, 1)

	code, _ := readPq(t, s, b.Address)
	require.Equal(t, http.StatusNotFound, code)
	require.Equal(t, http.StatusOK, claimPq(s, b))
	code, v := readPq(t, s, b.Address)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, pqStatePending, v.State)
	require.Equal(t, testNow.Add(7*24*time.Hour).Unix(), v.ExpiresAt)
	require.Equal(t, b, v.Binding)

	// Claimed again, the same keys renew the claim.
	advance(3 * 24 * time.Hour)
	require.Equal(t, http.StatusOK, claimPq(s, b))
	_, v = readPq(t, s, b.Address)
	require.Equal(t, testNow.Add(10*24*time.Hour).Unix(), v.ExpiresAt)

	require.Equal(t, http.StatusOK, activatePq(t, s, k, b.Address, b.digest()))
	_, v = readPq(t, s, b.Address)
	require.Equal(t, pqStateActive, v.State)
	require.Zero(t, v.ExpiresAt)

	// Active is permanent: a year on it is still there, and other keys are refused.
	advance(365 * 24 * time.Hour)
	code, _ = readPq(t, s, b.Address)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, http.StatusConflict, claimPq(s, testBinding(t, k, 9)))
	require.Equal(t, http.StatusOK, claimPq(s, b), "the same keys are simply answered")
	require.Equal(t, http.StatusOK, activatePq(t, s, k, b.Address, b.digest()))
}

func TestADifferentClaimWaitsForTheFirstToLapse(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k := testKey("pq-two-devices")
	first, second := testBinding(t, k, 1), testBinding(t, k, 2)
	require.Equal(t, http.StatusOK, claimPq(s, first))
	require.Equal(t, http.StatusConflict, claimPq(s, second))
	require.Equal(t, http.StatusConflict, activatePq(t, s, k, first.Address, second.digest()))

	advance(7*24*time.Hour + time.Second)
	code, _ := readPq(t, s, first.Address)
	require.Equal(t, http.StatusNotFound, code, "an expired claim is as if nothing were bound")
	require.Equal(t, http.StatusNotFound, activatePq(t, s, k, first.Address, first.digest()))
	require.Equal(t, http.StatusOK, claimPq(s, second))
	_, v := readPq(t, s, second.Address)
	require.Equal(t, second.digest(), v.Binding.digest())
}

func TestOnlyTheAddressClaimsAndActivates(t *testing.T) {
	s := testServer(t)
	k, other := testKey("pq-owner"), testKey("pq-stranger")
	b := testBinding(t, k, 1)

	// Another key, presented for this address.
	forged := testBinding(t, other, 1)
	forged.Address = b.Address
	require.Equal(t, http.StatusUnauthorized, claimPq(s, forged))
	// The right key, but its signature over other keys.
	swapped := b
	swapped.XWingKey = bytesOf(pqXWingKeyBytes, 7)
	require.Equal(t, http.StatusUnauthorized, claimPq(s, swapped))

	require.Equal(t, http.StatusOK, claimPq(s, b))
	require.Equal(t, http.StatusForbidden, activatePq(t, s, other, b.Address, b.digest()))
	// A signature over another digest does not activate this one.
	body, _ := json.Marshal(map[string]string{"digest": b.digest()})
	r := sign(t, request(http.MethodPost, "/v1/pq/binding/"+b.Address+"/activate", body), k, "pq-activate", b.Address+"."+hashHex([]byte("x")), testNow.Unix())
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
}

func TestAMalformedBindingIsRefused(t *testing.T) {
	s := testServer(t)
	k := testKey("pq-owner")
	good := testBinding(t, k, 1)
	for name, change := range map[string]func(*pqBinding){
		"short X-Wing key":          func(b *pqBinding) { b.XWingKey = b.XWingKey[:1215] },
		"short ML-DSA key":          func(b *pqBinding) { b.MLDSA65Key = b.MLDSA65Key[:1951] },
		"short ML-DSA signature":    func(b *pqBinding) { b.MLDSA65Sig = b.MLDSA65Sig[:3308] },
		"short secp256k1 signature": func(b *pqBinding) { b.Secp256k1Sig = b.Secp256k1Sig[:63] },
		"not an address":            func(b *pqBinding) { b.Address = "cosmos1xyz" },
	} {
		b := good
		change(&b)
		require.Equal(t, http.StatusBadRequest, claimPq(s, b), name)
	}
	require.Equal(t, http.StatusBadRequest, serve(s, request(http.MethodPost, "/v1/pq/binding", []byte(`{"address":"x","extra":1}`))).Code)
	code, _ := readPq(t, s, "not-an-address")
	require.Equal(t, http.StatusBadRequest, code)
	require.Equal(t, http.StatusBadRequest, activatePq(t, s, k, good.Address, "ABC"))
}

// The binding the TypeScript SDK signs (clients/sdk/src/pqaccount.test.ts
// writes testdata/vectors/pq-account.json) is the binding this server reads.
func TestTheSDKBindingVectorsVerifyHere(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/vectors/pq-account.json")
	require.NoError(t, err)
	var file struct {
		Binding []struct {
			Address    string    `json:"address"`
			MessageHex string    `json:"message_hex"`
			DigestHex  string    `json:"digest_hex"`
			Binding    pqBinding `json:"binding"`
		} `json:"binding"`
	}
	require.NoError(t, json.Unmarshal(raw, &file))
	require.NotEmpty(t, file.Binding)
	for _, v := range file.Binding {
		require.Equal(t, v.Address, v.Binding.Address)
		require.Equal(t, v.MessageHex, hex.EncodeToString(v.Binding.message()))
		require.Equal(t, v.DigestHex, v.Binding.digest())
		require.NoError(t, v.Binding.check())
		s := testServer(t)
		require.Equal(t, http.StatusOK, claimPq(s, v.Binding))
	}
}
```

- [ ] **Step 2: Run it and see it fail**

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/traceabilityapi/ -run 'Pq|AClaim|ADifferentClaim|OnlyTheAddress|AMalformedBinding|SDKBinding'`
Expected: FAIL to build, `undefined: pqBinding`.

- [ ] **Step 3: Create `tools/traceabilityapi/pqbinding.go`**

```go
package main

// Post-quantum bindings: which X-Wing and ML-DSA-65 keys an address has bound
// to itself (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
// section 3). The app that first gives an account its post-quantum seed claims
// the binding; the claim is pending for seven days, and becomes permanent once
// the app has left the seed with both account services and activates it.
//
//	GET  /v1/pq/binding/{address}           public: {binding, state, expires_at}; 404 for none or an expired claim
//	POST /v1/pq/binding                     the binding, signed by its own keys; 409 while a different one is live
//	POST /v1/pq/binding/{address}/activate  {"digest"}, signed (pq-activate) over "<address>.<digest>"
//
// The binding message, shared with clients/sdk/src/pqbinding.ts and pinned by
// testdata/vectors/pq-account.json:
//
//	"yamale/pq-binding/v1" || 0x00 || address || 0x00 || X-Wing key (1216) || ML-DSA-65 key (1952)
//
// The secp256k1 signature over it is checked here, as Cosmos signs (SHA-256,
// low-S, r‖s), so only the address's own key can claim. The ML-DSA-65
// signature is stored and served, and checked by every app before it seals
// to the X-Wing key: this server takes no post-quantum dependency.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/cosmos/cosmos-sdk/types/bech32"

	"yamale/blockchain/x/jewel/types"
)

const (
	pqBindingDomain       = "yamale/pq-binding/v1"
	pqXWingKeyBytes       = 1216
	pqMLDSAKeyBytes       = 1952
	pqMLDSASignatureBytes = 3309
	pqPendingFor          = 7 * 24 * time.Hour
	pqStatePending        = "pending"
	pqStateActive         = "active"
)

var pqDigestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// pqBinding is the binding as the apps send it: every key and signature in
// standard base64, which is how encoding/json reads and writes []byte.
type pqBinding struct {
	Address      string `json:"address"`
	Secp256k1Key []byte `json:"secp256k1_public_key"`
	XWingKey     []byte `json:"xwing_public_key"`
	MLDSA65Key   []byte `json:"mldsa65_public_key"`
	Secp256k1Sig []byte `json:"secp256k1_signature"`
	MLDSA65Sig   []byte `json:"mldsa65_signature"`
}

func (b pqBinding) message() []byte {
	m := make([]byte, 0, len(pqBindingDomain)+2+len(b.Address)+len(b.XWingKey)+len(b.MLDSA65Key))
	m = append(m, pqBindingDomain...)
	m = append(m, 0)
	m = append(m, b.Address...)
	m = append(m, 0)
	m = append(m, b.XWingKey...)
	return append(m, b.MLDSA65Key...)
}

// digest names the binding: SHA-256 of its message, in hex. Two claims with
// the same digest bind the same keys, whatever their signatures' randomness.
func (b pqBinding) digest() string {
	sum := sha256.Sum256(b.message())
	return hex.EncodeToString(sum[:])
}

var errPqUnsigned = errors.New("the binding is not signed by the key of its address")

// check returns a 400-class error for a malformed binding and errPqUnsigned
// for one whose secp256k1 key or signature is not the address's own.
func (b pqBinding) check() error {
	if !validAddress(b.Address) {
		return errors.New("a binding names a yml address")
	}
	if len(b.Secp256k1Key) != secp256k1.PubKeySize || len(b.XWingKey) != pqXWingKeyBytes ||
		len(b.MLDSA65Key) != pqMLDSAKeyBytes || len(b.Secp256k1Sig) != 64 || len(b.MLDSA65Sig) != pqMLDSASignatureBytes {
		return errors.New("a binding is a 33-byte secp256k1 key, a 1216-byte X-Wing key, a 1952-byte ML-DSA-65 key, a 64-byte secp256k1 signature and a 3309-byte ML-DSA-65 signature")
	}
	address, err := bech32.ConvertAndEncode("yml", (&secp256k1.PubKey{Key: b.Secp256k1Key}).Address())
	if err != nil || address != b.Address {
		return errPqUnsigned
	}
	if _, ok := types.VerifySecp256k1(b.Secp256k1Key, b.message(), b.Secp256k1Sig); !ok {
		return errPqUnsigned
	}
	return nil
}

// pqRecord is what the server keeps per address.
type pqRecord struct {
	Binding     pqBinding `json:"binding"`
	State       string    `json:"state"`
	ClaimedAt   int64     `json:"claimed_at"`
	ExpiresAt   int64     `json:"expires_at,omitempty"`
	ActivatedAt int64     `json:"activated_at,omitempty"`
}

// live is false for a pending claim whose seven days have passed: it is then
// as if nothing were bound.
func (r pqRecord) live(now time.Time) bool {
	return r.State == pqStateActive || (r.State == pqStatePending && now.Unix() < r.ExpiresAt)
}

func (s *server) pqPath(address string) string {
	return filepath.Join(s.dir, "pqbinding", address+".json")
}

func (s *server) loadPq(address string) (pqRecord, bool, error) {
	var rec pqRecord
	raw, err := os.ReadFile(s.pqPath(address))
	if errors.Is(err, os.ErrNotExist) {
		return rec, false, nil
	}
	if err != nil {
		return rec, false, err
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		return rec, false, err
	}
	return rec, rec.live(s.now()), nil
}

func (s *server) savePq(rec pqRecord) error {
	out, _ := json.Marshal(rec)
	if err := os.MkdirAll(filepath.Dir(s.pqPath(rec.Binding.Address)), 0o700); err != nil {
		return err
	}
	return writeAtomically(s.pqPath(rec.Binding.Address), out)
}

type pqView struct {
	Binding   pqBinding `json:"binding"`
	State     string    `json:"state"`
	ExpiresAt int64     `json:"expires_at,omitempty"`
}

func viewOf(rec pqRecord) pqView {
	return pqView{Binding: rec.Binding, State: rec.State, ExpiresAt: rec.ExpiresAt}
}

// GET /v1/pq/binding/{address}: public, as a public key is.
func (s *server) handlePqRead(w http.ResponseWriter, r *http.Request) {
	address := r.PathValue("address")
	if !validAddress(address) {
		refuse(w, http.StatusBadRequest, "a binding is looked up by a yml address")
		return
	}
	rec, live, err := s.loadPq(address)
	if err != nil {
		serverFault(w, err)
		return
	}
	if !live {
		refuse(w, http.StatusNotFound, "no post-quantum keys are bound to this address")
		return
	}
	writeJSON(w, http.StatusOK, viewOf(rec))
}

// POST /v1/pq/binding: claim, or renew a claim of the same keys.
func (s *server) handlePqClaim(w http.ResponseWriter, r *http.Request) {
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(10 * time.Second))
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<10))
	if err != nil {
		readFailed(w, err, "a binding is at most 16 KiB")
		return
	}
	var b pqBinding
	if err := strictDecode(body, &b); err != nil {
		refuse(w, http.StatusBadRequest, "a binding is {address, secp256k1_public_key, xwing_public_key, mldsa65_public_key, secp256k1_signature, mldsa65_signature}")
		return
	}
	if err := b.check(); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPqUnsigned) {
			status = http.StatusUnauthorized
		}
		refuse(w, status, err.Error())
		return
	}
	s.pqMu.Lock()
	defer s.pqMu.Unlock()
	rec, live, err := s.loadPq(b.Address)
	if err != nil {
		serverFault(w, err)
		return
	}
	now := s.now()
	switch {
	case !live:
		rec = pqRecord{Binding: b, State: pqStatePending, ClaimedAt: now.Unix(), ExpiresAt: now.Add(pqPendingFor).Unix()}
	case rec.Binding.digest() != b.digest():
		refuse(w, http.StatusConflict, "other post-quantum keys are already bound to this address")
		return
	case rec.State == pqStatePending:
		rec.ExpiresAt = now.Add(pqPendingFor).Unix()
	default:
		writeJSON(w, http.StatusOK, viewOf(rec))
		return
	}
	if err := s.savePq(rec); err != nil {
		serverFault(w, err)
		return
	}
	writeJSON(w, http.StatusOK, viewOf(rec))
}

// POST /v1/pq/binding/{address}/activate, signed by the address over
// "<address>.<digest>": the digest names the claim being made permanent, so an
// activation cannot land on another copy's claim that replaced it.
func (s *server) handlePqActivate(w http.ResponseWriter, r *http.Request) {
	address := r.PathValue("address")
	if !validAddress(address) {
		refuse(w, http.StatusBadRequest, "a binding is activated by its yml address")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<10))
	if err != nil {
		readFailed(w, err, "an activation is at most 1 KiB")
		return
	}
	var req struct {
		Digest string `json:"digest"`
	}
	if err := strictDecode(body, &req); err != nil || !pqDigestPattern.MatchString(req.Digest) {
		refuse(w, http.StatusBadRequest, `an activation is {"digest": "<64 lowercase hex>"}`)
		return
	}
	signer, err := s.signer(r, "pq-activate", func(string) string { return address + "." + req.Digest })
	if err != nil {
		refuse(w, http.StatusUnauthorized, err.Error())
		return
	}
	if signer != address {
		refuse(w, http.StatusForbidden, "only the address itself activates its binding")
		return
	}
	s.pqMu.Lock()
	defer s.pqMu.Unlock()
	rec, live, err := s.loadPq(address)
	if err != nil {
		serverFault(w, err)
		return
	}
	if !live {
		refuse(w, http.StatusNotFound, "no claim is waiting for this address; claim again")
		return
	}
	if rec.Binding.digest() != req.Digest {
		refuse(w, http.StatusConflict, "other post-quantum keys are bound to this address")
		return
	}
	if rec.State == pqStatePending {
		rec.State, rec.ActivatedAt, rec.ExpiresAt = pqStateActive, s.now().Unix(), 0
		if err := s.savePq(rec); err != nil {
			serverFault(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, viewOf(rec))
}
```

- [ ] **Step 4: Wire it into the server**

`tools/traceabilityapi/main.go` (CRLF):

Edit 1. Replace:

```go
	vaultMu      sync.Mutex // the card vault files
```

with:

```go
	vaultMu      sync.Mutex // the card vault files
	pqMu         sync.Mutex // the post-quantum bindings (pqbinding.go)
```

Edit 2. Replace:

```go
	mux.HandleFunc("PUT /v1/cardvault/{jewel}", s.handleVaultPut)
```

with:

```go
	mux.HandleFunc("PUT /v1/cardvault/{jewel}", s.handleVaultPut)
	mux.HandleFunc("GET /v1/pq/binding/{address}", s.handlePqRead)
	mux.HandleFunc("POST /v1/pq/binding", s.handlePqClaim)
	mux.HandleFunc("POST /v1/pq/binding/{address}/activate", s.handlePqActivate)
```

- [ ] **Step 5: Run the tests and see them pass**

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && gofmt -l tools/traceabilityapi/pqbinding.go tools/traceabilityapi/pqbinding_test.go && go test ./tools/traceabilityapi/ && go vet ./tools/traceabilityapi/`
Expected: `gofmt -l` prints nothing; `ok  yamale/blockchain/tools/traceabilityapi`; five new tests pass, including `TestTheSDKBindingVectorsVerifyHere`, which proves the TypeScript binding is the binding Go reads. (`gofmt -l` on the CRLF files would list them for their line endings alone; that is not a finding.)

- [ ] **Step 6: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add tools/traceabilityapi/pqbinding.go tools/traceabilityapi/pqbinding_test.go tools/traceabilityapi/main.go
git commit -m "traceabilityapi: post-quantum bindings - one file per address, claimed pending for seven days and renewed by the same keys, activated for good by the address over its binding digest, 409 for other keys while one is live; the secp256k1 signature is checked here and the ML-DSA one by the browsers"
```

---

### Task 5: The vault takes version 2 boxes, and a member upgrades its own

**Files:**
- Modify: `tools/traceabilityapi/cardvault.go` (CRLF)
- Test: `tools/traceabilityapi/cardvault_test.go` (CRLF)

**Interfaces:**
- Consumes (existing): `(*server).catalogueSigner(w, r, max int64, purpose string, subject func(Jeweler, []byte) (string, error)) (Jeweler, string, []byte, bool)` (its second result is the signer's address); test helpers `putVault`, `readVault`, `box(fill)`, `cardA`, `cardB`.
- Produces: `vaultBoxBytes` (93), `vaultBoxV2Len` (1576), `vaultBoxV2Bytes` (1181), `vaultPutMax` (256 KiB), `vaultBoxVersion(box string) int` (1, 2 or 0); `handleVaultPut` accepts either version and lets the signer replace its own version 1 box with a version 2 one. Test helper `boxV2(fill byte) string`.

- [ ] **Step 1: Write the failing tests**

`tools/traceabilityapi/cardvault_test.go`:

Edit 1. Replace:

```go
const cardA = "02" + "11111111111111111111111111111111" + "11111111111111111111111111111111"
```

with:

```go
// boxV2 is a well-formed version 2 box: 0x02 and 1180 bytes the server never opens.
func boxV2(fill byte) string {
	return base64.StdEncoding.EncodeToString(append([]byte{2}, []byte(strings.Repeat(string(rune(fill)), 1180))...))
}

const cardA = "02" + "11111111111111111111111111111111" + "11111111111111111111111111111111"
```

Edit 2. Replace:

```go
func TestANewCardReplacesTheOldBoxes(t *testing.T) {
```

with:

```go
func TestAMemberUpgradesOnlyItsOwnBox(t *testing.T) {
	shop, staff := addrOf(testKey("shop")), addrOf(testKey("staff"))
	s := testServer(t, activeJeweler("1", testKey("shop"), testKey("staff")))
	require.Equal(t, http.StatusOK, putVault(t, s, "shop", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{staff: box('s'), shop: box('b')}}))
	// A colleague cannot upgrade the staff member's box for it.
	require.Equal(t, http.StatusOK, putVault(t, s, "shop", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{staff: boxV2('x')}}))
	_, v := readVault(t, s, "staff", "1")
	require.Equal(t, box('s'), v.Cards["7"].Box)
	// The member itself can, once, and never back.
	require.Equal(t, http.StatusOK, putVault(t, s, "staff", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{staff: boxV2('s')}}))
	_, v = readVault(t, s, "staff", "1")
	require.Equal(t, boxV2('s'), v.Cards["7"].Box)
	for _, again := range []string{box('t'), boxV2('t')} {
		require.Equal(t, http.StatusOK, putVault(t, s, "staff", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{staff: again}}))
		_, v = readVault(t, s, "staff", "1")
		require.Equal(t, boxV2('s'), v.Cards["7"].Box)
	}
	_, v = readVault(t, s, "shop", "1")
	require.Equal(t, box('b'), v.Cards["7"].Box, "the shop's own box is untouched")
}

func TestANewCardReplacesTheOldBoxes(t *testing.T) {
```

Edit 3. Replace:

```go
	require.Equal(t, http.StatusBadRequest, putVault(t, s, "staff", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{addrOf(testKey("staff")): "c2hvcnQ="}}))
```

with:

```go
	require.Equal(t, http.StatusBadRequest, putVault(t, s, "staff", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{addrOf(testKey("staff")): "c2hvcnQ="}}))
	// A version 2 box is 1181 bytes and starts with 0x02.
	notV2 := base64.StdEncoding.EncodeToString(append([]byte{3}, make([]byte, 1180)...))
	require.Equal(t, http.StatusBadRequest, putVault(t, s, "staff", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{addrOf(testKey("staff")): notV2}}))
	require.Equal(t, http.StatusOK, putVault(t, s, "staff", "1", "7", vaultCard{CardKey: cardA, Boxes: map[string]string{addrOf(testKey("staff")): boxV2('v')}}))
```

- [ ] **Step 2: Run them and see them fail**

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/traceabilityapi/ -run 'Box|Vault'`
Expected: FAIL in `TestAMemberUpgradesOnlyItsOwnBox` and `TestBoxesOnlyForMembersAndWellFormed` (`Not equal`: a version 2 box is refused with 400).

- [ ] **Step 3: Implement**

`tools/traceabilityapi/cardvault.go`:

Edit 1. Replace:

```go
	vaultMaxCards = 20000
	// A box is a 33-byte ephemeral key, a 12-byte nonce and 32 bytes of secret
	// plus the 16-byte tag: 93 bytes, 124 in base64.
	vaultBoxLen = 124
)
```

with:

```go
	vaultMaxCards = 20000
	// A version 1 box is a 33-byte ephemeral key, a 12-byte nonce and 32 bytes
	// of secret plus the 16-byte tag: 93 bytes, 124 in base64.
	vaultBoxLen   = 124
	vaultBoxBytes = 93
	// A version 2 box (clients/sdk/src/vaultbox.ts) is the byte 0x02, a
	// 1120-byte X-Wing ciphertext, a 12-byte nonce and the 48-byte sealed
	// secret: 1181 bytes, 1576 in base64.
	vaultBoxV2Len   = 1576
	vaultBoxV2Bytes = 1181
	// A PUT carries one box per member: 256 KiB holds some 150 version 2 boxes.
	vaultPutMax = 256 << 10
)

// vaultBoxVersion is 1 or 2 for a well-formed box, and 0 for anything else.
func vaultBoxVersion(box string) int {
	raw, err := base64.StdEncoding.DecodeString(box)
	switch {
	case err != nil:
		return 0
	case len(box) == vaultBoxLen && len(raw) == vaultBoxBytes:
		return 1
	case len(box) == vaultBoxV2Len && len(raw) == vaultBoxV2Bytes && raw[0] == 2:
		return 2
	}
	return 0
}
```

Edit 2. Replace:

```go
// open a card that no longer works); the same key adds boxes for members who
// had none, and never overwrites one, so a member cannot spoil a colleague's.
```

with:

```go
// open a card that no longer works); the same key adds boxes for members who
// had none, and never overwrites one, so a member cannot spoil a colleague's.
// One exception: a member replaces its own version 1 box with a version 2
// one, once its post-quantum binding is active (pqbinding.go).
```

Edit 3. Replace:

```go
	j, _, body, ok := s.catalogueSigner(w, r, 64<<10, "cardvault-put", func(j Jeweler, body []byte) (string, error) {
```

with:

```go
	j, me, body, ok := s.catalogueSigner(w, r, vaultPutMax, "cardvault-put", func(j Jeweler, body []byte) (string, error) {
```

Edit 4. Replace:

```go
		if raw, err := base64.StdEncoding.DecodeString(box); err != nil || len(box) != vaultBoxLen || len(raw) != 93 {
			refuse(w, http.StatusBadRequest, "a box is 93 bytes in base64")
			return
		}
```

with:

```go
		if vaultBoxVersion(box) == 0 {
			refuse(w, http.StatusBadRequest, "a box is 93 bytes (version 1), or 1181 bytes starting with 0x02 (version 2), in base64")
			return
		}
```

Edit 5. Replace:

```go
	for addr, box := range in.Boxes {
		if _, had := cur.Boxes[addr]; !had {
			cur.Boxes[addr] = box
			added++
		}
	}
```

with:

```go
	for addr, box := range in.Boxes {
		old, had := cur.Boxes[addr]
		upgrade := had && addr == me && vaultBoxVersion(old) == 1 && vaultBoxVersion(box) == 2
		if !had || upgrade {
			cur.Boxes[addr] = box
			added++
		}
	}
```

- [ ] **Step 4: Run the tests and see them pass**

Run: `cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/traceabilityapi/ && go vet ./tools/traceabilityapi/`
Expected: `ok  yamale/blockchain/tools/traceabilityapi`.

- [ ] **Step 5: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add tools/traceabilityapi/cardvault.go tools/traceabilityapi/cardvault_test.go
git commit -m "traceabilityapi: the card vault checks a box per version (124 characters, or 1,576 starting with 0x02), lets a member replace only its own version 1 box with a version 2 one (decision B's single exception), and takes PUTs up to 256 KiB for a shop's version 2 boxes"
```

---

### Task 6: The first open - its logic, its effects, and the route to the bindings

Split from the wiring (Task 7) because this part has its own test cycle and the wiring is checked by typecheck: a reviewer can gate the branch logic before it reaches three apps.

**Files:**
- Create: `clients/shared/account/pqclient.ts`, `clients/shared/account/pqfirstopen.ts`, `clients/shared/account/pqstate.ts`
- Modify: `clients/sdk/src/traceabilityauth.ts` (CRLF), `deploy/nginx/yamale-account.conf` (LF)
- Test: `clients/shared/account/pqfirstopen.test.ts`, `clients/shared/account/pqstate.test.ts` (create)

**Interfaces:**
- Consumes: Tasks 1 and 2 (`signBinding`, `bindingMatchesSeed`, `bindingDigest`, `newPqSeed`, `parseSecret`, `secretV2`, `signingKey`, `sealedVersion`, `resealAccount(privateKey, password, store?)`, `updateAccount(patch, store?)`, `readAccount(store?)`, `resealBiometrics`, `backUpSecret`); `signin.ts` `startSignIn(services, email, password, lang?, fetch?): Promise<Started>`; `enrol.ts` `servicesAvailable(services, fetch?): Promise<boolean>`; `traceabilityauth.ts` `signedHeaders(privateKey, purpose, chainId, subject, issued?)`; `people.ts` `ACCOUNTS_API`.
- Produces (`pqclient.ts`): `type BindingRead = { state: 'none' } | { state: 'pending' | 'active'; binding: Binding; expiresAt: number } | { state: 'unreachable'; detail: string }`; `type ClaimResult = 'ok' | 'conflict' | 'refused' | 'unreachable'`; `type ActivateResult = 'ok' | 'gone' | 'conflict' | 'unreachable'`; `readBinding(address: string, fetchImpl?): Promise<BindingRead>`; `claimBinding(secret: Uint8Array, b: Binding, chainId: string, fetchImpl?): Promise<ClaimResult>` (signed, purpose `pq-claim`, owner's decision 2026-12-12); `activateBinding(secret: Uint8Array, b: Binding, chainId: string, fetchImpl?): Promise<ActivateResult>`.
- Produces (`pqfirstopen.ts`): `type PqOutcome = 'ready' | 'elsewhere' | 'waiting' | 'later' | 'backup' | 'backup-waiting'`; `interface FirstOpenInput { address; secret; sealed: 1 | 2 | null; enrolled: boolean; backedUp?: string; fresh?: boolean }`; `interface FirstOpenDeps { read; claim; activate; keep?; servicesUp; newSeed }`; `interface FirstOpenResult { outcome: PqOutcome; secret: Uint8Array; binding?: Binding }`; `firstOpen(input, deps): Promise<FirstOpenResult>`; `activate(deps: Pick<FirstOpenDeps, 'activate'>, secret, binding): Promise<FirstOpenResult>`.
- Produces (`pqstate.ts`): `interface PqContext { services: Services; chainId: string; lang?: string; fetchImpl?: typeof fetch; store?: KeyStore }`; `interface PqState { outcome: PqOutcome | null; backup?: 'busy' | 'code' | 'failed' }`; `pqState(): PqState`; `subscribePq(listener: () => void): () => void`; `forgetPq(): void`; `startFirstOpen(secret: Uint8Array, password: string, ctx: PqContext, opts?: { fresh?: boolean }): Promise<Uint8Array>` (the same array when nothing changed, else a new one; never zeroes its input); `lookOnly(secret, ctx): Promise<void>`; `backedUpElsewhere(secret): Promise<void>`; `staleHere(ctx): Promise<boolean>`; `requestBackupCode(): Promise<Started>`; `finishBackup(proof): Promise<PqOutcome | 'code'>`.
- Produces (`traceabilityauth.ts`): `TraceabilityPurpose` gains `'pq-activate'` and `'pq-claim'`.

- [ ] **Step 1: Write the failing tests**

Create `clients/shared/account/pqfirstopen.test.ts`:

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { addressOfPublicKey, compressedPublicKey } from '../../sdk/src/jewel.ts';
import { bindingDigest, bindingMatchesSeed, type Binding } from '../../sdk/src/pqbinding.ts';
import { activate, firstOpen, type FirstOpenDeps, type FirstOpenInput } from './pqfirstopen.ts';
import type { BindingRead } from './pqclient.ts';

const DAY = 24 * 3600;
const key = new Uint8Array(32).fill(7);
const address = addressOfPublicKey(compressedPublicKey(key));

/** The traceability API's rules table (spec section 3), in memory, on a clock the test moves. */
function fakeApi() {
  let now = 1_800_000_000;
  let up = true;
  const rec = new Map<string, { binding: Binding; state: 'pending' | 'active'; expiresAt: number }>();
  const live = (r?: { state: string; expiresAt: number }) => !!r && (r.state === 'active' || r.expiresAt > now);
  const same = (a: Binding, b: Binding) => a.xwing_public_key === b.xwing_public_key && a.mldsa65_public_key === b.mldsa65_public_key;
  return {
    rec,
    advance(days: number) { now += days * DAY; },
    down() { up = false; },
    async read(a: string): Promise<BindingRead> {
      if (!up) return { state: 'unreachable', detail: 'down' };
      const r = rec.get(a);
      return live(r) ? { state: r!.state, binding: r!.binding, expiresAt: r!.expiresAt } : { state: 'none' };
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
      return 'ok' as const;
    },
  };
}

/** One app's copy: what it keeps, and the deps its first open runs with. */
function copy(api: ReturnType<typeof fakeApi>, seedByte: number, opts: { password?: boolean; servicesUp?: boolean } = {}) {
  const kept: Uint8Array[] = [];
  let seeds = 0;
  const deps: FirstOpenDeps = {
    read: (a) => api.read(a),
    claim: (s, b) => api.claim(s, b),
    activate: (s, b) => api.activate(s, b),
    ...(opts.password === false ? {} : { keep: async (s: Uint8Array) => { kept.push(s.slice()); } }),
    servicesUp: async () => opts.servicesUp ?? true,
    newSeed: () => { seeds++; return new Uint8Array(32).fill(seedByte); },
  };
  return { deps, kept, seeds: () => seeds };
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
  const again = await firstOpen(input(v2(1), { enrolled: true }), copy(api, 9).deps);
  assert.equal(again.outcome, 'elsewhere');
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
    return async (x: string) => (once ? (once = false, { state: 'pending' as const, binding: first.binding!, expiresAt: 0 }) : api.read(x));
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
```

Create `clients/shared/account/pqstate.test.ts`:

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../sdk/src/accountsecret.ts';
import { bindingDigest, bindingMatchesSeed, type Binding } from '../../sdk/src/pqbinding.ts';
import { adoptKey, readAccount, sealedVersion, unlockAccount, updateAccount, type KeyStore } from './device.ts';
import { backedUpElsewhere, finishBackup, forgetPq, pqState, requestBackupCode, staleHere, startFirstOpen, type PqContext } from './pqstate.ts';

const PASSWORD = 'the long password';
const key = () => new Uint8Array(32).fill(7);

function memory(): KeyStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: (k) => { m.delete(k); } };
}

/** The traceability API's bindings and both account services, enough for these flows. */
function world() {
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
```

- [ ] **Step 2: Run them and see them fail**

Run: `cd /d/Sermium/Yamale/Blockchain/clients/traceability && node --experimental-strip-types --test ../shared/account/pqfirstopen.test.ts ../shared/account/pqstate.test.ts`
Expected: FAIL, `ERR_MODULE_NOT_FOUND` for `pqfirstopen.ts` and `pqstate.ts`.

- [ ] **Step 3: The purpose, and the client**

`clients/sdk/src/traceabilityauth.ts` (CRLF):

Edit 1. Replace:

```ts
| 'request-update';
```

with:

```ts
| 'request-update' | 'pq-activate' | 'pq-claim';
```

Create `clients/shared/account/pqclient.ts`:

```ts
/**
 * The post-quantum bindings at the traceability API, reached by every app at
 * /api/accounts/v1/pq/binding (deploy/nginx/yamale-account.conf), as the
 * accounts API's other routes are.
 *
 *   GET  /v1/pq/binding/<address>           public: the binding, its state, its expiry; 404 for none
 *   POST /v1/pq/binding                     claim a pending binding, signed (purpose pq-claim) over "<address>.<binding digest>"
 *   POST /v1/pq/binding/<address>/activate  signed (purpose pq-activate) over "<address>.<binding digest>"
 *
 * See tools/traceabilityapi/pqbinding.go and section 3 of
 * docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md.
 */

import { bindingDigest, type Binding } from '../../sdk/src/pqbinding.ts';
import { signedHeaders } from '../../sdk/src/traceabilityauth.ts';
import { signingKey } from '../../sdk/src/accountsecret.ts';
import { ACCOUNTS_API } from './people.ts';

export type BindingRead =
  | { state: 'none' }
  | { state: 'pending' | 'active'; binding: Binding; expiresAt: number }
  | { state: 'unreachable'; detail: string };

export type ClaimResult = 'ok' | 'conflict' | 'refused' | 'unreachable';
export type ActivateResult = 'ok' | 'gone' | 'conflict' | 'unreachable';

const PATH = `${ACCOUNTS_API}/v1/pq/binding`;

export async function readBinding(address: string, fetchImpl: typeof fetch = fetch): Promise<BindingRead> {
  try {
    const res = await fetchImpl(`${PATH}/${encodeURIComponent(address)}`);
    if (res.status === 404) return { state: 'none' };
    if (!res.ok) return { state: 'unreachable', detail: `HTTP ${res.status}` };
    const body = await res.json() as { binding?: Binding; state?: string; expires_at?: number };
    if (!body.binding || (body.state !== 'pending' && body.state !== 'active')) return { state: 'unreachable', detail: 'an unreadable binding' };
    return { state: body.state, binding: body.binding, expiresAt: Number(body.expires_at ?? 0) };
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
      headers: { ...signedHeaders(signingKey(secret), 'pq-claim', chainId, `${b.address}.${digest}`), 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
    if (res.ok) return 'ok';
    if (res.status === 409) return 'conflict';
    return res.status === 0 || res.status === 429 || res.status >= 500 ? 'unreachable' : 'refused';
  } catch {
    return 'unreachable';
  }
}

/** Make the binding this secret claimed active. `secret` is the account secret (or its signing key). */
export async function activateBinding(secret: Uint8Array, b: Binding, chainId: string,
  fetchImpl: typeof fetch = fetch): Promise<ActivateResult> {
  const digest = bindingDigest(b);
  if (!digest) return 'conflict';
  try {
    const res = await fetchImpl(`${PATH}/${encodeURIComponent(b.address)}/activate`, {
      method: 'POST',
      headers: { ...signedHeaders(signingKey(secret), 'pq-activate', chainId, `${b.address}.${digest}`), 'Content-Type': 'application/json' },
      body: JSON.stringify({ digest }),
    });
    if (res.ok) return 'ok';
    if (res.status === 404) return 'gone';
    if (res.status === 409) return 'conflict';
    return 'unreachable';
  } catch {
    return 'unreachable';
  }
}
```

- [ ] **Step 4: Create `clients/shared/account/pqfirstopen.ts`**

```ts
/**
 * The first open (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * section 4): the step that gives an account its post-quantum seed, once, and
 * publishes the binding of its address to the keys that seed gives.
 *
 * It runs whenever an app opens the account with its password, and when an
 * account is created:
 *
 *   1. Look: read the address's binding.
 *   2. Claim: make the seed (a version 1 copy) or reuse this copy's own (a
 *      version 2 one whose claim lapsed), sign the binding and claim it as
 *      pending. A 409 means another copy's seed won.
 *   3. Keep: seal this app's copy again as version 2.
 *   4. Back up (enrolled accounts only): new holdings and a reset copy at both
 *      services, with the second step, keeping the current password. Done by
 *      the app once the person gives the code (pqstate.ts), then 5.
 *   5. Activate.
 *
 * Opened without the password (biometrics, a hand-off), it only looks: it can
 * neither keep a new seed nor back one up.
 *
 * Every effect is a parameter, so each branch is tested without a server.
 */

import { parseSecret, secretV2 } from '../../sdk/src/accountsecret.ts';
import { bindingDigest, bindingMatchesSeed, signBinding, type Binding } from '../../sdk/src/pqbinding.ts';
import type { ActivateResult, BindingRead, ClaimResult } from './pqclient.ts';

export type PqOutcome =
  /** The binding is active and this copy holds its seed: version 2 vault boxes open here. */
  | 'ready'
  /** Another copy's seed is (or is about to be) the account's: "set up on another device". */
  | 'elsewhere'
  /** Another copy's claim is pending: nothing made, the next open looks again. */
  | 'waiting'
  /** Nothing could be done now (no password, or the API did not answer): the next open tries again. */
  | 'later'
  /** Claimed and kept; the services need the seed, and the person's second step. */
  | 'backup'
  /** Claimed and kept; the services cannot be reached: "waiting for the backup service". */
  | 'backup-waiting';

export interface FirstOpenInput {
  address: string;
  /** The opened account secret, version 1 or 2. Not zeroed here. */
  secret: Uint8Array;
  /** Which version this app's stored copy is sealed as (device.ts sealedVersion). */
  sealed: 1 | 2 | null;
  enrolled: boolean;
  /** The binding digest the services already hold the seed of (StoredAccount.pqBackup). */
  backedUp?: string;
  /** Just created: the services, if they hold anything, already hold this very secret. */
  fresh?: boolean;
}

export interface FirstOpenDeps {
  read(address: string): Promise<BindingRead>;
  claim(secret: Uint8Array, b: Binding): Promise<ClaimResult>;
  activate(secret: Uint8Array, b: Binding): Promise<ActivateResult>;
  /** Seal this app's copy again with this secret. Absent when the account was opened without its password. */
  keep?: (secret: Uint8Array) => Promise<void>;
  servicesUp(): Promise<boolean>;
  newSeed(): Uint8Array;
}

export interface FirstOpenResult {
  outcome: PqOutcome;
  /** The secret the app holds from now on: upgraded, unchanged, or back to version 1. */
  secret: Uint8Array;
  /** The binding claimed, when the outcome is 'backup' or 'backup-waiting'. */
  binding?: Binding;
}

function mine(b: Binding, secret: Uint8Array): boolean {
  const seed = parseSecret(secret).seed;
  return seed !== null && bindingMatchesSeed(b, seed);
}

export async function firstOpen(input: FirstOpenInput, deps: FirstOpenDeps): Promise<FirstOpenResult> {
  const { address, secret } = input;
  const parsed = parseSecret(secret);
  const look = await deps.read(address);
  if (look.state === 'unreachable') return { outcome: 'later', secret };

  if (look.state === 'active') {
    if (!mine(look.binding, secret)) return { outcome: 'elsewhere', secret };
    // A version 2 secret that arrived some other way than this app's copy.
    if (input.sealed !== 2 && deps.keep) await deps.keep(secret);
    return { outcome: 'ready', secret };
  }

  if (look.state === 'pending') {
    if (!mine(look.binding, secret)) return { outcome: 'waiting', secret };
    // This copy's own earlier claim: claiming it again renews it.
    const renewed = await deps.claim(secret, signBinding(parsed.key, parsed.seed!));
    if (renewed === 'conflict') return lost(input, deps);
    if (renewed !== 'ok') return { outcome: 'later', secret };
    if (input.sealed !== 2) {
      if (!deps.keep) return { outcome: 'later', secret };
      await deps.keep(secret);
    }
    return afterClaim(input, deps, secret, look.binding);
  }

  // Nothing, or a pending claim that expired. Making or claiming a seed needs
  // the password: a seed this copy could not keep would be lost with the tab.
  if (!deps.keep) return { outcome: 'later', secret };
  const made = parsed.version === 1;
  const next = made ? secretV2(parsed.key, deps.newSeed()) : secret;
  const p = parseSecret(next);
  const binding = signBinding(p.key, p.seed!);
  const claimed = await deps.claim(next, binding);
  if (claimed === 'conflict') {
    if (made) { next.fill(0); return { outcome: 'elsewhere', secret }; }
    return lost(input, deps);
  }
  if (claimed !== 'ok') {
    if (made) next.fill(0);
    return { outcome: 'later', secret };
  }
  if (input.sealed !== 2) await deps.keep(next);
  return afterClaim(input, deps, next, binding);
}

/**
 * This copy's own claim lost (409 on renewal): the seed is discarded, the copy
 * sealed again as version 1, and the open behaves as a version 1 one would.
 */
async function lost(input: FirstOpenInput, deps: FirstOpenDeps): Promise<FirstOpenResult> {
  const v1 = parseSecret(input.secret).key.slice();
  if (deps.keep) await deps.keep(v1);
  // A version 1 secret has no seed, so this cannot come back here.
  return firstOpen({ ...input, secret: v1, sealed: deps.keep ? 1 : input.sealed }, deps);
}

async function afterClaim(input: FirstOpenInput, deps: FirstOpenDeps, secret: Uint8Array, binding: Binding): Promise<FirstOpenResult> {
  if (input.enrolled && !input.fresh && input.backedUp !== bindingDigest(binding)) {
    if (!(await deps.servicesUp())) return { outcome: 'backup-waiting', secret, binding };
    return { outcome: 'backup', secret, binding };
  }
  return activate(deps, secret, binding);
}

/** Step 5, also run by the app after it has backed the seed up. */
export async function activate(deps: Pick<FirstOpenDeps, 'activate'>, secret: Uint8Array, binding: Binding): Promise<FirstOpenResult> {
  const a = await deps.activate(secret, binding);
  if (a === 'ok') return { outcome: 'ready', secret };
  if (a === 'conflict') return { outcome: 'elsewhere', secret };
  return { outcome: 'later', secret };
}
```

- [ ] **Step 5: Create `clients/shared/account/pqstate.ts`**

```ts
/**
 * The first open as an app runs it (pqfirstopen.ts): the real effects, and the
 * one piece of state every screen reads, so the banner (PqKeyBanner.tsx) can
 * say where the account stands and finish the back-up.
 *
 * While a back-up waits for the second step, the password and a copy of the
 * secret are held here, in memory only, and dropped when it is done, when the
 * app locks (forgetPq), or when the tab closes.
 */

import { servicesAvailable, type Services } from '../../wallet/src/account/enrol.ts';
import { bindingDigest, newPqSeed, type Binding } from '../../sdk/src/pqbinding.ts';
import { resealBiometrics } from './biometric.ts';
import { readAccount, resealAccount, sealedVersion, updateAccount, type KeyStore } from './device.ts';
import { activateBinding, claimBinding, readBinding } from './pqclient.ts';
import { activate, firstOpen, type FirstOpenDeps, type PqOutcome } from './pqfirstopen.ts';
import { backUpSecret } from './reset.ts';
import { startSignIn, type Started } from './signin.ts';

export interface PqContext {
  services: Services;
  chainId: string;
  lang?: string;
  fetchImpl?: typeof fetch;
  store?: KeyStore;
}

export interface PqState {
  /** null until an open has looked. */
  outcome: PqOutcome | null;
  /** The back-up is running or its code was refused: shown by the banner. */
  backup?: 'busy' | 'code' | 'failed';
}

let state: PqState = { outcome: null };
const listeners = new Set<() => void>();
let pending: { secret: Uint8Array; password: string; email: string; binding: Binding; ctx: PqContext } | null = null;

function set(next: PqState): void {
  state = next;
  for (const l of listeners) l();
}

export function pqState(): PqState { return state; }

export function subscribePq(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Drop the password and the secret held for a back-up; the next open starts again. */
export function forgetPq(): void {
  pending?.secret.fill(0);
  pending = null;
  set({ outcome: null });
}

function deps(ctx: PqContext, address: string, password: string | null): FirstOpenDeps {
  const f = ctx.fetchImpl ?? fetch;
  return {
    read: (a) => readBinding(a, f),
    claim: (s, b) => claimBinding(s, b, ctx.chainId, f),
    activate: (s, b) => activateBinding(s, b, ctx.chainId, f),
    ...(password === null ? {} : {
      keep: async (s: Uint8Array) => {
        await resealAccount(s, password, ctx.store);
        await resealBiometrics(address, s).catch(() => undefined);
      },
    }),
    servicesUp: () => servicesAvailable(ctx.services, f),
    newSeed: newPqSeed,
  };
}

/**
 * The full first open, with the password just proven. Returns the secret the
 * app should hold from now on: the very array passed in when nothing changed,
 * otherwise a new one (upgraded to version 2, or back to version 1), and then
 * the caller swaps it in and zeroes its old one. Never throws, so an app's
 * sign-in never fails on it.
 */
export async function startFirstOpen(secret: Uint8Array, password: string, ctx: PqContext,
  opts: { fresh?: boolean } = {}): Promise<Uint8Array> {
  const account = readAccount(ctx.store);
  if (!account) return secret;
  try {
    const out = await firstOpen({
      address: account.address, secret, sealed: sealedVersion(account), enrolled: account.protection === 'enrolled',
      backedUp: account.pqBackup, fresh: opts.fresh,
    }, deps(ctx, account.address, password));
    pending?.secret.fill(0);
    pending = out.binding && (out.outcome === 'backup' || out.outcome === 'backup-waiting')
      ? { secret: out.secret.slice(), password, email: account.email, binding: out.binding, ctx }
      : null;
    set({ outcome: out.outcome });
    return out.secret;
  } catch {
    set({ outcome: 'later' });
    return secret;
  }
}

/** Opened without the password (biometrics, a hand-off): only look, so the banner can still say "set up elsewhere". */
export async function lookOnly(secret: Uint8Array, ctx: PqContext): Promise<void> {
  const account = readAccount(ctx.store);
  if (!account) return;
  try {
    const out = await firstOpen({ address: account.address, secret, sealed: sealedVersion(account),
      enrolled: account.protection === 'enrolled', backedUp: account.pqBackup }, deps(ctx, account.address, null));
    set({ outcome: out.outcome });
  } catch {
    set({ outcome: 'later' });
  }
}

/**
 * The caller has just left this very secret with both services itself (a
 * password change does: tools/custodian /v1/password and a reset copy), so the
 * back-up is done: record it and activate.
 */
export async function backedUpElsewhere(secret: Uint8Array): Promise<void> {
  if (!pending || pending.secret.length !== secret.length || !pending.secret.every((b, i) => b === secret[i])) return;
  const p = pending;
  const digest = bindingDigest(p.binding);
  if (digest) updateAccount({ pqBackup: digest }, p.ctx.store);
  const done = await activate({ activate: (s, b) => activateBinding(s, b, p.ctx.chainId, p.ctx.fetchImpl ?? fetch) }, p.secret, p.binding);
  if (done.outcome === 'ready' || done.outcome === 'elsewhere') { p.secret.fill(0); pending = null; }
  set({ outcome: done.outcome });
}

/**
 * Whether this page's copy of the account is older than the account: sealed
 * as version 1 while a binding is active. Read without the password, for the
 * accounts page, which hands its copy on to the apps.
 */
export async function staleHere(ctx: PqContext): Promise<boolean> {
  const account = readAccount(ctx.store);
  if (!account || sealedVersion(account) !== 1) return false;
  return (await readBinding(account.address, ctx.fetchImpl ?? fetch)).state === 'active';
}

/** Ask the custodian for the second step of the back-up (it emails a code when that is the factor). */
export async function requestBackupCode(): Promise<Started> {
  if (!pending) return { ok: false, reason: 'refused', detail: 'nothing is waiting to be backed up' };
  const p = pending;
  if (!(await servicesAvailable(p.ctx.services, p.ctx.fetchImpl ?? fetch))) {
    set({ outcome: 'backup-waiting' });
    return { ok: false, reason: 'unavailable', detail: 'the account services cannot be reached' };
  }
  set({ outcome: 'backup' });
  return startSignIn(p.ctx.services, p.email, p.password, p.ctx.lang ?? '', p.ctx.fetchImpl ?? fetch);
}

/** Steps 4 and 5, with the second step's answer. */
export async function finishBackup(proof: { factor: string; answer: string; nonce?: string; issued?: number }): Promise<PqOutcome | 'code'> {
  if (!pending) return state.outcome ?? 'later';
  const p = pending;
  set({ outcome: 'backup', backup: 'busy' });
  const f = p.ctx.fetchImpl ?? fetch;
  const backed = await backUpSecret(p.ctx.services, p.email, p.secret, p.password, proof, p.ctx.lang ?? '', f);
  if (!backed.ok) {
    const code = backed.status === 401 || backed.status === 403;
    set({ outcome: code ? 'backup' : 'backup-waiting', backup: code ? 'code' : 'failed' });
    return code ? 'code' : 'backup-waiting';
  }
  const digest = bindingDigest(p.binding);
  if (digest) updateAccount({ pqBackup: digest }, p.ctx.store);
  const done = await activate({ activate: (s, b) => activateBinding(s, b, p.ctx.chainId, f) }, p.secret, p.binding);
  if (done.outcome === 'ready' || done.outcome === 'elsewhere') { p.secret.fill(0); pending = null; }
  set({ outcome: done.outcome });
  return done.outcome;
}
```

- [ ] **Step 6: Expose the bindings to the apps**

In `deploy/nginx/yamale-account.conf` (LF), after the `location = /api/accounts/v1/transfers/notify { … }` block, add:

```nginx
# Post-quantum bindings (traceabilityapi pqbinding.go): read by anyone, as a
# public key is; claimed and activated by the account's own keys. A binding is
# about 7 KiB of JSON.
location /api/accounts/v1/pq/binding {
    limit_req zone=yamale_public burst=200 nodelay;
    limit_req zone=yamale_traceability_write burst=10 nodelay;
    limit_req_status 429;
    client_max_body_size 16k;
    proxy_pass http://127.0.0.1:8095/v1/pq/binding;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
}
```

- [ ] **Step 7: Run the tests and see them pass**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/traceability && node --experimental-strip-types --test ../shared/account/pqfirstopen.test.ts ../shared/account/pqstate.test.ts
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/sdk && npm test && npm run typecheck
```

Expected: 10/10 and 4/4 pass (the first-open table: not enrolled, active and matching, never saw the seed with and without the password, two copies racing, another copy's pending, renewed pending, back-up done or fresh, an expired claim, a lost claim reverting to version 1, no password and no API); every suite and typecheck clean.

- [ ] **Step 8: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add clients/shared/account/pqclient.ts clients/shared/account/pqfirstopen.ts clients/shared/account/pqfirstopen.test.ts clients/shared/account/pqstate.ts clients/shared/account/pqstate.test.ts clients/sdk/src/traceabilityauth.ts deploy/nginx/yamale-account.conf
git commit -m "accounts: the first open of post-quantum step 4 - look, claim, keep, back up with the second step, activate - with every branch tested (two copies racing, an expired claim, a lost claim back to version 1, a copy that never saw the seed), the purpose pq-activate, and /api/accounts/v1/pq/binding for the apps"
```

---

### Task 7: Wire the first open into Jewels, Pay and the accounts page, with its messages in every locale

**Files:**
- Create: `clients/shared/account/PqKeyBanner.tsx`
- Modify: `clients/sdk/src/catalogues.ts` (CRLF), `clients/traceability/src/account/session.tsx` (LF), `clients/traceability/src/App.tsx` (CRLF), `clients/app/src/account.ts` (LF), `clients/app/src/App.tsx` (CRLF), `clients/accounts/src/App.tsx` (CRLF), `clients/accounts/src/Reset.tsx` (LF), `deploy/nginx/yamale-apps.conf` (LF)
- Test: `clients/sdk/src/catalogues.test.ts` (existing: every locale carries every `en` key), the three typechecks

**Interfaces:**
- Consumes: Task 6 (`startFirstOpen`, `lookOnly`, `forgetPq`, `staleHere`, `backedUpElsewhere`, `pqState`, `subscribePq`, `requestBackupCode`, `finishBackup`, `PqContext`); Task 2 (`signingKey`); `handoff.ts` `canSignInWithYamale(): boolean`, `signInWithYamale(returnPath?: string): void`; `t` from `@yamale/chain`.
- Produces (`PqKeyBanner.tsx`): `PqKeyBanner(props: { className: string; buttonClass: string; fieldClass: string; onSignInWithYamale?: () => void })`; `PqVaultNotes(props: { notes: readonly ('unchecked' | 'withdrawn')[]; className: string })` (used by Task 8).
- Produces (`accounts/src/Reset.tsx`): `export const pqContext = (services: Services): PqContext`.
- Behaviour: Jewels' `Session.withKey` keeps handing out the whole account secret (either version); everything that signs takes its signing key, and `submitWith` passes `signingKey(k).slice()` to cosmjs. Pay's `Signer` holds only the signing key.
- Catalogue keys: `pq.elsewhere`, `pq.signInWithYamale`, `pq.detail`, `pq.detailElsewhere`, `pq.detailWaiting`, `pq.backupWaiting`, `pq.detailBackupWaiting`, `pq.backup`, `pq.backupStart`, `pq.backupCode`, `pq.backupPin`, `pq.backupConfirm`, `pq.backupBusy`, `pq.backupCodeWrong`, `pq.backupCodeNotSent`, `pq.detailBackup`, `pq.colleagueUnchecked`, `pq.detailColleagueUnchecked`, `pq.colleagueWithdrawn`, `pq.detailColleagueWithdrawn`, `pq.staleHere`, `pq.signInAgainHere`.

- [ ] **Step 1: Write the failing check**

The banner uses `pq.*` keys that no locale has yet, and the apps import a banner that does not exist. Create the banner first, `clients/shared/account/PqKeyBanner.tsx`:

```tsx
/**
 * Where the account's quantum-safe key stands, said once at the top of an
 * app's signed-in screens (pqstate.ts): nothing when it is ready or not yet
 * known; otherwise the one sentence the spec gives for the case, the next step,
 * and the technical detail behind a disclosure.
 *
 * Every app passes its own class names, so the banner keeps the app's look.
 */

import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { t } from '@yamale/chain';

import { finishBackup, pqState, requestBackupCode, subscribePq } from './pqstate.ts';
import type { Started } from './signin.ts';

export function PqKeyBanner({ className, buttonClass, fieldClass, onSignInWithYamale }: {
  className: string; buttonClass: string; fieldClass: string;
  /** "Sign in with Yamale", where the app has it: the remedy for a copy that never saw the key. */
  onSignInWithYamale?: () => void;
}) {
  const state = useSyncExternalStore(subscribePq, pqState);
  const [asked, setAsked] = useState<Extract<Started, { ok: true }> | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (state.outcome === null || state.outcome === 'ready' || state.outcome === 'later') return null;

  const detail = (key: string) => (
    <details className="pqbanner__detail">
      <summary>{t('pq.detail')}</summary>
      <p>{t(key)}</p>
    </details>
  );

  if (state.outcome === 'elsewhere' || state.outcome === 'waiting') {
    return (
      <div className={className} role="status">
        <span>{t('pq.elsewhere')}</span>
        {onSignInWithYamale && <button type="button" className={buttonClass} onClick={onSignInWithYamale}>{t('pq.signInWithYamale')}</button>}
        {detail(state.outcome === 'elsewhere' ? 'pq.detailElsewhere' : 'pq.detailWaiting')}
      </div>
    );
  }

  if (state.outcome === 'backup-waiting') {
    return <div className={className} role="status"><span>{t('pq.backupWaiting')}</span>{detail('pq.detailBackupWaiting')}</div>;
  }

  async function ask() {
    setBusy(true); setError('');
    const out = await requestBackupCode();
    setBusy(false);
    if (out.ok) setAsked(out); else setError(t('pq.backupCodeNotSent'));
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (!asked) return;
    setBusy(true); setError('');
    const out = await finishBackup({ factor: asked.factor, answer: code.trim(),
      ...(asked.factor === 'email' ? { nonce: asked.nonce, issued: asked.issued } : {}) });
    setBusy(false);
    if (out === 'code') { setError(t('pq.backupCodeWrong')); setAsked(null); setCode(''); }
  }

  return (
    <div className={className} role="status">
      <span>{t('pq.backup')}</span>
      {asked ? (
        <form onSubmit={confirm}>
          <label htmlFor="pq-code">{asked.factor === 'pin' ? t('pq.backupPin') : t('pq.backupCode')}</label>
          <input id="pq-code" className={fieldClass} inputMode="numeric" autoComplete="one-time-code" maxLength={12}
                 value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 12))} />
          <button className={buttonClass} disabled={busy || code.length < 4}>{busy ? t('pq.backupBusy') : t('pq.backupConfirm')}</button>
        </form>
      ) : (
        <button type="button" className={buttonClass} disabled={busy} onClick={() => void ask()}>{t('pq.backupStart')}</button>
      )}
      {error && <span role="alert">{error}</span>}
      {detail('pq.detailBackup')}
    </div>
  );
}

/** The colleague notes the card vault gives (card/vaultpq.ts), for the cards page. */
export function PqVaultNotes({ notes, className }: { notes: readonly ('unchecked' | 'withdrawn')[]; className: string }) {
  return (<>
    {notes.includes('unchecked') && (
      <div className={className} role="status"><span>{t('pq.colleagueUnchecked')}</span>
        <details className="pqbanner__detail"><summary>{t('pq.detail')}</summary><p>{t('pq.detailColleagueUnchecked')}</p></details></div>
    )}
    {notes.includes('withdrawn') && (
      <div className={className} role="alert"><span>{t('pq.colleagueWithdrawn')}</span>
        <details className="pqbanner__detail"><summary>{t('pq.detail')}</summary><p>{t('pq.detailColleagueWithdrawn')}</p></details></div>
    )}
  </>);
}
```

- [ ] **Step 2: Run the checks and see them fail**

Run: `cd /d/Sermium/Yamale/Blockchain/clients/sdk && node --experimental-strip-types -e "import('./src/catalogues.ts').then((c) => { const k = 'pq.elsewhere'; for (const l of ['en','fr','pt','sw','ar']) if (!(k in c[l])) { console.error('missing', k, 'in', l); process.exitCode = 1; } })"`
Expected: `missing pq.elsewhere in en` (and in the four others), exit code 1.

- [ ] **Step 3: The messages, in all five locales**

In `clients/sdk/src/catalogues.ts` (CRLF), insert each block on the line after that locale's `'app.signInWithYamale'` entry (the anchor line is shown first in each block; it is unique in the file). Use the Edit tool once per locale.


`en`, after

```ts
  'app.signInWithYamale': "Sign in with Yamale",
```

insert:

```ts
  'pq.elsewhere': "This account was set up on another device. Sign in with Yamale to bring it here.",
  'pq.signInWithYamale': "Sign in with Yamale",
  'pq.detail': "Technical detail",
  'pq.detailElsewhere': "Another copy of this account made its quantum-safe key first, and this copy does not hold it. This copy still signs, but it cannot open cards sealed to that key until it is replaced by the current one.",
  'pq.detailWaiting': "Another copy of this account has claimed a quantum-safe key and is finishing its backup. This copy makes no key of its own; it looks again the next time it is opened.",
  'pq.backupWaiting': "Your account's quantum-safe key is waiting for the backup service. It will finish the next time you open the app.",
  'pq.detailBackupWaiting': "The key is kept on this device and claimed at the server for seven days. Each time the app opens, it renews the claim and tries the backup again.",
  'pq.backup': "Your account has a new quantum-safe key. Confirm with your second step so that your backup keeps it too.",
  'pq.backupStart': "Continue",
  'pq.backupCode': "The code from your email or your authenticator app",
  'pq.backupPin': "Your PIN",
  'pq.backupConfirm': "Back it up",
  'pq.backupBusy': "Backing up…",
  'pq.backupCodeWrong': "That code was not accepted. Ask for a new one.",
  'pq.backupCodeNotSent': "The backup service could not be reached. Try again later.",
  'pq.detailBackup': "Two account services hold your backup. They receive your account again, now with its quantum-safe key, under the same password. Your password does not change.",
  'pq.colleagueUnchecked': "A colleague's quantum-safe key could not be checked. Their card stays protected the old way until it can be.",
  'pq.detailColleagueUnchecked': "The server showed a quantum-safe key for this colleague whose signatures did not check out, so their cards were sealed the older way.",
  'pq.colleagueWithdrawn': "The server no longer shows a colleague's quantum-safe key it showed before. Their cards were not re-sealed.",
  'pq.detailColleagueWithdrawn': "This browser had trusted a quantum-safe key for this colleague. The server now shows a different one, or none, so nothing was sealed to them. Ask an administrator to look into it.",
  'pq.staleHere': "This page holds an older copy of your account. Sign in again to bring the current one here.",
  'pq.signInAgainHere': "Sign in again",
```

`fr`, after

```ts
  'app.signInWithYamale': "Se connecter avec Yamalé",
```

insert:

```ts
  'pq.elsewhere': "Ce compte a été configuré sur un autre appareil. Connectez-vous avec Yamalé pour l’apporter ici.",
  'pq.signInWithYamale': "Se connecter avec Yamalé",
  'pq.detail': "Détail technique",
  'pq.detailElsewhere': "Une autre copie de ce compte a créé sa clé résistante au quantique en premier, et cette copie ne la détient pas. Elle signe toujours, mais ne peut pas ouvrir les cartes scellées avec cette clé tant qu’elle n’est pas remplacée par la copie actuelle.",
  'pq.detailWaiting': "Une autre copie de ce compte a réservé une clé résistante au quantique et termine sa sauvegarde. Cette copie ne crée pas de clé ; elle vérifiera de nouveau à sa prochaine ouverture.",
  'pq.backupWaiting': "La clé résistante au quantique de votre compte attend le service de sauvegarde. L’opération se terminera à la prochaine ouverture de l’application.",
  'pq.detailBackupWaiting': "La clé est conservée sur cet appareil et réservée auprès du serveur pendant sept jours. À chaque ouverture, l’application renouvelle la réservation et retente la sauvegarde.",
  'pq.backup': "Votre compte a une nouvelle clé résistante au quantique. Confirmez avec votre deuxième étape pour que votre sauvegarde la conserve aussi.",
  'pq.backupStart': "Continuer",
  'pq.backupCode': "Le code reçu par e-mail ou affiché par votre application d’authentification",
  'pq.backupPin': "Votre code PIN",
  'pq.backupConfirm': "Sauvegarder",
  'pq.backupBusy': "Sauvegarde en cours…",
  'pq.backupCodeWrong': "Ce code n’a pas été accepté. Demandez-en un nouveau.",
  'pq.backupCodeNotSent': "Le service de sauvegarde est injoignable. Réessayez plus tard.",
  'pq.detailBackup': "Deux services de compte détiennent votre sauvegarde. Ils reçoivent de nouveau votre compte, désormais avec sa clé résistante au quantique, sous le même mot de passe. Votre mot de passe ne change pas.",
  'pq.colleagueUnchecked': "La clé résistante au quantique d’un collègue n’a pas pu être vérifiée. Sa carte reste protégée à l’ancienne tant qu’elle ne peut pas l’être.",
  'pq.detailColleagueUnchecked': "Le serveur a présenté pour ce collègue une clé résistante au quantique dont les signatures ne sont pas valides ; ses cartes ont donc été scellées à l’ancienne.",
  'pq.colleagueWithdrawn': "Le serveur ne présente plus la clé résistante au quantique d’un collègue qu’il présentait auparavant. Ses cartes n’ont pas été scellées de nouveau.",
  'pq.detailColleagueWithdrawn': "Ce navigateur avait fait confiance à une clé résistante au quantique pour ce collègue. Le serveur en présente maintenant une autre, ou aucune ; rien ne lui a donc été scellé. Demandez à un administrateur de vérifier.",
  'pq.staleHere': "Cette page conserve une ancienne copie de votre compte. Reconnectez-vous pour y apporter la copie actuelle.",
  'pq.signInAgainHere': "Se reconnecter",
```

`pt`, after

```ts
  'app.signInWithYamale': "Entrar com Yamale",
```

insert:

```ts
  'pq.elsewhere': "Esta conta foi configurada noutro dispositivo. Entre com Yamale para a trazer para aqui.",
  'pq.signInWithYamale': "Entrar com Yamale",
  'pq.detail': "Detalhe técnico",
  'pq.detailElsewhere': "Outra cópia desta conta criou primeiro a sua chave resistente à computação quântica, e esta cópia não a tem. Esta cópia continua a assinar, mas não consegue abrir cartões selados com essa chave até ser substituída pela atual.",
  'pq.detailWaiting': "Outra cópia desta conta reservou uma chave resistente à computação quântica e está a terminar a sua cópia de segurança. Esta cópia não cria nenhuma chave; volta a verificar da próxima vez que for aberta.",
  'pq.backupWaiting': "A chave resistente à computação quântica da sua conta está à espera do serviço de cópia de segurança. Vai concluir-se da próxima vez que abrir a aplicação.",
  'pq.detailBackupWaiting': "A chave fica guardada neste dispositivo e reservada no servidor durante sete dias. Sempre que a aplicação abre, renova a reserva e tenta de novo a cópia de segurança.",
  'pq.backup': "A sua conta tem uma nova chave resistente à computação quântica. Confirme com o seu segundo passo para que a cópia de segurança também a guarde.",
  'pq.backupStart': "Continuar",
  'pq.backupCode': "O código do seu email ou da sua aplicação de autenticação",
  'pq.backupPin': "O seu PIN",
  'pq.backupConfirm': "Guardar cópia",
  'pq.backupBusy': "A guardar…",
  'pq.backupCodeWrong': "Esse código não foi aceite. Peça um novo.",
  'pq.backupCodeNotSent': "Não foi possível contactar o serviço de cópia de segurança. Tente mais tarde.",
  'pq.detailBackup': "Dois serviços de conta guardam a sua cópia de segurança. Recebem de novo a sua conta, agora com a chave resistente à computação quântica, com a mesma palavra-passe. A sua palavra-passe não muda.",
  'pq.colleagueUnchecked': "Não foi possível verificar a chave resistente à computação quântica de um colega. O cartão dele continua protegido da forma antiga até ser possível.",
  'pq.detailColleagueUnchecked': "O servidor mostrou para este colega uma chave resistente à computação quântica cujas assinaturas não são válidas, por isso os cartões dele foram selados da forma antiga.",
  'pq.colleagueWithdrawn': "O servidor já não mostra a chave resistente à computação quântica de um colega que mostrava antes. Os cartões dele não foram selados de novo.",
  'pq.detailColleagueWithdrawn': "Este navegador tinha confiado numa chave resistente à computação quântica deste colega. O servidor mostra agora outra, ou nenhuma, por isso nada foi selado para ele. Peça a um administrador que verifique.",
  'pq.staleHere': "Esta página guarda uma cópia antiga da sua conta. Entre de novo para trazer a atual para aqui.",
  'pq.signInAgainHere': "Entrar de novo",
```

`sw`, after

```ts
  'app.signInWithYamale': "Ingia kwa Yamale",
```

insert:

```ts
  'pq.elsewhere': "Akaunti hii iliwekwa kwenye kifaa kingine. Ingia kwa Yamale ili kuileta hapa.",
  'pq.signInWithYamale': "Ingia kwa Yamale",
  'pq.detail': "Maelezo ya kiufundi",
  'pq.detailElsewhere': "Nakala nyingine ya akaunti hii ilitengeneza kwanza ufunguo wake unaostahimili kompyuta za kwantamu, na nakala hii haina ufunguo huo. Nakala hii bado inasaini, lakini haiwezi kufungua kadi zilizofungwa kwa ufunguo huo hadi ibadilishwe na nakala ya sasa.",
  'pq.detailWaiting': "Nakala nyingine ya akaunti hii imedai ufunguo unaostahimili kompyuta za kwantamu na inamalizia hifadhi yake. Nakala hii haitengenezi ufunguo wake; itaangalia tena itakapofunguliwa wakati ujao.",
  'pq.backupWaiting': "Ufunguo wa akaunti yako unaostahimili kompyuta za kwantamu unasubiri huduma ya hifadhi. Utakamilika utakapofungua programu wakati ujao.",
  'pq.detailBackupWaiting': "Ufunguo umehifadhiwa kwenye kifaa hiki na umedaiwa kwenye seva kwa siku saba. Kila programu inapofunguliwa, inaongeza muda wa dai na kujaribu hifadhi tena.",
  'pq.backup': "Akaunti yako ina ufunguo mpya unaostahimili kompyuta za kwantamu. Thibitisha kwa hatua yako ya pili ili hifadhi yako iuhifadhi pia.",
  'pq.backupStart': "Endelea",
  'pq.backupCode': "Msimbo kutoka kwenye barua pepe yako au programu yako ya uthibitishaji",
  'pq.backupPin': "PIN yako",
  'pq.backupConfirm': "Hifadhi",
  'pq.backupBusy': "Inahifadhi…",
  'pq.backupCodeWrong': "Msimbo huo haukukubaliwa. Omba mpya.",
  'pq.backupCodeNotSent': "Huduma ya hifadhi haikupatikana. Jaribu tena baadaye.",
  'pq.detailBackup': "Huduma mbili za akaunti zinashikilia hifadhi yako. Zinapokea akaunti yako tena, sasa ikiwa na ufunguo wake unaostahimili kompyuta za kwantamu, kwa nenosiri lilelile. Nenosiri lako halibadiliki.",
  'pq.colleagueUnchecked': "Ufunguo wa mwenzako unaostahimili kompyuta za kwantamu haukuweza kuthibitishwa. Kadi yake inaendelea kulindwa kwa njia ya zamani hadi uweze kuthibitishwa.",
  'pq.detailColleagueUnchecked': "Seva ilionyesha kwa mwenzako huyu ufunguo unaostahimili kompyuta za kwantamu ambao saini zake si sahihi, kwa hiyo kadi zake zilifungwa kwa njia ya zamani.",
  'pq.colleagueWithdrawn': "Seva haionyeshi tena ufunguo wa mwenzako unaostahimili kompyuta za kwantamu iliouonyesha awali. Kadi zake hazikufungwa upya.",
  'pq.detailColleagueWithdrawn': "Kivinjari hiki kilikuwa kimeamini ufunguo wa mwenzako huyu unaostahimili kompyuta za kwantamu. Sasa seva inaonyesha mwingine, au hakuna, kwa hiyo hakuna kilichofungwa kwake. Mwombe msimamizi achunguze.",
  'pq.staleHere': "Ukurasa huu una nakala ya zamani ya akaunti yako. Ingia tena ili kuleta nakala ya sasa hapa.",
  'pq.signInAgainHere': "Ingia tena",
```

`ar`, after

```ts
  'app.signInWithYamale': "تسجيل الدخول عبر Yamale",
```

insert:

```ts
  'pq.elsewhere': "أُعدّ هذا الحساب على جهاز آخر. سجّل الدخول عبر Yamale لنقله إلى هنا.",
  'pq.signInWithYamale': "تسجيل الدخول عبر Yamale",
  'pq.detail': "التفاصيل التقنية",
  'pq.detailElsewhere': "أنشأت نسخة أخرى من هذا الحساب مفتاحها المقاوم للحوسبة الكمّية أولًا، وهذه النسخة لا تحمله. ما زالت هذه النسخة توقّع، لكنها لا تستطيع فتح البطاقات المختومة بذلك المفتاح حتى تُستبدل بالنسخة الحالية.",
  'pq.detailWaiting': "حجزت نسخة أخرى من هذا الحساب مفتاحًا مقاومًا للحوسبة الكمّية وهي تُكمل نسختها الاحتياطية. لا تُنشئ هذه النسخة مفتاحًا خاصًا بها، وستتحقق من جديد عند فتحها في المرة القادمة.",
  'pq.backupWaiting': "ينتظر المفتاح المقاوم للحوسبة الكمّية لحسابك خدمةَ النسخ الاحتياطي. سيكتمل في المرة القادمة التي تفتح فيها التطبيق.",
  'pq.detailBackupWaiting': "يُحفظ المفتاح على هذا الجهاز ويُحجز لدى الخادم سبعة أيام. في كل مرة يُفتح فيها التطبيق يجدّد الحجز ويعيد محاولة النسخ الاحتياطي.",
  'pq.backup': "لحسابك مفتاح جديد مقاوم للحوسبة الكمّية. أكّد بخطوتك الثانية لكي تحتفظ به نسختك الاحتياطية أيضًا.",
  'pq.backupStart': "متابعة",
  'pq.backupCode': "الرمز الوارد في بريدك الإلكتروني أو في تطبيق المصادقة",
  'pq.backupPin': "رمز PIN الخاص بك",
  'pq.backupConfirm': "احفظ نسخة احتياطية",
  'pq.backupBusy': "جارٍ الحفظ…",
  'pq.backupCodeWrong': "لم يُقبل هذا الرمز. اطلب رمزًا جديدًا.",
  'pq.backupCodeNotSent': "تعذّر الوصول إلى خدمة النسخ الاحتياطي. حاول لاحقًا.",
  'pq.detailBackup': "تحتفظ خدمتا حساب بنسختك الاحتياطية. تستلمان حسابك من جديد، ومعه الآن مفتاحه المقاوم للحوسبة الكمّية، بكلمة المرور نفسها. لا تتغيّر كلمة مرورك.",
  'pq.colleagueUnchecked': "تعذّر التحقق من المفتاح المقاوم للحوسبة الكمّية لأحد الزملاء. تبقى بطاقته محمية بالطريقة القديمة إلى أن يمكن ذلك.",
  'pq.detailColleagueUnchecked': "عرض الخادم لهذا الزميل مفتاحًا مقاومًا للحوسبة الكمّية لا تصحّ توقيعاته، لذلك خُتمت بطاقاته بالطريقة القديمة.",
  'pq.colleagueWithdrawn': "لم يعد الخادم يعرض المفتاح المقاوم للحوسبة الكمّية لأحد الزملاء الذي كان يعرضه من قبل. لم تُختم بطاقاته من جديد.",
  'pq.detailColleagueWithdrawn': "كان هذا المتصفح قد وثق بمفتاح مقاوم للحوسبة الكمّية لهذا الزميل. يعرض الخادم الآن مفتاحًا آخر أو لا يعرض شيئًا، لذلك لم يُختم له شيء. اطلب من مسؤول أن يتحقق من الأمر.",
  'pq.staleHere': "تحتفظ هذه الصفحة بنسخة قديمة من حسابك. سجّل الدخول من جديد لنقل النسخة الحالية إلى هنا.",
  'pq.signInAgainHere': "تسجيل الدخول من جديد",
```

- [ ] **Step 4: Jewels**

`clients/traceability/src/account/session.tsx` (LF):

Edit 1. Replace:

```tsx
import { depositResetCopy } from '../../../shared/account/reset.ts';
```

with:

```tsx
import { depositResetCopy } from '../../../shared/account/reset.ts';
import { forgetPq, lookOnly, startFirstOpen, type PqContext } from '../../../shared/account/pqstate.ts';
import { signingKey } from '../../../sdk/src/accountsecret.ts';
```

Edit 2. Replace:

```tsx
const IDLE_MS = 10 * 60 * 1000;
```

with:

```tsx
const IDLE_MS = 10 * 60 * 1000;

/** The first open of post-quantum step 4 (shared/account/pqstate.ts) runs with this. */
const pqContext = (): PqContext => ({ services: SERVICES, chainId: CHAIN_ID, lang: document.documentElement.lang || 'en' });
```

Edit 3. Replace:

```tsx
  /** Open the account with its key, from biometrics; false when it is not this account's key. */
```

with:

```tsx
  /** Open the account with its secret, from biometrics; false when it is not this account's. */
```

Edit 4. Replace:

```tsx
  withKey<T>(use: (key: Uint8Array) => T): T;
```

with:

```tsx
  /**
   * The open account secret, version 1 or 2 (sdk/src/accountsecret.ts).
   * Everything that signs takes its signing key itself; the card vault also
   * reads the post-quantum seed from it.
   */
  withKey<T>(use: (key: Uint8Array) => T): T;
```

Edit 5. Replace:

```tsx
    key.current?.fill(0);
    key.current = null;
    setUnlocked(false);
  }, []);
```

with:

```tsx
    key.current?.fill(0);
    key.current = null;
    forgetPq();
    setUnlocked(false);
  }, []);
```

Edit 6. Replace:

```tsx
  const hold = useCallback((k: Uint8Array) => {
    key.current?.fill(0); key.current = k; setUnlocked(true); touch(); leaveResetCopy(k);
  }, [touch, leaveResetCopy]);
```

with:

```tsx
  const hold = useCallback((k: Uint8Array) => {
    key.current?.fill(0); key.current = k; setUnlocked(true); touch(); leaveResetCopy(k);
  }, [touch, leaveResetCopy]);

  // The first open, in the background, with the password just proven. The
  // account may come back as version 2 (or, having lost a race, as version 1):
  // the new secret replaces the one held, and the copy on this device was
  // already sealed again by pqstate.
  const firstOpen = useCallback((opened: Uint8Array, password: string, fresh = false) => {
    void startFirstOpen(opened, password, pqContext(), { fresh }).then((next) => {
      if (next !== opened) {
        if (key.current === opened) { key.current = next; opened.fill(0); } else next.fill(0);
      }
      setAccount(readAccount());
    });
  }, []);
```

Edit 7. Replace:

```tsx
    if (here && here.address === handed.account.address) { setAccount(here); hold(handed.key); } else handed.key.fill(0);
```

with:

```tsx
    if (here && here.address === handed.account.address) {
      setAccount(here);
      hold(handed.key);
      void lookOnly(handed.key, pqContext());
    } else handed.key.fill(0);
```

Edit 8. Replace:

```tsx
    const wallet = await withKey((k) => DirectSecp256k1Wallet.fromKey(k, 'yml'));
```

with:

```tsx
    const wallet = await withKey((k) => DirectSecp256k1Wallet.fromKey(signingKey(k).slice(), 'yml'));
```

Edit 9. Replace:

```tsx
      const made = await createAccount(email, password);
      setAccount(made.account);
      hold(made.privateKey);
    },
```

with:

```tsx
      const made = await createAccount(email, password);
      setAccount(made.account);
      hold(made.privateKey);
      firstOpen(made.privateKey, password, true);
    },
```

Edit 10. Replace:

```tsx
      if (!account || addressOfPublicKey(compressedPublicKey(k)) !== account.address) { k.fill(0); return false; }
      hold(k);
      return true;
```

with:

```tsx
      if (!account || addressOfPublicKey(compressedPublicKey(k)) !== account.address) { k.fill(0); return false; }
      hold(k);
      void lookOnly(k, pqContext());
      return true;
```

Edit 11. Replace:

```tsx
      hold(await unlockAccount(account, password));
```

with:

```tsx
      const opened = await unlockAccount(account, password);
      hold(opened);
      firstOpen(opened, password);
```

Edit 12. Replace:

```tsx
      setAccount(updateAccount({ protection: 'enrolled', sponsored: adopted.sponsored }));
      hold(privateKey);
    },
```

with:

```tsx
      setAccount(updateAccount({ protection: 'enrolled', sponsored: adopted.sponsored }));
      hold(privateKey);
      firstOpen(privateKey, password);
    },
```

Edit 13. Replace:

```tsx
  }), [account, unlocked, sponsor, hold, lock, withKey, submitWith, submitAsOwner, ensureSponsored, protect, saving]);
```

with:

```tsx
  }), [account, unlocked, sponsor, hold, firstOpen, lock, withKey, submitWith, submitAsOwner, ensureSponsored, protect, saving]);
```

`clients/traceability/src/App.tsx` (CRLF):

Edit 1. Replace:

```tsx
import { SessionProvider, useSession } from './account/session.tsx';
```

with:

```tsx
import { SessionProvider, useSession } from './account/session.tsx';
import { PqKeyBanner } from '../../shared/account/PqKeyBanner.tsx';
import { canSignInWithYamale, signInWithYamale } from '../../shared/account/handoff.ts';
```

Edit 2. Replace:

```tsx
            <OnlyOnThisDevice />
            <Routes>
```

with:

```tsx
            <OnlyOnThisDevice />
            <PqKeyBanner className="banner banner--warn devicebanner" buttonClass="btn" fieldClass="field field--code"
                         onSignInWithYamale={canSignInWithYamale() ? () => signInWithYamale('/account') : undefined} />
            <Routes>
```

- [ ] **Step 5: Pay**

`clients/app/src/account.ts` (LF):

Edit 1. Replace:

```ts
import { signedHeaders, type TraceabilityPurpose } from '../../sdk/src/traceabilityauth.ts';
```

with:

```ts
import { signedHeaders, type TraceabilityPurpose } from '../../sdk/src/traceabilityauth.ts';
import { signingKey } from '../../sdk/src/accountsecret.ts';
import { forgetPq, lookOnly, startFirstOpen, type PqContext } from '../../shared/account/pqstate.ts';
```

Edit 2. Replace:

```ts
async function fromKey(privateKey: Uint8Array, profile: Profile): Promise<Signer> {
  leaveResetCopy(privateKey);
  const wallet = await DirectSecp256k1Wallet.fromKey(privateKey, 'yml');
  return new Signer(profile, wallet, privateKey);
}
```

with:

```ts
async function fromKey(privateKey: Uint8Array, profile: Profile): Promise<Signer> {
  leaveResetCopy(privateKey);
  // The account secret of either version: the session signs with its
  // secp256k1 key alone, and holds nothing else.
  const key = signingKey(privateKey).slice();
  const wallet = await DirectSecp256k1Wallet.fromKey(key, 'yml');
  return new Signer(profile, wallet, key);
}

/** The first open of post-quantum step 4 (shared/account/pqstate.ts) runs with this. */
const pq = (): PqContext => ({ services: SERVICES, chainId: CHAIN_ID, lang: lang() });

/**
 * The first open, in the background, on a copy of the secret: Pay's session
 * keeps only the signing key, which the first open never changes, so what it
 * produces lives in the account on this device and at the services.
 */
function firstOpen(secret: Uint8Array, password: string, fresh = false): void {
  const copy = secret.slice();
  void startFirstOpen(copy, password, pq(), { fresh }).then((next) => { if (next !== copy) next.fill(0); copy.fill(0); });
}

/** Opened without the password (biometrics, a hand-off): only look. */
function look(secret: Uint8Array): void {
  const copy = secret.slice();
  void lookOnly(copy, pq()).finally(() => copy.fill(0));
}
```

Edit 3. Replace:

```ts
  if (details.country) await requestOnboarding(made.privateKey, address, details.country, CHAIN_ID).catch(() => undefined);
  return fromKey(made.privateKey, profile);
```

with:

```ts
  if (details.country) await requestOnboarding(made.privateKey, address, details.country, CHAIN_ID).catch(() => undefined);
  firstOpen(made.privateKey, password, true);
  return fromKey(made.privateKey, profile);
```

Edit 4. Replace:

```ts
      const key = await unlockAccount(local, password);
      return { kind: 'done', signer: await fromKey(key, { name: await nameFor(key, local.address, local.email), email: local.email }) };
```

with:

```ts
      const key = await unlockAccount(local, password);
      firstOpen(key, password);
      return { kind: 'done', signer: await fromKey(key, { name: await nameFor(key, local.address, local.email), email: local.email }) };
```

Edit 5. Replace:

```ts
      rememberName(adopted.address, legacy.profile.name);
      dropLegacy(legacy);
      return
```

with:

```ts
      rememberName(adopted.address, legacy.profile.name);
      dropLegacy(legacy);
      firstOpen(key, password);
      return
```

Edit 6. Replace:

```ts
  const signer = await fromKey(out.privateKey, { name: await nameFor(out.privateKey, out.address, step.email), email: step.email });
```

with:

```ts
  firstOpen(out.privateKey, step.password);
  const signer = await fromKey(out.privateKey, { name: await nameFor(out.privateKey, out.address, step.email), email: step.email });
```

Edit 7. Replace:

```ts
export async function signerFromHandoff(address: string, email: string, key: Uint8Array): Promise<Signer> {
  return fromKey(key, { name: await nameFor(key, address, email), email });
```

with:

```ts
export async function signerFromHandoff(address: string, email: string, key: Uint8Array): Promise<Signer> {
  look(key);
  return fromKey(key, { name: await nameFor(key, address, email), email });
```

Edit 8. Replace:

```ts
  const key = await unlockWithBiometrics(local.address);
  if (!key) return null;
  return fromKey
```

with:

```ts
  const key = await unlockWithBiometrics(local.address);
  if (!key) return null;
  look(key);
  return fromKey
```

Edit 9. Replace:

```ts
export function signOut(): void {
  // The account stays on this device, sealed: signing in again needs the password.
}
```

with:

```ts
export function signOut(): void {
  // The account stays on this device, sealed: signing in again needs the password.
  forgetPq();
}
```

`clients/app/src/App.tsx` (CRLF):

Edit 1. Replace:

```tsx
import { PasswordField } from '../../shared/account/PasswordField.tsx';
```

with:

```tsx
import { PasswordField } from '../../shared/account/PasswordField.tsx';
import { PqKeyBanner } from '../../shared/account/PqKeyBanner.tsx';
```

Edit 2. Replace:

```tsx
            <main className="screen">
              <ReceivePanel signer={signer} />
```

with:

```tsx
            <main className="screen">
              <PqKeyBanner className="notice" buttonClass="primary" fieldClass=""
                           onSignInWithYamale={canSignInWithYamale() ? () => signInWithYamale('/app/') : undefined} />
              <ReceivePanel signer={signer} />
```

In `deploy/nginx/yamale-apps.conf` (LF), after the line `location = /accounts/index.html { expires epoch; }`, add:

```nginx

# Pay's index, for the same reason: an old bundle still cached would open an
# account secret version 2 (65 bytes) as a wrong key and report a wrong
# password. `expires`, not add_header, as above.
location = /app/index.html { expires epoch; }
```

Jewels' index is already sent with `expires -1` (`deploy/yamale-us/gate/traceability.conf`); it needs nothing.

- [ ] **Step 6: The accounts page**

`clients/accounts/src/Reset.tsx` (LF):

Edit 1. Replace:

```tsx
import { startSignIn } from '../../shared/account/signin.ts';
```

with:

```tsx
import { startSignIn } from '../../shared/account/signin.ts';
import { backedUpElsewhere, startFirstOpen, type PqContext } from '../../shared/account/pqstate.ts';
```

Edit 2. Replace:

```tsx
const lang = () => document.documentElement.lang || 'en';
```

with:

```tsx
const lang = () => document.documentElement.lang || 'en';
/** The chain the accounts API signs for, as in every app. */
const CHAIN_ID = 'yamale-devnet-2';
/** The first open of post-quantum step 4 (shared/account/pqstate.ts) runs with this. */
export const pqContext = (services: Services): PqContext => ({ services, chainId: CHAIN_ID, lang: lang() });
```

Edit 3. Replace:

```tsx
    account = updateAccount({ protection: 'enrolled', resetCopy: true });
    setBusy(false); setPassword(''); setAgain('');
    onDone(account, claimed.key);
```

with:

```tsx
    account = updateAccount({ protection: 'enrolled', resetCopy: true });
    // The first open with the new password. A version 1 secret claimed here
    // is upgraded, and its back-up asks for one more code (the banner).
    const secret = await startFirstOpen(claimed.key, password, pqContext(services));
    if (secret !== claimed.key) claimed.key.fill(0);
    setBusy(false); setPassword(''); setAgain('');
    onDone(readAccount() ?? account, secret);
```

Edit 4. Replace:

```tsx
    try { key = await unlockAccount(account, current); } catch { setBusy(false); setError(t('accounts.fail.wrong')); return; }
    const out = await changePassword(services, account.email, key, current, password, { ...step, answer: answer.trim() }, lang());
    if (!out.ok) { key.fill(0); setBusy(false); setError(why(out)); return; }
    await resealAccount(key, password);
    updateAccount({ resetCopy: true });
    key.fill(0);
```

with:

```tsx
    try { key = await unlockAccount(account, current); } catch { setBusy(false); setError(t('accounts.fail.wrong')); return; }
    // The first open before the change, so the new holdings and reset copy
    // carry the post-quantum seed and its back-up needs no second code.
    const secret = await startFirstOpen(key, current, pqContext(services));
    if (secret !== key) key.fill(0);
    const out = await changePassword(services, account.email, secret, current, password, { ...step, answer: answer.trim() }, lang());
    if (!out.ok) { secret.fill(0); setBusy(false); setError(why(out)); return; }
    await resealAccount(secret, password);
    updateAccount({ resetCopy: true });
    await backedUpElsewhere(secret);
    secret.fill(0);
```

`clients/accounts/src/App.tsx` (CRLF):

Edit 1. Replace:

```tsx
import { PasswordField } from '../../shared/account/PasswordField.tsx';
```

with:

```tsx
import { PasswordField } from '../../shared/account/PasswordField.tsx';
import { PqKeyBanner } from '../../shared/account/PqKeyBanner.tsx';
import { staleHere, startFirstOpen } from '../../shared/account/pqstate.ts';
```

Edit 2. Replace:

```tsx
import { CancelReset, ChangePassword, ForgotPassword, leaveResetCopy } from './Reset.tsx';
```

with:

```tsx
import { CancelReset, ChangePassword, ForgotPassword, leaveResetCopy, pqContext } from './Reset.tsx';
```

Edit 3. Replace:

```tsx
    await adoptKey(out.privateKey, email, password);
    const account = updateAccount({ protection: 'enrolled' });
    setPassword('');
    setBusy(false);
    // Kept in memory for the hand-off that follows, so the app does not ask again.
    onDone(account, out.privateKey);
```

with:

```tsx
    await adoptKey(out.privateKey, email, password);
    updateAccount({ protection: 'enrolled' });
    // The first open, here too: this page hands its copy on to the apps, so it
    // should be the account as it is now (version 2 once it has its seed).
    const secret = await startFirstOpen(out.privateKey, password, pqContext(SERVICES));
    if (secret !== out.privateKey) out.privateKey.fill(0);
    setPassword('');
    setBusy(false);
    // Kept in memory for the hand-off that follows, so the app does not ask again.
    onDone(readAccount()!, secret);
```

Edit 4. Replace:

```tsx
  const [openKey, setOpenKey] = useState<Uint8Array | null>(null);

  function forget() {
```

with:

```tsx
  const [openKey, setOpenKey] = useState<Uint8Array | null>(null);
  // A copy here sealed as version 1 while the account's binding is active is
  // older than the account: handing it on would give the app the old one.
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (!account || openKey) { setStale(false); return; }
    let live = true;
    void staleHere(pqContext(SERVICES)).then((s) => { if (live) setStale(s); });
    return () => { live = false; };
  }, [account, openKey]);

  function forget() {
```

Edit 5. Replace:

```tsx
  } else if (request) {
    body = <Handoff account={account} request={request} openKey={openKey} onNotMe={forget} />;
```

with:

```tsx
  } else if (stale) {
    body = (<>
      <p className="note note--warn" role="status">{t('pq.staleHere')}</p>
      <button type="button" className="btn btn--primary" onClick={forget}>{t('pq.signInAgainHere')}</button>
    </>);
  } else if (request) {
    body = <Handoff account={account} request={request} openKey={openKey} onNotMe={forget} />;
```

Edit 6. Replace:

```tsx
          {back}
          {body}
```

with:

```tsx
          {back}
          <PqKeyBanner className="note note--warn" buttonClass="btn" fieldClass="field field--code" />
          {body}
```

- [ ] **Step 7: Run the checks and see them pass**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/sdk && node --experimental-strip-types --test src/catalogues.test.ts && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/app && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain && file clients/sdk/src/catalogues.ts clients/accounts/src/App.tsx clients/app/src/App.tsx clients/traceability/src/App.tsx
```

Expected: the Step 2 command now prints nothing; `catalogues.test.ts` passes (every locale carries every key); every suite passes and all four typechecks are clean; `file` reports "with CRLF line terminators" for the four files, never "CRLF, LF".

- [ ] **Step 8: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add clients/shared/account/PqKeyBanner.tsx clients/sdk/src/catalogues.ts clients/traceability/src/account/session.tsx clients/traceability/src/App.tsx clients/app/src/account.ts clients/app/src/App.tsx clients/accounts/src/App.tsx clients/accounts/src/Reset.tsx deploy/nginx/yamale-apps.conf
git commit -m "apps: Jewels, Pay and the accounts page run the first open whenever the password opens an account (looking only after biometrics or a hand-off), say where its quantum-safe key stands with the spec's four messages in five languages, ask for the second step to back it up, offer a fresh sign-in where the accounts page holds an older copy, and Pay's index is never cached"
```

---

### Task 8: Jewels card vault version 2 - seal, open, own-box upgrade and pinning

**Files:**
- Create: `clients/traceability/src/card/vaultpq.ts`
- Modify: `clients/traceability/src/card/vault.ts` (LF), `clients/traceability/src/card/vaultSync.ts` (LF), `clients/traceability/src/card/KeptCards.tsx` (LF), `clients/traceability/src/card/PrintCards.tsx` (LF), `clients/traceability/src/atelier/piece/AtelierJewel.tsx` (CRLF)
- Test: `clients/traceability/src/card/vaultpq.test.ts` (create)

**Interfaces:**
- Consumes: Task 1 (`verifyBinding`, `bindingDigest`, `bindingMatchesSeed`, `pqKeys`, `sealVaultBoxV2`, `openVaultBoxV2`, `vaultBoxVersion`), Task 2 (`secretSeed`, `signingKey`), Task 6 (`readBinding`, `BindingRead`), Task 7 (`PqVaultNotes`); `vault.ts` `sealCard`, `openCard`, `reconcile`, `cardKeyOf`, `VaultRead`.
- Produces (`vaultpq.ts`): `type Recipient = { box: 'v2'; xwing: Uint8Array } | { box: 'v1' } | { box: 'none' }`; `type PqNote = 'unchecked' | 'withdrawn'`; `interface Pins { get(address: string): string | null; set(address: string, digest: string): void }`; `browserPins(storage?): Pins`; `recipientFor(address: string, read: BindingRead, pins: Pins): { recipient: Recipient; note?: PqNote }`.
- Produces (`vault.ts`): `plan(read, cards, seal: (secret, key, jewelId, recipient) => string | null, upgrade?: { me: string; seal: (secret: Uint8Array, jewelId: string) => string }): VaultUpload[]`; `openCard` takes either secret version.
- Produces (`vaultSync.ts`): `interface VaultPq { withSecret: WithKey; read?: (address: string) => Promise<BindingRead>; pins?: Pins }`; `syncVault(withKey, me, jewelerId, jewelIds, fresh?, pq?: VaultPq): Promise<VaultSync>`; `VaultSync` success gains `notes: PqNote[]`.

- [ ] **Step 1: Write the failing test**

Create `clients/traceability/src/card/vaultpq.test.ts`:

```ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { secp256k1 } from '@noble/curves/secp256k1';

import { addressOfPublicKey } from '../../../sdk/src/jewel.ts';
import { pqKeys, signBinding, type Binding } from '../../../sdk/src/pqbinding.ts';
import { openVaultBoxV2, sealVaultBoxV2, VAULT_BOX_V1_CHARS, VAULT_BOX_V2_CHARS } from '../../../sdk/src/vaultbox.ts';
import type { BindingRead } from '../../../shared/account/pqclient.ts';
import { cardKeyOf, openCard, plan, reconcile, sealCard, type VaultRead } from './vault.ts';
import { recipientFor, type Pins } from './vaultpq.ts';

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
function account(n: number) {
  const priv = new Uint8Array(32).fill(n);
  const pub = secp256k1.getPublicKey(priv, true);
  const seed = new Uint8Array(32).fill(n + 100);
  const address = addressOfPublicKey(pub);
  return { priv, pub, seed, address, member: { address, key: b64(pub) }, binding: signBinding(priv, seed) };
}
function pins(): Pins & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: (a) => map.get(a) ?? null, set: (a, d) => { map.set(a, d); } };
}
const active = (b: Binding): BindingRead => ({ state: 'active', binding: b, expiresAt: 0 });
const card = new Uint8Array(32).fill(9);

const shop = account(1);
const staff = account(2);

test('an active binding that checks out gets a version 2 box, and is pinned', () => {
  const p = pins();
  const r = recipientFor(staff.address, active(staff.binding), p);
  assert.equal(r.recipient.box, 'v2');
  assert.equal(r.note, undefined);
  assert.equal(p.map.size, 1);
  const box = sealVaultBoxV2(card, (r.recipient as { xwing: Uint8Array }).xwing, '7', staff.address);
  assert.equal(box.length, VAULT_BOX_V2_CHARS);
  assert.deepEqual(openVaultBoxV2(box, pqKeys(staff.seed).xwingSeed, '7', staff.address), card);
});

test('no binding, or a pending one, keeps the old box', () => {
  assert.deepEqual(recipientFor(staff.address, { state: 'none' }, pins()), { recipient: { box: 'v1' } });
  assert.deepEqual(recipientFor(staff.address, { state: 'pending', binding: staff.binding, expiresAt: 0 }, pins()), { recipient: { box: 'v1' } });
  assert.deepEqual(recipientFor(staff.address, { state: 'unreachable', detail: 'x' }, pins()), { recipient: { box: 'none' } });
});

test('a binding that does not check out keeps the old box and says so', () => {
  const forged = { ...staff.binding, xwing_public_key: shop.binding.xwing_public_key };
  assert.deepEqual(recipientFor(staff.address, active(forged), pins()), { recipient: { box: 'v1' }, note: 'unchecked' });
  // Another member's binding presented for this one.
  assert.deepEqual(recipientFor(staff.address, active(shop.binding), pins()), { recipient: { box: 'v1' }, note: 'unchecked' });
});

test('a pinned key the server stops showing, or swaps, seals nothing', () => {
  const p = pins();
  recipientFor(staff.address, active(staff.binding), p);
  const other = signBinding(staff.priv, new Uint8Array(32).fill(77));
  assert.deepEqual(recipientFor(staff.address, active(other), p), { recipient: { box: 'none' }, note: 'withdrawn' });
  assert.deepEqual(recipientFor(staff.address, { state: 'none' }, p), { recipient: { box: 'none' }, note: 'withdrawn' });
  assert.equal(recipientFor(staff.address, active(staff.binding), p).recipient.box, 'v2', 'the pinned one is still fine');
});

test('a member nothing is sealed to is left out, and the others still get theirs', () => {
  const read: VaultRead = { members: [shop.member, staff.member], cards: {} };
  const up = plan(read, new Map([['7', card]]), (s, k, id, who) => (who === staff.address ? null : sealCard(s, k, id, who)));
  assert.deepEqual(Object.keys(up[0].body.boxes), [shop.address]);
});

test('this member\'s own version 1 box is upgraded, and only its own', () => {
  const v1 = sealCard(card, shop.pub, '7', shop.address);
  assert.equal(v1.length, VAULT_BOX_V1_CHARS);
  const read: VaultRead = { members: [shop.member, staff.member],
    cards: { '7': { card_key: cardKeyOf(card), box: v1, holders: [shop.address, staff.address] } } };
  const xwing = pqKeys(shop.seed).xwingPublicKey;
  const up = plan(read, new Map([['7', card]]), () => 'never', { me: shop.address, seal: (s, id) => sealVaultBoxV2(s, xwing, id, shop.address) });
  assert.equal(up.length, 1);
  assert.deepEqual(Object.keys(up[0].body.boxes), [shop.address]);
  assert.equal(up[0].body.boxes[shop.address].length, VAULT_BOX_V2_CHARS);
  // Already version 2: nothing to send.
  const done: VaultRead = { ...read, cards: { '7': { ...read.cards['7'], box: up[0].body.boxes[shop.address] } } };
  assert.deepEqual(plan(done, new Map([['7', card]]), () => 'never', { me: shop.address, seal: () => 'never' }), []);
});

test('a version 2 box from the vault is kept when it opens to its recorded key', () => {
  const box = sealVaultBoxV2(card, pqKeys(shop.seed).xwingPublicKey, '7', shop.address);
  const read: VaultRead = { members: [], cards: { '7': { card_key: cardKeyOf(card), box, holders: [shop.address] } } };
  const open = (b: string, id: string) => openVaultBoxV2(b, pqKeys(shop.seed).xwingSeed, id, shop.address);
  assert.deepEqual(reconcile(read, ['7'], () => null, open).get('7'), card);
  // The old opener does not open it, and the result is simply no card.
  assert.equal(reconcile(read, ['7'], () => null, (b, id) => openCard(b, shop.priv, id, shop.address)).size, 0);
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `cd /d/Sermium/Yamale/Blockchain/clients/traceability && node --experimental-strip-types --test src/card/vaultpq.test.ts`
Expected: FAIL, `ERR_MODULE_NOT_FOUND` for `src/card/vaultpq.ts`.

- [ ] **Step 3: Create `clients/traceability/src/card/vaultpq.ts`**

```ts
/**
 * The card vault, version 2 (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * section 5): to whom a card is sealed with X-Wing, to whom it stays sealed the
 * old way, and to whom it is not sealed at all this round.
 *
 * A member's X-Wing key comes from their binding at the traceability API, and
 * is used only when the binding is active and both of its signatures check
 * out for that member's address. The first such key seen for a colleague is
 * remembered (pinned) in this browser; a server that later shows another key,
 * or none, for the same colleague is not believed, and nothing is sealed to
 * that colleague until a person looks into it.
 */

import { bindingDigest, verifyBinding } from '../../../sdk/src/pqbinding.ts';
import type { BindingRead } from '../../../shared/account/pqclient.ts';

/** How one member's box is sealed this round. */
export type Recipient =
  | { box: 'v2'; xwing: Uint8Array }
  | { box: 'v1' }
  /** Not sealed this round: the binding could not be read, or the pinned key is gone. */
  | { box: 'none' };

export type PqNote = 'unchecked' | 'withdrawn';

/** The colleagues' keys this browser has trusted: address to binding digest. */
export interface Pins {
  get(address: string): string | null;
  set(address: string, digest: string): void;
}

const PINS = 'yamale.pq.pins';

export function browserPins(storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): Pins {
  const all = (): Record<string, string> => {
    try {
      const v = JSON.parse(storage.getItem(PINS) ?? '{}');
      return v && typeof v === 'object' ? v as Record<string, string> : {};
    } catch {
      return {};
    }
  };
  return {
    get: (a) => all()[a] ?? null,
    set: (a, d) => { storage.setItem(PINS, JSON.stringify({ ...all(), [a]: d })); },
  };
}

/** One member's box, from what the API says of their binding and what this browser pinned. */
export function recipientFor(address: string, read: BindingRead, pins: Pins): { recipient: Recipient; note?: PqNote } {
  const pinned = pins.get(address);
  if (read.state === 'unreachable') return { recipient: { box: 'none' } };
  if (read.state === 'active') {
    const check = verifyBinding(read.binding, address);
    const digest = bindingDigest(read.binding);
    if (check.ok && digest) {
      if (pinned && pinned !== digest) return { recipient: { box: 'none' }, note: 'withdrawn' };
      if (!pinned) pins.set(address, digest);
      return { recipient: { box: 'v2', xwing: check.xwingPublicKey } };
    }
    if (pinned) return { recipient: { box: 'none' }, note: 'withdrawn' };
    return { recipient: { box: 'v1' }, note: 'unchecked' };
  }
  // None, or pending: the old box, unless this browser had trusted a key for them.
  if (pinned) return { recipient: { box: 'none' }, note: 'withdrawn' };
  return { recipient: { box: 'v1' } };
}
```

- [ ] **Step 4: The plan, the opener and the sync**

`clients/traceability/src/card/vault.ts` (LF), first:

Edit 1. Replace:

```ts
import { addressOfPublicKey, compressedPublicKey, toHex } from '../../../sdk/src/jewel.ts';
```

with:

```ts
import { addressOfPublicKey, compressedPublicKey, toHex } from '../../../sdk/src/jewel.ts';
import { vaultBoxVersion } from '../../../sdk/src/vaultbox.ts';
```

Edit 2. Replace:

```ts
/** The boxes to upload: for each card known here, one per member who lacks it and whose key checks out. */
export function plan(read: VaultRead, cards: Map<string, Uint8Array>,
  seal: (secret: Uint8Array, key: Uint8Array, jewelId: string, recipient: string) => string): VaultUpload[] {
```

with:

```ts
/**
 * The boxes to upload: for each card known here, one per member who lacks it
 * and whose key checks out. `seal` returns null for a member nothing is to be
 * sealed to this round (vaultpq.ts). With `upgrade`, this member's own box,
 * still version 1, is replaced by a version 2 one: the only box the server
 * lets a member replace (tools/traceabilityapi/cardvault.go).
 */
export function plan(read: VaultRead, cards: Map<string, Uint8Array>,
  seal: (secret: Uint8Array, key: Uint8Array, jewelId: string, recipient: string) => string | null,
  upgrade?: { me: string; seal: (secret: Uint8Array, jewelId: string) => string }): VaultUpload[] {
```

Edit 3. Replace:

```ts
    for (const m of members) {
      if (!holders.has(m.address)) boxes[m.address] = seal(secret, m.key, jewelId, m.address);
    }
```

with:

```ts
    for (const m of members) {
      if (holders.has(m.address)) continue;
      const box = seal(secret, m.key, jewelId, m.address);
      if (box !== null) boxes[m.address] = box;
    }
    if (upgrade && holders.has(upgrade.me) && entry?.box && vaultBoxVersion(entry.box) === 1) {
      boxes[upgrade.me] = upgrade.seal(secret, jewelId);
    }
```

then, in the same file:

Edit 1. Replace:

```ts
  const epk = raw.slice(0, 33);
    const shared = secp256k1.getSharedSecret(accountKey, epk, true).slice(1);
```

with:

```ts
  const epk = raw.slice(0, 33);
    const shared = secp256k1.getSharedSecret(signingKey(accountKey), epk, true).slice(1);
```

Edit 2. Replace:

```ts
import { vaultBoxVersion } from '../../../sdk/src/vaultbox.ts';
```

with:

```ts
import { vaultBoxVersion } from '../../../sdk/src/vaultbox.ts';
import { signingKey } from '../../../sdk/src/accountsecret.ts';
```

`clients/traceability/src/card/vaultSync.ts` (LF):

Edit 1. Replace:

```ts
import { putVault, readVault } from '../api.ts';
import { CHAIN_ID } from '../config.ts';
import { keepCard, keptCard } from './cards.ts';
import { cardKeyOf, openCard, plan, reconcile, sealCard } from './vault.ts';

type WithKey = <T>(use: (key: Uint8Array) => T) => T;

export type VaultSync = { ok: true; received: number; shared: number } | { ok: false; detail: string };

export async function syncVault(withKey: WithKey, me: string, jewelerId: string, jewelIds: string[],
  fresh: ReadonlySet<string> = new Set()): Promise<VaultSync> {
  try {
    const read = await withKey((k) => readVault(k, jewelerId, CHAIN_ID));
    if (!read.ok) return { ok: false, detail: read.error || `HTTP ${read.status}` };
    const cards = reconcile(read.value, jewelIds, (id) => keptCard(id),
      (box, id) => withKey((k) => openCard(box, k, id, me)), fresh);
```

with:

```ts
import { putVault, readVault } from '../api.ts';
import { CHAIN_ID } from '../config.ts';
import { keepCard, keptCard } from './cards.ts';
import { cardKeyOf, openCard, plan, reconcile, sealCard } from './vault.ts';
import { browserPins, recipientFor, type Pins, type PqNote, type Recipient } from './vaultpq.ts';
import { secretSeed } from '../../../sdk/src/accountsecret.ts';
import { bindingMatchesSeed, pqKeys } from '../../../sdk/src/pqbinding.ts';
import { openVaultBoxV2, sealVaultBoxV2, vaultBoxVersion } from '../../../sdk/src/vaultbox.ts';
import { readBinding, type BindingRead } from '../../../shared/account/pqclient.ts';

type WithKey = <T>(use: (key: Uint8Array) => T) => T;

export type VaultSync = { ok: true; received: number; shared: number; notes: PqNote[] } | { ok: false; detail: string };

/** Version 2 boxes need the whole account secret (session.withSecret); without it, version 1 only. */
export interface VaultPq {
  withSecret: WithKey;
  read?: (address: string) => Promise<BindingRead>;
  pins?: Pins;
}

export async function syncVault(withKey: WithKey, me: string, jewelerId: string, jewelIds: string[],
  fresh: ReadonlySet<string> = new Set(), pq?: VaultPq): Promise<VaultSync> {
  try {
    const read = await withKey((k) => readVault(k, jewelerId, CHAIN_ID));
    if (!read.ok) return { ok: false, detail: read.error || `HTTP ${read.status}` };
    const open = (box: string, id: string): Uint8Array | null => {
      if (vaultBoxVersion(box) === 2) {
        if (!pq) return null;
        return pq.withSecret((s) => {
          const seed = secretSeed(s);
          if (!seed) return null;
          const keys = pqKeys(seed);
          try {
            return openVaultBoxV2(box, keys.xwingSeed, id, me);
          } finally {
            keys.xwingSeed.fill(0); keys.mldsaSeed.fill(0); keys.mldsaSecretKey.fill(0);
          }
        });
      }
      return withKey((k) => openCard(box, k, id, me));
    };
    const cards = reconcile(read.value, jewelIds, (id) => keptCard(id), open, fresh);
```

Edit 2. Replace:

```ts
    let shared = 0;
    for (const u of plan(read.value, cards, sealCard)) {
      const r = await withKey((k) => putVault(k, jewelerId, u.jewelId, u.body, CHAIN_ID));
      if (r.ok) shared += Object.keys(u.body.boxes).length;
    }
    return { ok: true, received, shared };
```

with:

```ts
    // Each member's box this round, from their binding (vaultpq.ts).
    const notes = new Set<PqNote>();
    const recipients = new Map<string, Recipient>();
    let upgrade: { me: string; seal: (secret: Uint8Array, jewelId: string) => string } | undefined;
    if (pq) {
      const readOne = pq.read ?? ((a: string) => readBinding(a));
      const pins = pq.pins ?? browserPins();
      for (const m of read.value.members) {
        const b = await readOne(m.address);
        const r = recipientFor(m.address, b, pins);
        recipients.set(m.address, r.recipient);
        if (r.note) notes.add(r.note);
        // This member's own boxes go to version 2 once its own binding is
        // active and this copy holds the seed it binds.
        if (m.address === me && r.recipient.box === 'v2' && b.state === 'active') {
          const xwing = r.recipient.xwing;
          const holdsSeed = pq.withSecret((s) => { const seed = secretSeed(s); return !!seed && bindingMatchesSeed(b.binding, seed); });
          if (holdsSeed) upgrade = { me, seal: (secret, jewelId) => sealVaultBoxV2(secret, xwing, jewelId, me) };
        }
      }
    }
    const seal = (secret: Uint8Array, key: Uint8Array, jewelId: string, recipient: string): string | null => {
      const r = pq ? recipients.get(recipient) ?? { box: 'none' as const } : { box: 'v1' as const };
      if (r.box === 'v2') return sealVaultBoxV2(secret, r.xwing, jewelId, recipient);
      if (r.box === 'v1') return sealCard(secret, key, jewelId, recipient);
      return null;
    };
    let shared = 0;
    for (const u of plan(read.value, cards, seal, upgrade)) {
      const r = await withKey((k) => putVault(k, jewelerId, u.jewelId, u.body, CHAIN_ID));
      if (r.ok) shared += Object.keys(u.body.boxes).length;
    }
    return { ok: true, received, shared, notes: [...notes] };
```

- [ ] **Step 5: The three callers, and the notes on the cards page**

`clients/traceability/src/card/KeptCards.tsx` (LF):

Edit 1. Replace:

```tsx
import { syncVault, type VaultSync } from './vaultSync.ts';
```

with:

```tsx
import { syncVault, type VaultSync } from './vaultSync.ts';
import { PqVaultNotes } from '../../../shared/account/PqKeyBanner.tsx';
```

Edit 2. Replace:

```tsx
    syncVault(session.withKey, session.address, shop.jewelerId, withCard.split(',')).then((r) => { if (live) setVault(r); });
```

with:

```tsx
    syncVault(session.withKey, session.address, shop.jewelerId, withCard.split(','), new Set(), { withSecret: session.withKey })
      .then((r) => { if (live) setVault(r); });
```

Edit 3. Replace:

```tsx
        {vault && vault !== 'running' && !vault.ok && <p className="note note--warn" role="alert">{t('traceability.cardVaultFailed')}</p>}
```

with:

```tsx
        {vault && vault !== 'running' && !vault.ok && <p className="note note--warn" role="alert">{t('traceability.cardVaultFailed')}</p>}
        {vault && vault !== 'running' && vault.ok && <PqVaultNotes notes={vault.notes} className="note note--warn" />}
```

`clients/traceability/src/card/PrintCards.tsx` (LF):

Edit 1. Replace:

```tsx
      await syncVault(session.withKey, session.address, shop.jewelerId, ids, new Set(ids));
```

with:

```tsx
      await syncVault(session.withKey, session.address, shop.jewelerId, ids, new Set(ids), { withSecret: session.withKey });
```

`clients/traceability/src/atelier/piece/AtelierJewel.tsx` (CRLF):

Edit 1. Replace:

```tsx
    syncVault(session.withKey, session.address, shopId, [id]).then((r) => { if (live && r.ok) setFetched((n) => n + 1); });
```

with:

```tsx
    syncVault(session.withKey, session.address, shopId, [id], new Set(), { withSecret: session.withKey })
      .then((r) => { if (live && r.ok) setFetched((n) => n + 1); });
```

- [ ] **Step 6: Run the tests and see them pass**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/traceability && node --experimental-strip-types --test src/card/vault.test.ts src/card/vaultpq.test.ts
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm test && npm run typecheck
```

Expected: 14/14 (7 existing vault tests, 7 new); the whole suite passes and the typecheck is clean.

- [ ] **Step 7: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add clients/traceability/src/card/vaultpq.ts clients/traceability/src/card/vaultpq.test.ts clients/traceability/src/card/vault.ts clients/traceability/src/card/vaultSync.ts clients/traceability/src/card/KeptCards.tsx clients/traceability/src/card/PrintCards.tsx clients/traceability/src/atelier/piece/AtelierJewel.tsx
git commit -m "jewels: card vault version 2 - a card is sealed with X-Wing to each colleague whose active binding verifies (both signatures and a usable key), the old way to the others, to nobody whose pinned key the server stopped showing; version 2 boxes open with the account's seed, and a member's own version 1 boxes are upgraded once its binding is active"
```

---

### Task 9: The operator's clear, and the docs

**Files:**
- Create: `deploy/yamale-us/traceability/pq-binding-clear` (LF, executable)
- Modify: `.gitattributes` (CRLF), `deploy/yamale-us/traceability/install-traceability.sh` (LF), `docs/scope/gaps.md` (CRLF), `docs/superpowers/specs/2026-12-03-post-quantum-design.md` (CRLF)
- Test: the script, run against a temporary directory

**Interfaces:**
- Consumes: Task 4's storage, `<dir>/pqbinding/<address>.json`, on yamale-us under `/var/lib/yamale-traceability`.
- Produces: `/opt/yamale/bin/pq-binding-clear <address> <reason…>` once installed; it moves the file to `<file>.cleared-<UTC yyyymmddHHMM>` and appends `<UTC time> <address> cleared by <sudo user>: <reason>` to `<dir>/pqbinding/cleared.log`. `PQ_BINDING_DIR` overrides the directory (for the test only).

- [ ] **Step 1: Write the failing test**

```bash
cd /d/Sermium/Yamale/Blockchain
D=$(mktemp -d) && A=yml1l3e9pgs3mmwuwrh95fecme0s0qtn28803u30cs && echo '{}' > "$D/$A.json"
PQ_BINDING_DIR=$D bash deploy/yamale-us/traceability/pq-binding-clear "$A" lost both devices; echo "exit $?"; ls "$D"
```

- [ ] **Step 2: Run it and see it fail**

Expected: `bash: deploy/yamale-us/traceability/pq-binding-clear: No such file or directory`, `exit 127`, and `ls` still lists only `<address>.json`.

- [ ] **Step 3: Write the script**

Create `deploy/yamale-us/traceability/pq-binding-clear` with the Write tool (it contains a backslash; never a heredoc), then `chmod +x` it and `git update-index --chmod=+x` after adding it:

```bash
#!/usr/bin/env bash
# pq-binding-clear <address> <reason…>: the operator clears an account's post-quantum binding.
#
# An active binding is never replaced through the API (tools/traceabilityapi
# pqbinding.go): the seed travels inside the account, so a person who loses it
# loses the account's key too, and there is nothing to rotate to. When an
# operator has established out of band that a binding must go, this moves its
# file aside and records who asked and why. Nothing is deleted. The account's
# next first open then claims a new binding.
#
#   ssh -t yamale-us sudo /opt/yamale/bin/pq-binding-clear yml1... lost both devices before the backup
#
# Colleagues' browsers that pinned the old key refuse to seal to the account
# until their pin is cleared (clients/traceability/src/card/vaultpq.ts).
set -euo pipefail
[ $# -ge 2 ] || { echo "usage: pq-binding-clear <address> <reason…>" >&2; exit 2; }
ADDR=$1
shift
REASON=$*
DIR=${PQ_BINDING_DIR:-/var/lib/yamale-traceability/pqbinding}
[[ $ADDR =~ ^yml1[02-9ac-hj-np-z]{38,58}$ ]] || { echo "not a yml address: $ADDR" >&2; exit 2; }
F="$DIR/$ADDR.json"
[ -f "$F" ] || { echo "no binding is recorded for $ADDR" >&2; exit 1; }
STAMP=$(date -u +%Y%m%d%H%M)
[ ! -e "$F.cleared-$STAMP" ] || { echo "$F.cleared-$STAMP exists; wait a minute and run it again" >&2; exit 1; }
mv "$F" "$F.cleared-$STAMP"
printf '%s %s cleared by %s: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$ADDR" "${SUDO_USER:-$(id -un)}" "$REASON" >> "$DIR/cleared.log"
if [ "$(id -u)" = 0 ]; then
  chown yamale-traceability:yamale-traceability "$DIR/cleared.log"
  chmod 600 "$DIR/cleared.log"
fi
echo "cleared: $ADDR (kept as $F.cleared-$STAMP)"
```

Pin its line endings in `.gitattributes` (CRLF), after the `jewel-admit` rule:

```gitattributes
deploy/yamale-us/traceability/jewel-admit  text eol=lf
deploy/yamale-us/traceability/pq-binding-clear  text eol=lf
```

(The first line is the existing anchor; add only the second.)

Ship it with the API in `deploy/yamale-us/traceability/install-traceability.sh` (LF). Replace:

```bash
  for sc in scripts/devnet/jewel-lib.sh scripts/devnet/traceability-admit.sh deploy/yamale-us/traceability/jewel-admit; do
```

with:

```bash
  for sc in scripts/devnet/jewel-lib.sh scripts/devnet/traceability-admit.sh deploy/yamale-us/traceability/jewel-admit deploy/yamale-us/traceability/pq-binding-clear; do
```

Replace:

```bash
  cp scripts/devnet/jewel-lib.sh scripts/devnet/traceability-admit.sh deploy/yamale-us/traceability/jewel-admit "$T/"
```

with:

```bash
  cp scripts/devnet/jewel-lib.sh scripts/devnet/traceability-admit.sh deploy/yamale-us/traceability/jewel-admit deploy/yamale-us/traceability/pq-binding-clear "$T/"
```

Replace:

```bash
  sudo install -o root -g root -m 755 "$S/jewel-admit" "$S/jewel-lib.sh" "$S/traceability-admit.sh" /opt/yamale/bin/
```

with:

```bash
  sudo install -o root -g root -m 755 "$S/jewel-admit" "$S/jewel-lib.sh" "$S/traceability-admit.sh" "$S/pq-binding-clear" /opt/yamale/bin/
```

And in the script's header comment, the `--api` line list, replace `and the jewel-admit wrapper with its scripts.` with `the jewel-admit wrapper with its scripts, and pq-binding-clear.`

- [ ] **Step 4: Run the test and see it pass**

```bash
cd /d/Sermium/Yamale/Blockchain
bash -n deploy/yamale-us/traceability/pq-binding-clear && echo syntax-ok
D=$(mktemp -d) && A=yml1l3e9pgs3mmwuwrh95fecme0s0qtn28803u30cs && echo '{}' > "$D/$A.json"
PQ_BINDING_DIR=$D bash deploy/yamale-us/traceability/pq-binding-clear "$A" lost both devices; echo "exit $?"; ls "$D"; cat "$D/cleared.log"
PQ_BINDING_DIR=$D bash deploy/yamale-us/traceability/pq-binding-clear "$A" again; echo "exit $?"
PQ_BINDING_DIR=$D bash deploy/yamale-us/traceability/pq-binding-clear not-an-address x; echo "exit $?"
LC_ALL=C tr -dc '\r' < deploy/yamale-us/traceability/pq-binding-clear | wc -c
git check-attr eol -- deploy/yamale-us/traceability/pq-binding-clear
```

Expected: `syntax-ok`; `cleared: … (kept as ….cleared-<yyyymmddHHMM>)`, `exit 0`, `ls` lists `cleared.log` and the `.cleared-…` file and no `.json`, and the log line names the user and the reason; then `no binding is recorded for …` with `exit 1`; `not a yml address: not-an-address` with `exit 2`; `0` carriage returns; `eol: lf`.

- [ ] **Step 5: The backlog row**

`docs/scope/gaps.md` is CRLF. With the Edit tool, after the row that begins `| Post-quantum step 3: hand-off, escrow spec, card vault |` (near line 376), add this row:

```markdown
| Post-quantum step 4, part one: account secret, bindings, card vault version 2 | Every account carries a post-quantum seed (account secret version 2: `0x02`, key, seed) in the device seal, the holdings, the reset copy, the hand-off and the biometric copy; the first open claims a binding of the address to X-Wing and ML-DSA-65 keys, signed now with secp256k1, pending for seven days then active at the traceability API; Jewels seals card vault boxes version 2 to colleagues whose active binding verifies, pins their keys, and upgrades its own boxes | **built and tested, not deployed** (plan `docs/superpowers/plans/2026-12-12-pq-step4-account-secret.md`): API (bindings, per-version vault boxes), custodian (81-byte reset copies), accounts page, Pay, Jewels. Enrolled accounts finish their back-up only once the recovery service on the Pi returns, about 2027-01-10; their vault boxes stay version 1 until then. Operator clear: `pq-binding-clear`. No chain change |
```

- [ ] **Step 6: The Built note**

`docs/superpowers/specs/2026-12-03-post-quantum-design.md` is CRLF. With the Edit tool, after the line

```markdown
- **The card vault moves here from step 3:** its KEM key will come from the new post-quantum account secret, not from the secp256k1 account key.
```

add:

```markdown

**Part one built (plan `docs/superpowers/plans/2026-12-12-pq-step4-account-secret.md`, spec `docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md`). Not deployed.**

- The account secret version 2 (`0x02 || key || seed`, 65 bytes) is in
  `clients/sdk/src/accountsecret.ts`; every format that carries an account
  reads both versions, and new accounts are made with their seed.
- The seed gives an X-Wing and an ML-DSA-65 key by HKDF
  (`clients/sdk/src/pqbinding.ts`). The binding of the address to both is
  signed with secp256k1 and ML-DSA-65 and kept by the traceability API at
  `/v1/pq/binding` (`tools/traceabilityapi/pqbinding.go`): pending for seven
  days, then active for good. Vectors: `testdata/vectors/pq-account.json`.
- The first open (`clients/shared/account/pqfirstopen.ts`) gives an existing
  account its seed: first open wins, and an enrolled account backs the seed up
  with its second step before the binding becomes active.
- The card vault is on version 2 boxes (X-Wing, 1,181 bytes) for every member
  whose active binding verifies, with keys pinned per browser; the API lets a
  member replace only its own version 1 box.
- Deploy: the API first, then the custodian (its reset copy check was widened),
  then the accounts page, then Pay and Jewels.
```

- [ ] **Step 7: Check the docs' line endings**

Run: `cd /d/Sermium/Yamale/Blockchain && file docs/scope/gaps.md docs/superpowers/specs/2026-12-03-post-quantum-design.md .gitattributes && git diff --stat -- docs/scope/gaps.md docs/superpowers/specs/2026-12-03-post-quantum-design.md .gitattributes deploy/yamale-us/traceability/install-traceability.sh`
Expected: each "with CRLF line terminators" (never "CRLF, LF"); the stat shows only the added lines (1 for gaps.md, about 24 for the spec, 1 for `.gitattributes`, 4 lines changed in the install script).

- [ ] **Step 8: Commit**

```bash
cd /d/Sermium/Yamale/Blockchain
git add deploy/yamale-us/traceability/pq-binding-clear .gitattributes deploy/yamale-us/traceability/install-traceability.sh docs/scope/gaps.md docs/superpowers/specs/2026-12-03-post-quantum-design.md
git update-index --chmod=+x deploy/yamale-us/traceability/pq-binding-clear
git commit -m "ops: pq-binding-clear, the operator's only way to clear an account's post-quantum binding (moved aside with who and why, nothing deleted), shipped LF with the API; docs: gaps row and Built note for post-quantum step 4 part one"
```

---

### Task 10: Verify everything affected

**Files:** none changed.

**Interfaces:**
- Consumes: Tasks 1 to 9.
- Produces: a report of each command's result. No deployment.

- [ ] **Step 1: Nothing outside the scope changed**

Run: `cd /d/Sermium/Yamale/Blockchain && git diff --name-only bebf976 -- x/ proto/ app/ cmd/ go.mod go.sum`
Expected: no output.

- [ ] **Step 2: Every suite and typecheck**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/sdk && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/wallet && node --experimental-strip-types --test src/account/*.test.ts && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/app && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm test && npm run typecheck
cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH" && go test ./tools/traceabilityapi/ ./tools/custodian/ && go vet ./tools/traceabilityapi/ ./tools/custodian/
```

Expected: every suite PASS and every typecheck clean. If Windows app-control refuses a Go test binary (`fork/exec … stratégie de contrôle`), report it as policy and do not change code.

- [ ] **Step 3: Build the three apps**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/accounts && npm run build
cd /d/Sermium/Yamale/Blockchain/clients/traceability && npm run build
cd /d/Sermium/Yamale/Blockchain/clients/app && npm run build
```

Expected: each writes `dist/` (ignored) without errors; note the bundle sizes Vite prints (ML-DSA adds to each).

- [ ] **Step 4: Check the tree and stop**

Run: `cd /d/Sermium/Yamale/Blockchain && git status --short && git log --oneline -10 && git log -9 --format=%B | grep -ci "co-authored\|signed-off"`
Expected: no tracked file modified (the untracked `clients/.impeccable/` and `joa-pieces-example.csv` may remain); nine new commits on top of `bebf976`; the trailer count prints `0`.

Report the results.

---

## Deployment (owner's go-ahead, not part of execution)

Spec section 8, each step with the owner's go-ahead:

1. **The traceability API** first (`install-traceability.sh --api`): the binding endpoints, the vault's per-version check, and `pq-binding-clear`. Older apps do not call the new endpoints, and their version 1 boxes still pass. The new `location /api/accounts/v1/pq/binding` in `yamale-account.conf` goes with it.
2. **The custodian**, because its reset-copy check was widened (Task 3). The recovery service on the Pi gets the same build when it returns (about 2027-01-10).
3. **The accounts page, then Pay and Jewels.** First add `expires epoch` for Pay's `index.html` (Task 7; Jewels' already has `expires -1`). After the Jewels directory swap, run `sudo docker restart yamale-gate-nginx-1`: the gate mounts `/srv/traceability` itself.

None of this touches the chain or `blockchaind`, so it is outside the freeze on devnet-2 binaries. After deployment, the spec's live check: the shop's two members and its seven cards (each member's binding state, each member's boxes, and the version 1 to 2 upgrade on the next vault open). Unenrolled accounts can be checked at once; enrolled ones finish when the Pi returns.

## Self-review

- **Spec coverage.** Section 1 (seed, HKDF, keys): Task 1. Section 2 (secret version 2 in the device seal, holdings, reset copy, hand-off; signing key everywhere): Task 2, with the custodian's size check in Task 3 and the biometric copy added. Section 3 (binding message, two signatures, storage, endpoints, server checks, browser checks, states table, operator clear): Tasks 1, 4, 9. Section 4 (first open, steps 1-5, unenrolled, lost claim, Pi off): Tasks 6, 7. Section 5 (box, per-version server check, decision B exception, pinning): Tasks 1, 5, 8. Section 6 (four messages, disclosure): Task 7. Section 7 (shared vectors with encapsulation randomness, Go table and sizes, TypeScript branches): Tasks 1, 3, 4, 5, 6, 8. Section 8: the Deployment section.
- **Placeholder scan.** No placeholders; every step has its code or text; no step refers to another task's code without naming it in Interfaces.
- **Type consistency.** `Binding` (Task 1) is the JSON of Go's `pqBinding` (Task 4), proven by the shared vector test; `BindingRead` (Task 6) feeds `recipientFor` (Task 8); `startFirstOpen` returns the array it was given when nothing changed, which `session.tsx`, `account.ts`, `App.tsx` and `Reset.tsx` compare by identity; `plan()`'s sealer may return `null`, and `vault.test.ts`'s existing sealers (returning strings) still type-check.
- **Verified before writing.** Every TypeScript file and edit above was applied to a scratch copy of `clients/` and run: the sdk, wallet, shared, Jewels and Pay suites passed and the sdk, Jewels, Pay and accounts typechecks were clean. The Go files and edits were applied to a scratch copy of the module and `go test` passed for both packages, including the TypeScript vectors read by Go. Not verified: the apps in a browser, the Vite builds, and nginx on yamale-us.
