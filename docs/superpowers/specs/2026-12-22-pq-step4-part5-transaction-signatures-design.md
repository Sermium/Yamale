# Post-quantum step 4, part 5: two signatures on transactions

Status: approved in conversation 2026-12-22; built and checked on a local chain
the same day. Live on devnet-2 since 2026-12-22 (height 2,005,000), with the rule
off.

This is part 5 of step 4 in `2026-12-03-post-quantum-design.md`. Part 4
(`2026-12-14-pq-step4-part4-bindings-on-chain-design.md`, live since
2026-12-17) put each account's ML-DSA-65 key on chain. Transactions are still
signed with secp256k1 alone, so whoever breaks or steals that key moves the
money. Part 5 makes the chain ask for both.

## Decisions (owner, 2026-12-22)

1. **Every bound account signs twice**, on every transaction, once governance
   turns the rule on. Accounts with no binding are untouched.
2. **The way out is self-custody.** An account whose key was handed over through
   `x/selfcustody` (requested, waited, confirmed) signs with secp256k1 alone.
   Both steps are the account's own transactions, so with the rule on they carry
   both signatures: the classic key alone cannot escape the rule. **The chain asks
   for both on these two steps even while the rule is off** (added by the final
   review): a disclosure is permanent, so a stolen classic key could otherwise
   take the account out before the rule starts.
3. Its own upgrade, `pq-tx-signatures`; the owner casts the vote. The rule starts
   off, and a second vote turns it on.

## How the signature travels

The transaction body's `extension_options` carries one
`blockchain.alias.v1.PQTxSignatures`: a list of {signer address, ML-DSA-65
signature (3,309 bytes)}, one per bound signer.

- **What is signed.** The ML-DSA-65 signature is over the protobuf `SignDoc` of
  the same transaction *without* the extension: body bytes, auth info bytes,
  chain id, account number. The context string is `yamale/tx/v1`. Messages, memo,
  timeout, fee, gas, granter, sequence and chain are all covered.
- **The extension is the last field of the body**, and appears once. The chain
  finds it by its position in the raw bytes and removes exactly those bytes; it
  never re-encodes the body, so there is no second encoding to disagree about.
- **The secp256k1 signature is made last**, over the whole body, extension
  included. So the second signature cannot be stripped or swapped in transit.
- It is a *critical* extension: a node that does not know it refuses the
  transaction rather than ignoring it.
- Amino JSON signing does not allow extensions, so a bound account signs in
  direct mode. Yamale's apps already do.

Rejected: a hybrid public-key type (it changes every address) and a custom sign
mode (it means patching the SDK).

## What the chain checks

A decorator in `x/alias/ante`, directly after the SDK's own signature check, so
that only somebody holding the account's classic key can make a node verify
ML-DSA.

1. Another critical extension, or ours twice, or ours not last: refused.
2. Every entry names a signer of the transaction, once. The signer has a
   binding, and the signature verifies under its ML-DSA-65 key. A wrong
   signature is refused whether or not the rule is on.
3. A message that requests or confirms self-custody for a bound account, also
   inside `x/authz` `MsgExec`, needs that account's own entry, whatever the
   parameter says. Cancelling does not: it protects the account.
4. With `pq_signatures_required` on, every signer (fee payer included) that has
   a binding and is not disclosed in `x/selfcustody` must have an entry.

A fee *granter* signs nothing, and neither does an `x/authz` granter: the grant
itself was a transaction of theirs. A grant made while the rule was off carries
one signature and keeps working, so bound accounts' grants are listed before the
second vote.

Gas: 10 per byte as today (about 33,000), the binding's read (about 21,000) and
a fixed 10,000 per verification. ML-DSA-65 verification measured 0.23 ms against
0.38 ms for secp256k1 on the same machine, and secp256k1 costs 1,000 gas.
Simulation charges the same and verifies nothing. Recheck verifies nothing, as
in the SDK, but still refuses a missing signature.

An unbound account's transaction costs one more store lookup (1,000 gas).

New errors: `ErrPQSignatureRequired` (27) and `ErrPQSignatureInvalid` (28).
Event `pq_tx_signature` {signer} per verified signature.

## The switch

`pq_signatures_required` in `x/alias` params, false by default, changed by
`MsgUpdateParams` (governance). `MsgUpdateParams` replaces every parameter, so a
later proposal about something else must carry it, or it turns the rule off. The
field's comment says so.

If the rule misfires, governance turns it off: validators' operators are
unbound, so their votes never depend on it.

## Apps

`ChainSigner` (`clients/sdk/src/signing.ts`) takes an optional co-signer: given
the sign bytes, it answers an ML-DSA-65 signature, or null when the account has
none to give. Pay and Jewels pass one built in the shared account code: it asks
the chain before each transaction whether the account is bound, checks that the
seed it holds is the bound one, and signs. If the account is not bound, or this device holds
another seed, the transaction goes out as today and the chain decides.

The Wallet holds a phrase, which gives the classic key only. It receives the
sealed account from the accounts page, over the hand-off Pay and Jewels use,
checks the seed against the binding on chain, and keeps the seed alone, sealed
under the Wallet's password. Applications that sign through it send a
transaction as before; the Wallet appends its signature to the body and returns
the body it signed. They add `PQ_TX_GAS` themselves when the chain holds keys for
the account (`mayBeCosigned`), because the gas limit is fixed before the Wallet
sees the transaction. The Wallet refuses to add its second signature to another
application's request for a self-custody step.

The explorer shows on a transaction that it carries a post-quantum signature.

## Rollout

1. Upgrade `pq-tx-signatures` (the owner votes). Nothing is required yet.
2. Deploy Pay, Jewels and the explorer, only after the upgrade height: before it,
   the chain refuses the extension.
3. Check on the live chain that bound accounts sign twice.
4. The proposal that sets `pq_signatures_required` (the owner votes), once:
   - the **Wallet** can sign twice, or sends such a person to Pay. A Wallet
     account enrolled for protection and later opened in Pay by its email has
     keys bound, and the Wallet (and the consoles that sign through it) holds
     only the classic key: it would be refused;
   - **an app offers the two self-custody steps**. Today none does, and the
     command line cannot make the second signature, so a bound account could not
     take the way out;
   - bound accounts' authz grants, disclosures and pending requests are listed
     and explained.

## What this does not cover

- An account that has never bound: whoever breaks its secp256k1 key can bind
  their own keys to it.
- A lost seed: with the rule on, the account moves nothing until governance
  clears its binding. Enrolled accounts back the seed up.
- An app tab from before the update is refused once the rule is on, until it
  reloads.
- Phrase accounts never opened by email in Pay or Jewels, and the server and
  operator keys: they have no post-quantum keys.
- Validators' consensus keys (ed25519), which wait on CometBFT.
