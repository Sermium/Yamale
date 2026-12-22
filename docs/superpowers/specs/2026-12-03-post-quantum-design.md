# Post-quantum: making Yamale's encryption hybrid

Status: for review, 2026-12-04. Nothing here is built. The step 1 path and the
TypeScript library were checked against the running hosts and the published
package on 2026-12-04.

## Why now

This week three things happened:

- **Anthropic (Monday).** It announced research on theoretical attacks against
  post-quantum algorithms. It says this has no practical consequence for
  systems today, and it recommends hybrid setups that can be switched quickly if
  a method is found weak.
- **NSA (Wednesday 2 December).** It told national security systems to
  "immediately accelerate" the move to post-quantum cryptography. Its reason is
  that adversaries are already collecting encrypted data to decrypt once they
  can.
- **Industry (same day).** Amazon, Anthropic, Apple, Cloudflare, Google,
  Microsoft, OpenAI and Oracle jointly urged a quick move to the NIST
  post-quantum standards.

No current algorithm has been broken. NSA, CISA and ONCD say recent advances
"do not present an immediate and widespread threat". The risk that matters for
us now is **harvest now, decrypt later**: anything encrypted with classical keys
and kept somewhere can be read once a quantum computer exists.

Sources:
[Breaking Defense](https://breakingdefense.com/2026/12/nsa-urges-immediate-shift-to-post-quantum-encryption-for-national-security-systems/),
[PYMNTS](https://www.pymnts.com/cybersecurity/2026/tech-giants-urge-companies-to-adopt-post-quantum-cryptography/),
[Google Research, March 2026](https://research.google/blog/safeguarding-cryptocurrency-by-disclosing-quantum-vulnerabilities-responsibly/)
(elliptic-curve keys breakable with under 1,450 logical qubits; Google's
migration timeline is 2029).

## The rule we adopt

- **Hybrid, never post-quantum alone.** Every key agreement combines X25519
  with ML-KEM-768 (NIST FIPS 203), as **X-Wing**: the IETF hybrid KEM
  (draft-connolly-cfrg-xwing-kem) that browsers' TLS already uses in substance.
  An attacker must break both. If ML-KEM falls, which is the risk Anthropic's
  work points at, we are back to today's security, not below it.
- **Every format carries a version.** Changing algorithm is a new version
  number, never a reinterpretation of old bytes.
- **Symmetric stays as it is.** ChaCha20-Poly1305, AES-256-GCM, SHA-256, HMAC,
  Argon2id, scrypt and secret sharing are not meaningfully weakened by quantum
  computers at the sizes we use.

## What we found (measured 2026-12-03)

| Area | Today | Exposure | Action |
| --- | --- | --- | --- |
| Public websites (Cloudflare + Caddy) | negotiate X25519MLKEM768 | none | none: checked on pay, traceability, accounts, yamaletech.com, yamalelegal.com |
| SSH to yamale-us / Pi / this PC | mlkem768x25519 / sntrup761x25519 / mlkem768x25519 | none | none |
| yamale-us → Pi (account recovery service) over the tailnet | WireGuard, Curve25519 only | **high**: passwords and holdings cross it at every sign-in | step 1 |
| Payment details (x/paymsg envelopes, x/alias viewing keys) | X25519 | **high**: kept for years by participants and regulators | step 2 |
| Card vault boxes (traceability API) | secp256k1 ECDH | medium: card secrets live until the piece is sold | step 4 (deferred from step 3) |
| Account hand-off between apps | secp256k1 ECDH | low: carried in the page address, never sent to a server | step 3 |
| Email escrow (x/emailpay, designed, not built) | secp256k1 ECDH in the design | would be high: stored on chain | step 3: design it hybrid before building |
| Password reset (designed) | symmetric split | none | none |
| Account sealing, service storage, backups, TOTP, PIN | symmetric | none | none |
| Signatures: chain accounts (secp256k1), validators (ed25519), signed requests | classical | none today: a signature can only be forged once a quantum computer exists, not harvested | step 4 |

## Steps

### Step 1: the tailnet hop to the Pi

Every request to the recovery service, whether sign-in, setting an
authenticator, change password or reset, carries the password or the new one
in its body. The browser's TLS ends at yamale-us. The gate (nginx in Docker)
then forwards `/api/recovery/` to the Pi as plain HTTP inside WireGuard. This
was checked 2026-12-04 in `deploy/yamale-us/gate/deploy-gate.sh`.
WireGuard's key exchange is Curve25519 only, so a recording of that tunnel
could be decrypted later. It would yield passwords in clear, plus the recovery
service's shares and reset halves. Those are not enough alone to open an
account, but a password is worth having for its own sake.

**Fix:**

- **The recovery service** (Go 1.26) serves HTTPS itself, with a self-signed
  certificate. Go's server offers X25519MLKEM768 by default.
- **The gate** proxies to `https://` and verifies that exact certificate
  (`proxy_ssl_verify on`, `proxy_ssl_trusted_certificate`). It also forces the
  hybrid group (`proxy_ssl_conf_command Groups X25519MLKEM768`), so a
  downgrade fails instead of falling back. The gate runs nginx 1.30.8 on
  OpenSSL 3.5.9, which has ML-KEM built in.
- **The tunnel** then becomes only the second layer.
- **The plain-HTTP listener** on the Pi is removed.

**Check:**

- `openssl s_client -groups X25519MLKEM768` from yamale-us (OpenSSL 3.5.5)
  completes the handshake with the Pi.
- The same with `-groups X25519` alone is refused.
- A plain-HTTP request to the old port gets no answer.
- A sign-in still works end to end.

**Done 2026-12-04.** The service code is in `tools/custodian/tls.go`. The gate's
settings are in `deploy/yamale-us/gate/recovery-tls.conf`.

- **Handshakes, from yamale-us:**
  - X25519MLKEM768 is negotiated and the pinned certificate verifies.
  - X25519 alone and P-256 alone each end in a handshake-failure alert.
- **Plain HTTP on the tailnet port** gets a 400 ("HTTP request to an HTTPS
  server") and never reaches a handler.
- **Through the gate:**
  - the health check answers 200 on accounts.yamaletech.com and
    traceability.yamaletech.com;
  - a sign-in with a wrong password reaches the service and gets its own 401.
  - A sign-in that succeeds has not yet been run by a person.
- **One addition:** the Pi's own nginx, which serves the funnel demo, cannot
  do ML-KEM (OpenSSL 3.0). It now reaches the service on a second, plain
  listener that accepts only a literal loopback address (`--plain-listen
  127.0.0.1:8101`). Loopback traffic never leaves the machine.
- **Rollback:** the previous binary, `recovery.env` and the Pi's nginx snippet
  are kept as `.prev-20261204`.

### Step 2: payment details

- **x/alias viewing keys.** (Superseded: see Built below.) A new field,
  `mlkem_public_key` (1,184 bytes, ML-KEM-768), beside the X25519 key. As built:
  `xwing_public_key`, the full 1,216-byte X-Wing key, whose X25519 half equals
  `public_key`. A participant re-registers a key version that carries both.
- **x/paymsg envelopes.** Envelope version 2 wraps the content key with X-Wing
  for every recipient whose key version has both halves. Version 1 stays
  readable for ever.
- **Chain upgrade.** (Superseded: see Built below.) It needs one, and it ships
  together with x/emailpay, so validators upgrade once.
- **Old envelopes.** Envelopes already written stay classical. Re-sealing them
  needs each recipient to open and re-wrap, so it is offered as a tool, not
  forced.

**Built 2026-12 (plan `docs/superpowers/plans/2026-12-04-hybrid-viewing-keys.md`).**

- **The two halves come from one seed.** The X-Wing key's X25519 half must equal
  `public_key`, so a holder keeps one 32-byte seed rather than two keys.
- **Chain upgrade.** Upgrade `hybrid-viewing-keys`, on its own rather than
  with x/emailpay (the owner's decision of 2026-12-13). Applied on devnet-2 at
  height 1,844,531 on 2026-12-13.
- **Envelopes.** They are off chain. An envelope is version 2 only when at
  least one recipient has registered a hybrid key, which needs the upgrade;
  otherwise it stays version 1.

### Step 3: the app-level boxes

- **Hand-off, and card vault (deferred to step 4).** The hand-off moves to
  X-Wing in this step. The card vault part is deferred to step 4 (see below).
  The original design, for the card vault only: each account gets an
  X25519 + ML-KEM-768 key pair derived from its account key (HKDF, label
  `yamale/kem/v1`), so nothing new has to be stored or backed up. (The hand-off
  does not use it: its key is a random one-time seed.) Members
  publish the public half through the accounts API. Box format version 2; old
  boxes are re-sealed the next time a member opens the vault.
- **Email escrow spec.** It switches its sealed boxes to X-Wing before any code
  is written.

**Step 3 in detail (approved 2026-12-11; card vault deferred to step 4 the same day).**

The owner deferred the card vault to step 4. The KEM seed below would be
derived from the account key, whose public half is on chain. A quantum attacker
who recovers that key also derives the vault key, and could sign as the shop
anyway. So a vault version 2 box protects nothing until accounts have
post-quantum signing keys. In step 4 the vault's KEM key comes from the new
post-quantum account secret instead. The three bullets marked "Deferred to
step 4" are kept as the record of what was approved, and are not built.

- **Deferred to step 4. The account's KEM key.** The 32-byte X-Wing seed is
  `HKDF-SHA256(ikm = account private key, salt = none, info = "yamale/kem/v1", 32)`.
  Nothing new is stored, and a restored account has the same KEM key.
- **Deferred to step 4. A KEM key is signed by its account (decision A).** The server is not
  trusted to say which KEM key belongs to whom. A member publishes its X-Wing
  public key together with a secp256k1 signature, made with its account key,
  over `SHA-256("yamale/kem/v1" || 0x00 || address || 0x00 || xwing_public_key)`.
  - A reader seals to the key only after checking that signature against the
    member's secp256k1 key, and only after checking that the secp256k1 key
    hashes to the member's address, as it checks today.
  - The server checks the signature too and refuses one that fails.
  - Where it is published: for the card vault, the traceability API, because
    that is where members' keys already live. "The accounts API" above meant
    whichever service already holds the member's key.
- **Deferred to step 4. Card vault, box version 2 (and decision B).**
  - A member with a verified KEM key gets a version 2 box. It is X-Wing
    encapsulation, then HKDF-SHA256 over the shared secret with info
    `yamale-traceability/cardvault/v2:<jewel>:<member>` || 0x00 ||
    kem_ciphertext || xwing_public_key, then ChaCha20-Poly1305.
  - A member without a verified KEM key keeps getting a version 1 box. As with
    payment envelopes, the weakest box decides for that card.
  - **Decision B.** The server still never lets one member overwrite a
    colleague's box. The one exception: a member may replace its own version 1
    box with a version 2 box. A member's app does this the next time it opens
    the vault, so the old boxes are upgraded and no one can spoil another's.
- **Sign in with Yamale, hand-off version 2.**
  - The app's one-time key becomes an X-Wing seed, kept in session storage as
    before. Its 1,216-byte public key travels in the query, which makes the URL
    about 1.6 KB longer.
  - The box is the KEM ciphertext, a nonce and ChaCha20-Poly1305 under
    HKDF-SHA256 over the shared secret. The info binds the returning origin,
    the state, the KEM ciphertext and the one-time public key.
  - **Decision C.** During a transition the accounts page accepts both the old
    (`pk`) and the new form. Tabs still running an old app bundle therefore keep
    working. Apps send only the new form once the accounts page understands it. The `pk`
    form is removed in the first accounts-page release after the new app bundles
    have been live for a week. Removed from the code on 2026-12-22.
- **Deployment** of the accounts page, plus the rebuilt Pay and Jewels bundles,
  is a separate step that needs the owner's approval. This step changes nothing
  in the traceability API or the traceability app. None of it touches
  the chain.

**Built 2026-12-11 (plan `docs/superpowers/plans/2026-12-11-pq-step3-app-boxes.md`). Not deployed.**

- **Hand-off version 2** is in `clients/shared/account/handoff.ts` (commit
    `8a3b2cb`). The accounts page that reads both forms is
    `clients/accounts/src/App.tsx`.
  - The app sends `kem` (base64url, 1,622 characters) and no `pk`. It keeps its
    seed in session storage under `yamale.handoff2.<state>`.
  - The box is `0x02 || kem_ciphertext (1,120) || nonce (12) ||
    ChaCha20-Poly1305`, with the version byte as associated data. The fragment
    keeps its name, `yamale-handoff`.
  - The accounts page answers both forms and refuses a request carrying both.
  - An app still opens a version 1 box for a hand-off its older bundle started.
  - Deploy the accounts page first, then the apps (pay, Jewels). A new app
    meeting an old accounts page fails closed, with a misleading "not a Yamale
    app" message, so the order matters. Also check that `/accounts/index.html`
    is served no-cache, or visitors keep the old page.
- **Email escrow spec.** Its boxes are X-Wing: 2,173 bytes, version byte 0x01,
  the chain id and the commitment in the HKDF info, and a seal key that is a
  random X-Wing seed.
- **Card vault.** Unchanged: deferred to step 4, as above.

### Step 4: signatures (planning, not building)

- **The card vault moves here from step 3:** its KEM key will come from the new post-quantum account secret, not from the secp256k1 account key.

**Part one built (plan `docs/superpowers/plans/2026-12-12-pq-step4-account-secret.md`, spec `docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md`). Deployed on yamale-us 2026-12-12.**

- The account secret version 2 (`0x02 || key || seed`, 65 bytes) is in
  `clients/sdk/src/accountsecret.ts`; every format that carries an account
  reads both versions, and new accounts are made with their seed.
- The seed gives an X-Wing and an ML-DSA-65 key by HKDF
  (`clients/sdk/src/pqbinding.ts`). The binding of the address to both is
  signed with secp256k1 and ML-DSA-65 and kept by the traceability API at
  `/v1/pq/binding` (`tools/traceabilityapi/pqbinding.go`): pending for seven
  days, then active for good. A claim is itself a signed request (purpose
  `pq-claim` over `<address>.<digest>`: 401 unsigned, 403 another account), so
  nobody can renew or revive someone else's pending claim. Vectors:
  `testdata/vectors/pq-account.json`.
- The first open (`clients/shared/account/pqfirstopen.ts`) gives an existing
  account its seed: first open wins, and an enrolled account backs the seed up
  with its second step before the binding becomes active. The custodian's
  `/v1/password` notice now says the password or the account backup was updated.
- The card vault is on version 2 boxes (X-Wing, 1,181 bytes) for every member
  whose active binding verifies, with keys pinned per browser; the API lets a
  member replace only its own version 1 box.
- An active binding is cleared only by the operator, with
  `pq-binding-clear` (the file is moved aside, never deleted, and who asked and
  why is logged).
- Deploy: the API first, then the custodian (its reset copy check was widened),
  then the accounts page, then Pay and Jewels.

Signatures cannot be harvested, so they are not urgent. They become urgent the
moment a large quantum computer exists, and the chain's are the hardest part:

- **The SDK.** Cosmos SDK has no post-quantum key type. Adding one, ML-DSA-65
  (FIPS 204), or hybrid secp256k1 + ML-DSA, means a custom public-key type, the
  ante handler, wallets and the explorer. ML-DSA signatures are about 3.3 KB
  against 64 bytes, so fees and block sizes change.
- **Exposed keys.** An account's public key is exposed at its first
  transaction, so every active account is exposed.
- **Validators.** CometBFT validator keys (ed25519) need the same, upstream.

**Proposed:** a separate design in 2027, aligned with Google's 2029 horizon and
the NSA's 2030 deadline, starting with the signed requests to our own services,
which we fully control.

## Libraries

- **Go.** Standard library `crypto/mlkem` (Go 1.24+; we run 1.26), `crypto/ecdh`
  (X25519), `crypto/sha3`. X-Wing is about 40 lines on top of them.
- **TypeScript.** `@noble/post-quantum` 0.7.1 (published 2026-08-27), from the
  same family as the `@noble` libraries we already use.
  - X-Wing is exported as `ml_kem768_x25519` from `@noble/post-quantum/hybrid.js`.
    Its combiner uses X-Wing's `\.//^\` label, checked in the package source on
    2026-12-04.
  - `ml_kem768` is exported from `ml-kem.js`.
  - The Go and TypeScript X-Wing must still be proved byte-identical by the
    shared vectors before either is used.
- **Keeping them in step.** A shared test vector file, like the existing
  `testdata/vectors/confidentiality.json`, holds the two languages to the same
  bytes.

## Decisions for the owner

1. The order: step 1 (tailnet hop), then 2 (payment details), then 3 (app
   boxes and escrow spec; the card vault moved to step 4), with step 4 as a design
   for 2027.
2. Hybrid X25519 + ML-KEM-768 everywhere (not ML-KEM alone, and not
   ML-KEM-1024 for now).
3. Whether step 2's chain upgrade waits for the email escrow upgrade, so
   validators upgrade once for both.
