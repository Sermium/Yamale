# Post-quantum step 4, part 3: every signed request carries ML-DSA-65 too

Status: approved in conversation 2026-12-14, for review as written. Nothing here
is built.

This is part 3 of step 4 in `2026-12-03-post-quantum-design.md`. It follows
part one (`2026-12-12-pq-step4-account-secret-design.md`, live on yamale-us
since 2026-12-12), which gave every account a post-quantum seed and published
a binding of each address to an X-Wing key and an ML-DSA-65 key at the
traceability API. Part 3 makes those ML-DSA keys count. Part 4, the chain,
stays on paper.

## Why

A request to the traceability API or the custodian is signed today with the
account's secp256k1 key alone. That key's public half is on chain from the
account's first transaction, so whoever can recover a secp256k1 private key
from its public key, a large quantum computer included, can act as any account
at our services. After this part they also need the account's ML-DSA-65 key,
which never leaves the account's devices and backups.

## Decisions (owner, 2026-12-14)

1. **Required for every account**, not only for bound ones and not optional.
   Breaking accounts on devnet-2 is accepted.
2. **A pending or an active binding** lets an account sign. A pending claim is
   enough so that an account can work from its first open, before its seed is
   backed up with both account services (the Pi's recovery service is off
   until about 2027-01-10).
3. **The Go ML-DSA-65 verifier is `github.com/cloudflare/circl`**, package
   `sign/mldsa/mldsa65`, used to verify only.
4. **The custodian asks the traceability API** for an account's binding, and
   refuses when the API does not answer.

## The rule

Every signed request to the traceability API and to the custodian carries two
signatures over the same bytes: the secp256k1 signature it carries today, and
an ML-DSA-65 signature by the key in the address's **live binding**. A live
binding is a pending claim that has not expired, or an active binding. The
request does not carry the ML-DSA public key; the server looks it up from the
binding.

The server answers **401** when the address has no live binding, when its
claim has lapsed, or when the ML-DSA signature is missing or does not verify.
The message names the cause in plain words, for example "this account has no
post-quantum key yet: open it once in any Yamale app", or "this request is not
signed with the account's post-quantum key".

**Two exemptions,** both because no binding can exist yet when they are made:

- **`pq-claim`** at the API. It carries the binding itself, and the binding
  carries its own ML-DSA signature, which the API now verifies (part one only
  stored it).
- **Registration** at the custodian: the first deposit for an email, made
  before the account has ever been opened.

Everything else requires both:

- at the API, every purpose, `pq-activate` included;
- at the custodian, the password-change deposit (`/v1/password`), and the
  key-signed reset requests: deposit, status and cancel.

### Known breakage (accepted on devnet)

- **Reset copies from before step 4.** An account whose reset copy is the old
  48-byte form (no seed) gets its key back after a reset but not its ML-DSA
  key, so it cannot sign the password change that finishes the reset. The way
  out: an operator clears the binding with `pq-binding-clear`, and the account
  claims a new seed at its next open.
- **A lapsed claim.** An account whose pending claim reached the 30-day cap is
  locked out until it claims again.
- **Old app copies.** An app copy that does not yet sign twice stops working
  when the servers switch to `required`.

## On the wire

**Traceability API.** A fourth header:

    X-Yamale-PQ-Signature: base64(ML-DSA-65 signature, 3,309 bytes)

It signs exactly the bytes the secp256k1 signature signs:

    yamale-traceability/v1:<purpose>:<chain id>:<subject>:<issued>

with the ML-DSA context string `yamale-traceability/v1`. The header is about
4.4 KB. nginx's default limit is 8 KB per header line; the gate's
configuration is checked when this is built.

**Custodian.** Its signatures travel in the JSON body, so both signed shapes
gain a field `mldsa65_signature` (base64):

- `keySigned` (reset deposit, status, cancel): the ML-DSA signature is over the
  same 32-byte digest `keySignedDigest` already produces;
- `Deposit` (registration and password change): over the same 32-byte digest
  `recovery.DepositDigest` produces.

Both use the context string `yamale/custodian/v1`. The context strings differ
from each other and from the binding's `yamale/pq-binding/v1`, so a signature
made for one service, or for a binding, cannot be replayed as another.

