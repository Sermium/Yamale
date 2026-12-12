# Post-quantum step 4, part one: the account's post-quantum secret and card vault version 2

Status: approved in conversation 2026-12-12, for review as written. Nothing here
is built.

This is the first spec of step 4 in `2026-12-03-post-quantum-design.md`. Step 4
splits into four parts:

1. a post-quantum secret added to every account;
2. card vault version 2, built on it;
3. hybrid secp256k1 + ML-DSA signatures on requests to our own services;
4. the chain, on paper only.

This spec covers parts 1 and 2. Parts 3 and 4 get their own specs.

## Why this part, and why now

The card vault is the one place left where something kept today can be read
later. Its boxes are secp256k1 ECDH, and a card's secret lives until the piece
is sold. Step 3 deferred it because a vault key derived from the account key
protects nothing: that key's public half is on chain, so a quantum attacker who
recovers it would derive the vault key too.

The vault therefore needs a secret that has nothing to do with the secp256k1
key. Every later part of step 4 needs the same secret, so it is built once,
here.

Registering the new keys **now** is what makes them worth having. A binding of
address to post-quantum keys, signed today with a secp256k1 key that nobody can
forge yet, stays trustworthy after secp256k1 falls. The same binding made later
could be forged.

## Measured 2026-12-12

- The custodian holds 9 enrolled accounts.
- The card vault holds one shop: 2 members, 7 cards.
- The apps that keep an account through `clients/shared/account/device.ts` are
  `accounts`, `app` (Pay) and `traceability` (Jewels). The wallet does not.
- The recovery service runs on the Pi, which is off until about 2027-01-10
  (see `pi-disconnected-dec-2026` in the owner's notes). Anything that
  re-deposits holdings waits for it.

## Decisions taken (2026-12-12)

- **Scope:** parts 1 and 2 only.
- **Where the seed comes from: first open wins.** A new account gets its seed at
  creation. An existing account gets one the first time it is opened anywhere
  after the release. No copy ever makes a second seed for an account that
  already has one published.
- **What the binding carries:** both an X-Wing public key and an ML-DSA-65
  public key. Browsers verify both signatures. The server verifies only the
  secp256k1 one, so no Go ML-DSA library is added in this part.

## 1. The seed and its keys

- **The seed.** 32 random bytes, made by the browser with the platform's secure
  random source.
- **The X-Wing key.** Its 32-byte seed is
  `HKDF-SHA256(ikm = seed, salt = none, info = "yamale/pq/xwing/v1", 32)`. The
  key pair comes from `clients/sdk/src/xwing.ts`, as in step 3.
- **The ML-DSA-65 key.** Its 32-byte key-generation seed is
  `HKDF-SHA256(ikm = seed, salt = none, info = "yamale/pq/mldsa65/v1", 32)`.
  The key pair comes from `ml_dsa65` in `@noble/post-quantum` 0.7.1. The public
  key is 1,952 bytes and a signature is 3,309 bytes.
- Nothing is derived from the secp256k1 key, and the seed is never sent
  anywhere unsealed.

## 2. The account secret, version 2

Today every format that carries the account carries the bare 32-byte secp256k1
key. In version 2 they all carry the same 65 bytes instead:

    0x02 || secp256k1 private key (32) || seed (32)

A 32-byte secret is version 1: the bare key, with no seed. Any other length, or
a first byte other than 0x02 at 65 bytes, is refused.

These formats change:

| Format | Where | Version 2 change |
| --- | --- | --- |
| Device seal | each app's `yamale.account` in local storage (`device.ts`, `wallet/src/account/seal.ts`) | the sealed plaintext is the 65 bytes |
| Holdings | custodian + recovery, "seal then split" (`signin.ts`, `tools/custodian`) | the sealed plaintext is the 65 bytes |
| Reset copy | both services (`reset.ts`) | the encrypted plaintext is the 65 bytes. Any size check in `tools/custodian` accepts 65 + 16 bytes as well as 32 + 16 |
| Hand-off payload | `handoff.ts`, `{ v: 1, account, key }` | `key` is the hex of the opened secret, 32 or 65 bytes. `account.sealed` is whatever the sender holds |

Every reader accepts both versions. A function that needs only the signing key
takes the 32 bytes after the version byte, so every existing caller keeps
working unchanged.

Not in this spec: the self-custody export (`x/selfcustody`) still hands over
only the secp256k1 key. That is all a chain wallet needs, and the seed has no
use outside our services yet.

## 3. The binding

### Content and signatures

The binding message is:

    "yamale/pq-binding/v1" || 0x00 || address (bech32, ASCII) || 0x00 ||
    xwing_public_key (1,216) || mldsa65_public_key (1,952)

It carries two signatures:

- **secp256k1.** Over SHA-256 of the message, low-S, 64 bytes r‖s, as Cosmos
  signs, with the account key. The binding also carries the 33-byte compressed
  public key. This is the proof that matters while secp256k1 holds.
- **ML-DSA-65.** Over the message itself, with context string
  `yamale/pq-binding/v1`. It proves the account holds the ML-DSA key it names,
  so nobody can publish a key they cannot sign with.

### Where it lives

The binding is published at the traceability API, where vault members' keys
already live. It is one file per address, in the API's existing storage style.
Later parts of step 4 read the same bindings.

Endpoints:

- `GET /pq/binding/<address>` is public. It returns the binding, its state and
  its expiry, or 404.
- `POST /pq/binding` claims a pending binding, or renews one. The body is the
  binding. The request is signed too (`X-Yamale-*` headers, purpose `pq-claim`
  over `<address>.<binding digest>`).
  - **Changed 2026-12-12, after the Task 4 review:** this was first written as
    needing no request headers.
  - A binding is public and its signatures never change. Anyone could then
    re-post a copy to renew a pending claim forever, or revive it after it
    lapsed, and the owner would get 409 until an operator cleared it.
  - A missing or bad request signature is refused with 401, and another
    account's request with 403.
  - Routes are under `/v1/`, as every route of that API is.
- `POST /pq/binding/<address>/activate` makes a pending binding active. It is
  signed with the account's request signature (`X-Yamale-*` headers, purpose
  `pq-activate`).

