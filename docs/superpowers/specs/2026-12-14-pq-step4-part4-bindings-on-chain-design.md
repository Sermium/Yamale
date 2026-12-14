# Post-quantum step 4, part 4: active bindings on chain

Status: approved in conversation 2026-12-14. Nothing here is built.

This is part 4 of step 4 in `2026-12-03-post-quantum-design.md`. Part one
(`2026-12-12-pq-step4-account-secret-design.md`) gave every account a
post-quantum seed and a binding of its address to an X-Wing key and an
ML-DSA-65 key, kept by the traceability API. Part 3
(`2026-12-14-pq-step4-part3-dual-signatures-design.md`, live since 2026-12-14)
made every request to the API and the custodian carry an ML-DSA-65 signature
by the bound key. Part 4 moves the active bindings onto the chain.

## Why

The API is today the only authority for which ML-DSA key belongs to an
address. Whoever controls the API's disk or its operator can swap a binding,
and with it every account's post-quantum identity at our services and in the
card vault. On chain, a binding is written by the account itself, checked by
every validator, and cleared only by governance. It also becomes a public
record that a third party can read without trusting us.

## Decisions (owner, 2026-12-14)

1. **Bindings on chain**, not hybrid transaction signatures. Accounts still
   sign transactions with secp256k1 alone; that is a later part.
2. **Active bindings only.** A pending claim stays at the API, with its
   seven days and its 30-day cap, as now. Activation, which today is a
   signed request to the API, becomes one transaction by the account. The
   chain is then the authority for active keys: first write wins, and only
   governance clears one.
3. **In `x/alias`**, beside the viewing key, not in a module of its own.
4. **Its own upgrade**, `pq-bindings`, not bundled with `x/emailpay`.

## The chain (`x/alias`)

### State

A new map in the existing `x/alias` store, `PQBindings`: address → `PQBinding`
{address, secp256k1 public key (33 bytes), X-Wing public key (1,216), ML-DSA-65
public key (1,952), secp256k1 signature (64), ML-DSA-65 signature (3,309),
height bound}. The keys and signatures are the binding the apps already build
(`pqsig.Binding`), byte for byte, so the API, the apps and the chain check the
same message. The new prefix lives in the existing store: no store upgrade.

### `MsgBindPQKeys`

Signed by the account (`signer`). Carries the binding's fields.

- The binding's address must be the signer.
- `pqsig.VerifyBinding(binding, signer)`: shapes, the secp256k1 key is the
  signer's, both signatures over `pqsig.Binding.Message` (ML-DSA context
  `yamale/pq-binding/v1`). This is pure Go over fixed-size inputs, so it is
  deterministic and safe in consensus.
- A fixed gas charge for the ML-DSA-65 verification (a parameter-free
  constant, `PQBindGas = 400000`), consumed before the check, beside the
  ordinary per-byte cost of a ~6.6 KB transaction.
- No binding yet: stored, event `pq_binding_bound` {address, digest}.
- The same keys again (same digest): succeeds and changes nothing, so an app
  that lost the answer can send it again.
- Other keys: refused, "this address already has post-quantum keys bound; only
  governance can clear them".

### `MsgClearPQBinding`