## The servers

**A shared package, `pqsig/`**, beside `xwing/` and `recovery/`:

- `VerifyMLDSA65(pub, msg, context, sig []byte) error`, wrapping circl, with
  the length checks (key 1,952 bytes, signature 3,309 bytes);
- the binding message format and `VerifyBinding(b, address)`: the address
  matches the secp256k1 key, and both of the binding's own signatures verify.
  The format moves here from `tools/traceabilityapi/pqbinding.go` so both
  servers read the same code.

**Traceability API.** Every signed request ends in `verify()` in
`tools/traceabilityapi/auth.go`: `signer()`, `catalogueSigner()` and the file
and application handlers all call it. So the rule is one change there:
`verify()` keeps its secp256k1 check, then loads the address's live binding
from the API's own files and verifies `X-Yamale-PQ-Signature` against the
binding's ML-DSA key. `claimed()` reads the new header with the other three.
The `pq-claim` exemption is made inside `verify()`, by purpose. The claim
handler now calls `VerifyBinding` on the binding it receives.

**Custodian.** A binding source with one method, the live ML-DSA key of an
address. Its implementation calls `GET /v1/pq/binding/{address}` at a URL set
by a new flag, with a five-second timeout, and runs `VerifyBinding` on the
answer, so a wrong answer cannot introduce a key the account never signed. On
yamale-us the URL is the API on localhost; the Pi's recovery service uses the
public traceability host. When the API does not answer, the custodian refuses
with **503** "the post-quantum key registry did not answer; try again". A
404 from the API (no live binding) is the 401 of the rule.

**The switch.** Both servers take `--pq-signatures=optional|required`.
`optional` verifies an ML-DSA signature when one is present, refuses a wrong
one, and tolerates a missing one. `required` is the rule above. Going back is
the flag and a restart; a later release removes `optional`.

## The apps

- `signedHeaders` in `clients/sdk/src/traceabilityauth.ts`, and the custodian's
  `keySigned` and deposit builders in `clients/shared/account`, take the
  account's post-quantum seed with the key, derive the ML-DSA key with part
  one's `pqKeys(seed)`, and always add the second signature.
- Without a seed they refuse to sign, with the message the server would give,
  so a request that cannot succeed is never sent.
- Callers: Pay (`clients/app`), Jewels (`clients/traceability`), the shared
  account code (people, the post-quantum client, reset), and the Jewels smoke
  script.
- An app finishes the first open's claim before its first signed request. A new
  account claims right after it is created.
- The smoke script claims a binding for the throwaway account it opens. It does
  not clear the binding; the claim lapses by itself.

## Rollout

1. Both servers with `--pq-signatures=optional`. Requests from today's apps
   still pass; the custodian now knows the new JSON field, which it would
   otherwise refuse (it rejects unknown fields).
2. The apps: accounts page, Pay, Jewels.
3. Both servers switched to `required`. This is the moment the rule takes
   effect.

The Pi's recovery service gets the same custodian build before it starts again,
as part one already requires.

## Tests

- **Cross-implementation vectors** in `testdata/vectors/`: ML-DSA-65 request
  signatures made by `@noble/post-quantum` (the apps' library), verified by
  `pqsig` in Go. Part one's binding vector (`pq-account.json`) gets its ML-DSA
  half verified in Go too.
- **API:** a 401 for each failure: no binding, a lapsed claim, a missing
  signature, a wrong signature, a signature by another binding's key. A pass
  with a pending binding and with an active one. `pq-claim` passes without the
  header and is refused with a binding whose ML-DSA self-signature is wrong.
  `optional` tolerates a missing signature and refuses a wrong one.
- **Custodian:** the same cases through a fake binding source; 503 when the
  source does not answer; a binding answer that fails `VerifyBinding` is
  refused; registration passes without the field.
- **Apps:** unit tests for the signing helpers, both signatures and the refusal
  without a seed.
- **Live, after deployment:** against yamale-us, a request signed only with
  secp256k1 gets 401 and the same request signed twice passes.

## Out of scope

- The chain (part 4): accounts still sign transactions with secp256k1 alone.
- The self-custody export carrying the seed.
- Removing `optional` from the flag.