### What the server checks

- every size: public keys 33, 1,216 and 1,952 bytes; signatures 64 and 3,309
  bytes;
- that the secp256k1 key hashes to the address;
- the secp256k1 signature.

It does not check the ML-DSA signature.

### What a browser checks

Before it seals anything to a binding, a browser checks everything the server
checks, plus:

- the ML-DSA signature;
- that the X-Wing key is usable, with the same check the hand-off uses
  (length, X25519 low-order trial, trial encapsulation).

A binding that fails is treated as absent, and the browser says so.

### States

- **pending.** Claimed, but the seed is not yet safe everywhere the account is
  backed up. It expires 7 days after it was claimed. A claim of the identical
  binding renews the expiry, but never past 30 days from the binding's first
  claim, and a lapsed binding claimed again keeps its first claim's date.
  After those 30 days the identical binding is refused (409) while any other
  can be claimed. Nothing is sealed to a pending binding.
  - **Changed 2026-12-12, after the final review (owner's decision):** a copy
    whose password was changed on another device can never finish its back-up
    (the services refuse its password), yet it opened locally and renewed its
    claim on every open, so the device with the new password waited for as
    long as the stale copy kept opening. The limit ends each such claim: on the
    409 the stale copy discards its seed (section 4, `lost`), and the address
    is free for the next copy that opens.
  - A copy whose back-up only waits (the Pi's recovery service is off) can
    reach the limit too. It then discards a seed that was never backed up and
    claims a new one at its next open, which loses nothing.
- **active.** Permanent. Colleagues seal to it.

The server's rules:

| The address has | A claim of the same binding | A claim of a different binding | Activate |
| --- | --- | --- | --- |
| nothing, or an expired pending within its 30 days | stored as pending (an expired one keeps its first claim's date) | stored as pending | 404 |
| a live pending | expiry renewed, never past 30 days from the first claim | **409**, the other seed won | becomes active |
| an expired pending, 30 days after its first claim | **409**, claim new keys | stored as pending | 404 |
| an active binding | 200, no change | **409** | 200, no change |

An active binding is never replaced through the API. The seed travels inside
the account (section 2), so a person who loses one loses both, and there is
nothing to rotate to. Clearing a binding is an operator action only:

- a root script on yamale-us moves the binding's file aside, to
  `<file>.cleared-<UTC yyyymmddHHMM>`, and logs who asked and why;
- nothing is deleted.

## 4. The first open

This runs when a version 1 copy is opened, and when an account is created:

1. **Look.** Read the address's binding.
   - **Active, and it matches what this copy derives:** nothing to do.
   - **Active, and this copy is version 1 or does not match:** stop and say
     "This account was set up on another device. Sign in with Yamale to bring
     it here." The account still opens and still signs; only version 2 vault
     boxes stay closed to it.
   - **A live pending that matches this copy:** this copy's own earlier claim.
     Claim it again, which renews the expiry, and continue at step 4.
   - **A live pending that does not match this copy:** wait and make no seed.
     The next open looks again.
   - **Nothing, or expired:** go on to step 2.
2. **Claim.** Make the seed, build and sign the binding, and claim it as
   pending. On 409 another seed won: discard this one and stop, as for an active
   binding that does not match.
3. **Keep.** Re-seal this app's local copy as version 2.
4. **Back up (enrolled accounts only).** Re-deposit the holdings and the reset
   copy at both services, through the same path a password change uses
   (`replacePassword` and `depositResetCopy` in `reset.ts`), keeping the
   current password. The person confirms with their second factor once, as a
   password change does. If either service cannot be reached, stop here: the
   binding stays pending, and each later open renews it and tries this step
   again.
5. **Activate.**

An unenrolled account has only the one copy, so it skips step 4.

A version 2 copy whose own pending claim has since lost (409 on renewal)
discards its seed, re-seals itself as version 1, and behaves as in step 1.

With the Pi off, enrolled accounts stop at step 4 until about 2027-01-10. They
then complete on their next open. Their vault boxes stay version 1 until then.

## 5. Card vault version 2

This is the design approved in step 3 (decisions A and B), with the member's
key now coming from its binding.

- **Who gets a version 2 box:** a member whose binding is active and passes the
  browser's checks. Every other member keeps a version 1 box. As with payment
  envelopes, the weakest box decides for that card.
- **The box:**

      0x02 || kem_ciphertext (1,120) || nonce (12) ||
      ChaCha20-Poly1305(card secret (32)) with tag (16)

  - 1,181 bytes, 1,576 characters in base64.
  - The key is HKDF-SHA256 over the X-Wing shared secret, info
    `yamale-traceability/cardvault/v2:<jewel>:<member>` || 0x00 ||
    kem_ciphertext || xwing_public_key.
  - The associated data is `0x02`.
  - A version 1 box (124 characters) is recognised by its length.
- **The server:**
  - Its single box-length check (`vaultBoxLen = 124`) becomes a per-version
    check: 124 or 1,576.
  - **Decision B, unchanged.** A member may never overwrite a colleague's box.
    The one exception is that a member may replace its own version 1 box with a
    version 2 box. The member's app does this the next time it opens the vault.
- **Pinning.** A browser that has once seen a colleague's active binding
  remembers it, in local storage, per address. If the server later stops
  returning it, the browser refuses to seal a version 1 box to that colleague
  and says why. Without this, a server could silently downgrade a member by
  withholding the binding.

## 6. Errors

Each new message says what happened and the one next step:

- "This account was set up on another device. Sign in with Yamale to bring it
  here."
- "Your account's quantum-safe key is waiting for the backup service. It will
  finish the next time you open the app."
- "A colleague's quantum-safe key could not be checked. Their card stays
  protected the old way until it can be."
- "The server no longer shows a colleague's quantum-safe key it showed before.
  Their cards were not re-sealed."

The technical detail stays behind a disclosure.

## 7. Testing

- **Shared vectors.** A shared vector file, in the style of
  `testdata/vectors/confidentiality.json`, pins:
  - the HKDF outputs from a fixed seed;
  - the binding message bytes and its secp256k1 signature;
  - a version 2 vault box made from fixed encapsulation randomness.

  `xwing.ts` does not yet pass that randomness through (noted in step 3). This
  part adds it.
- **Go** (`tools/traceabilityapi`, `tools/custodian`):
  - the binding rules table in section 3, row by row;
  - the size checks;
  - the 124 / 1,576 vault boxes;
  - decision B's single exception;
  - reset-copy sizes for both versions.
- **TypeScript:**
  - the version 1 and version 2 secret in every format in section 2;
  - every branch of the first open, including:
    - two copies racing (one wins, the other discards);
    - a pending claim that expires;
    - a copy that has never seen the seed;
    - a lost pending claim reverting to version 1;
  - the vault seal and open for both versions;
  - pinning.
- **Live, after deployment:** the shop's two members and its 7 cards. This
  covers each member's binding state, each member's boxes, and the version 1 →
  2 upgrade on the next vault open. Enrolled accounts cannot finish end to end
  until the Pi returns. Unenrolled accounts can be checked immediately.

## 8. Deployment (each step needs the owner's go-ahead)

1. **The traceability API** first: the binding endpoints and the vault's
   per-version check. Older apps do not call the new endpoints, and their
   version 1 boxes still pass.
2. **The custodian**, only if its size checks needed widening for the version 2
   reset copy. The recovery service on the Pi gets the same build when it
   returns, **before** that service is started or its route exposed again:
   the old build refuses an 81-byte reset copy, so every enrolled account's
   back-up would stop half-way, its holdings split between the services (the
   new holdings at both, but the reset copy version 2 at the custodian and the
   old version 1 one at recovery), and a reset could not open the account.
3. **The accounts page, then Pay and Jewels.**
   - First add `expires epoch` for Pay's and Jewels' `index.html`, as the
     accounts page already has. An old bundle still cached in a browser would
     open a version 2 copy as a wrong 65-byte key and fail as a wrong password.
     No-cache shrinks that window from about a day to a reload.
   - The Jewels directory swap needs `sudo docker restart yamale-gate-nginx-1`
     afterwards: the gate mounts `/srv/traceability` itself.

None of this touches the chain or `blockchaind`, so it is outside the freeze on
devnet-2 binaries.

## Open for later parts

- **Part 3:** the API and the custodian accept requests signed with both keys.
  The ML-DSA key is already bound by then, and the Go ML-DSA dependency is
  chosen then.
- **Part 4:** recording each account's binding on chain, perhaps in the
  x/emailpay upgrade; a post-quantum key type in the ante handler; validators
  (upstream CometBFT).
- **The self-custody export** may carry the seed once part 3 makes it useful
  outside our services.