Authority: the governance module account (the module's existing authority).
Removes the binding of `address`, with `reason` (free text, at most 512
bytes), event `pq_binding_cleared` {address, digest, reason}. A missing
binding is an error. After a clear, the account binds again at its next open.

### Queries and genesis

- `PQBinding(address)` → the binding, or NotFound. REST
  `/yamale/blockchain/alias/v1/pq_binding/{address}`.
- `PQBindings` (paginated).
- Genesis exports and imports the map; validation runs `pqsig.VerifyBinding`
  on each entry and refuses duplicates. Derived state is none.

### Upgrade `pq-bindings`

The handler runs migrations, counts the (zero) bindings and logs that the
message exists. No store upgrade, no parameter change. Proposed by Claude;
the owner votes.

## The traceability API

- **Reads the chain first.** `loadPq` asks the local node's REST
  (`--rest`, already a flag) for `PQBinding(address)`. A chain binding is live
  for good. Without one it falls back to its own record, exactly as now: a
  pending claim is live while not expired, and a record it already made active
  (an account activated at the API between part 3 and this part) stays live
  until the account binds on chain. That is the transition: nothing is refused
  that was accepted the day before the upgrade. A chain answer is cached in memory for five
  minutes; a NotFound is not cached. A REST failure is a storage fault (500),
  as an unreadable file is since part 3.
- **The chain wins.** A claim (`pq-claim`) whose keys differ from the chain's
  binding answers 409, "this address's post-quantum keys are bound on chain".
  A claim of the chain's own keys answers 200, as for an active binding today.
- **The read route** answers the chain's binding with `state: "active"` and
  `on_chain: true` when there is one, otherwise the file record (`on_chain:
  false`), otherwise 404.
- **`pq-activate` is retired.** It answers 410 Gone, "activation is now the
  transaction MsgBindPQKeys". The file store keeps its records; nothing is
  deleted.
- **The sponsor pays for it.** `/blockchain.alias.v1.MsgBindPQKeys` joins
  `ownerMessages`, `ownerList` becomes 5, and existing allowances are re-granted
  once through the existing mechanism. Every sponsor answer carries `list`
  (`ownerList`), and the apps record that number, not their own constant; an
  answer without it is recorded as stale, so the app asks again.
- `pq-binding-clear` refuses a binding that is on chain and prints the
  governance message to propose instead.

The custodian needs no change: it already asks the API.

## The apps

`activateBinding` (`clients/shared/account/pqclient.ts`), used by the
accounts page, Pay and Jewels through `pqstate.ts`, sends `MsgBindPQKeys`
instead of the activate request:

1. Make sure the account is sponsored (`/v1/sponsor`, which also re-grants an
   allowance of an older list).
2. Sign and broadcast with the account's key through the SDK's `ChainSigner`,
   with the sponsor as fee granter, as the apps' other sponsored messages do.
3. Results keep their meaning: `ok` (committed, or the same keys already on
   chain), `conflict` (other keys on chain), `unreachable` (anything else; the
   claim stays pending and the next open tries again).

The accounts page has no chain connection, so it claims and backs the seed
up but leaves the transaction to the account's next open in Pay or Jewels
(decided during the build, 2026-12-14). Pay accounts are sponsored through the
same `/v1/sponsor` route as Jewels; Pay reaches it through a new gate route,
`/api/accounts/v1/sponsor`, with the limits of its neighbours. An open waits
at most five seconds for the activation and otherwise carries on: the account
already signs with its pending claim, and the next open retries.

The SDK gains the message's encoder and the query's reader; the shared
vectors (`testdata/vectors/pq-account.json`) prove the bytes the apps sign are
the bytes the chain checks.

## Rollout

1. Build and test the chain (unit, keeper, genesis round trip, simulation),
   the API and the apps.
2. Propose the upgrade on devnet-2; the owner votes. Install the new binary
   on both validators before the height (the devnet-2 upgrade recipe).
3. After the height: the API (reads the chain, retires `pq-activate`,
   list 5), then the accounts page, Pay and Jewels.
4. Live check with a throwaway account: claim, bind on chain, read it back
   through the chain and the API, a request signed with the bound key passes,
   a second bind with other keys is refused.

**Migration.** No binding was active when part 3 went live, but an unenrolled
account that opens between part 3 and this upgrade is activated at the API.
Such a record stays live (above), and the apps move it on chain: at every open,
a binding the read route reports `state: "active"` with `on_chain: false` is
sent as `MsgBindPQKeys`. An enrolled account activates only once the Pi's
recovery service has backed its seed up, by transaction from the start.

## Out of scope

- Hybrid secp256k1 + ML-DSA-65 transaction signatures (a later part).
- Validators' keys (CometBFT, upstream).
- Rotating bound keys other than a governance clear followed by a new bind.
