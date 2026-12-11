# Money sent to an email waits on the chain: x/emailpay

Status: decisions taken 2026-11-26 (see the end); nothing built yet. The sealed
boxes were switched to X-Wing on 2026-12-11, before any code (post-quantum
step 3).

## What it replaces, and why

Today, money sent to an email address goes into a one-time account whose key is
derived from a secret in a link (clients/app/src/emailTransfer.ts). The platform
emails the link; the recipient opens it, signs in or creates an account, and
claims. Three weaknesses:

- **The link is the money.** Without the optional code, whoever reads the email
  (or the mailer that sent it) can take it.
- **There is a claim step.** The recipient must open that exact link on a device
  where they then sign in. Lose the email, and the money is stuck until the
  sender takes it back.
- **The sender's device holds the secret.** Clear the browser and the sender can
  no longer take the money back.

What the owner asked for (2026-11-26): when the email has no account, the money
waits "under the email" and becomes the person's when they register; registering
already proves the email, because both account services email a code and refuse
an enrolment without it. No claim phase.

A real account cannot be created in advance: an account is a key, and the key is
made on the person's device when they choose a password. Anyone who made it for
them would hold it. So the money waits in an **escrow addressed to the email**,
and is released to whichever account registers with that email.

## What people see

**Sender (pay).** "Send to an email". If the email already has an account, the
money goes straight to it, as now. If not: "Kept for alice@example.com until she
creates her Yamale account, for up to 7 days. You can take it back until then."
The sender can add a short message (up to 280 characters) for the recipient.
The list of waiting sends comes from the chain, so it survives a cleared browser
and another device.

**Recipient.** An email from Yamale: "Amara Diallo (amara@example.org) sent you
50 USDC. Create your Yamale account with this address to receive it." Below it
comes the sender's message, if there is one, set apart as "Message from
amara@example.org". No link to guard and no secret in it. Only a link to the
sign-up page. They register in any Yamale app. The emailed code proves the
address, and the money arrives in the account a few seconds later, with the
message: "50 USDC from Amara Diallo, waited 3 days".

**After 7 days** with no registration, the money goes back to the sender
automatically.

## Trust model, stated plainly

Release needs a signed statement from **both** account services, the custodian
(yamale-us) and the recovery service (the Pi): "the account at address A
registered with the email this escrow was sent to, and proved it with our code".
The chain checks both signatures and nothing else about the email.

So the two services together can direct a waiting escrow to any address. Both are
run by Yamalé today. That is the same operator who sends the emails, and so who
could already read a link in today's design. The escrow is therefore **not less
trusted than the current scheme, and is safer** in three ways:

- the email carries nothing that moves money;
- one compromised service is not enough;
- the sender can always take the money back until release.

It is not trustless, and the screens must not say it is. A future third,
independent attestor (a partner) is a parameter change, not a redesign.

## On-chain design

A new module, `x/emailpay`. Four messages, two queries for people, one for the
services.

### State

| Collection | Key | Value | Notes |
|---|---|---|---|
| `Params` | Item | `Params` | written by InitGenesis always |
| `NextID` | Sequence | uint64 | ids start at **1**; 0 means unset in proto3 |
| `Escrows` | Map[uint64] | `Escrow` | open escrows only; removed on release, cancel or expiry |
| `BySender` | KeySet[Pair[sender, id]] | - | derived; rebuilt by InitGenesis, never exported |
| `ByExpiry` | KeySet[Pair[unix seconds, id]] | - | derived; rebuilt by InitGenesis, never exported |

Prefixes 0x01..0x05, never reused. Closed escrows are not kept: their history is
in the events and the indexer, not in consensus.

```proto
message Escrow {
  uint64 id = 1;
  string sender = 2;
  cosmos.base.v1beta1.Coin amount = 3;      // one coin, one currency
  bytes commitment = 4;                      // sha256("yamale/emailpay/v1" || salt || email), 32 bytes
  repeated bytes sealed = 5;                 // one box per attestor, in Params.attestors order
  google.protobuf.Timestamp created = 6;
  google.protobuf.Timestamp expires = 7;
}

message Attestor {
  string name = 1;           // "custodian", "recovery"
  bytes sign_pubkey = 2;     // secp256k1, compressed, 33 bytes
  bytes seal_pubkey = 3;     // X-Wing (ML-KEM-768 + X25519), 1,216 bytes
}

message Params {
  repeated Attestor attestors = 1;               // all must sign a release
  uint64 expiry_seconds = 2;                      // default 604800 (7 days)
  repeated cosmos.base.v1beta1.Coin minimums = 3; // the allowed denoms, each with its smallest amount
  uint32 max_open_per_sender = 4;                 // default 20
  uint32 max_expiries_per_block = 5;              // default 100
}
```

**The email never appears on chain.** The commitment uses a random 32-byte salt
that is not on chain, so it cannot be matched against a list of addresses. Each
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

so every box is exactly 2,173 bytes (1 + 1,120 + 12 + 1,024 + 16). The plaintext
is binary and exactly 1,024 bytes, so the length leaks neither the address nor
the message:

    plaintext = u16be len(email) || email || salt (32) || u16be len(note) || note
                || zero bytes, up to exactly 1,024

`email` is UTF-8, lower-cased, at most 188 bytes. `salt` is the 32-byte commitment
salt. `note` is the sender's message: UTF-8, at most 280 characters and 800 bytes,
possibly empty. The caps add up: 2 + 188 + 32 + 2 + 800 = 1,024, so the longest
allowed content fills the plaintext with no padding. A service that opens a box
refuses it unless the plaintext parses exactly this way (both lengths within
their caps and inside the 1,024 bytes) and every padding byte is zero. Like the
address, the note never appears on chain in the clear.

**Size on chain.** Each escrow stores one box per attestor, 2 × 2,173 = 4,346
bytes (about 4.3 KB) of sealed boxes, roughly double what the earlier boxes took.
With `max_open_per_sender` at 20, one sender can hold about 87 KB of boxes in
state. The state size, the transaction size limit and the gas for
MsgSendToEmail have to account for this.

**The sender's identity is not in the box.** The custodian takes the sender's
name and email from its own records for the sending address, so a sender cannot
pose as somebody else. The name comes from x/alias.

### Messages

**MsgSendToEmail** `{sender, amount, commitment, sealed[]}`. Signer: sender.
- `amount.denom` is in `minimums` and `amount` ≥ that minimum.
- `commitment` is 32 bytes. `len(sealed)` equals `len(attestors)`, and each box is
  exactly 2,173 bytes and begins with the version byte 0x01.
- The sender has fewer than `max_open_per_sender` open escrows.
- The amount moves sender → module account through the bank. The **freeze and
  every send restriction apply** (x/enforcement's SendRestriction sits on the
  bank keeper), so a frozen account cannot send to an email.
- Writes the escrow, with expires = block time + `expiry_seconds`. Emits
  `email_send_created{id, sender, amount, expires}`.

**MsgCancelEmailSend** `{sender, id}`. Signer: the escrow's sender, and nobody
else. The escrow must be open. Module → sender, then the escrow is removed.
Allowed even after `expires`, while the end-of-block refund has not reached it
yet. Emits `email_send_cancelled`.

**MsgReleaseEmailSend** `{submitter, id, recipient, signatures[]}`. Signer:
**anyone**. The submitter is only a relayer, and the money can only go to
`recipient`.
- The escrow is open and block time < `expires`.
- `len(signatures)` equals `len(attestors)`. `signatures[i]` verifies under
  `attestors[i].sign_pubkey` over:

  ```
  sha256( "yamale/emailpay/release/v1" || chain_id || be64(id) || recipient_address_bytes || commitment )
  ```

  The signatures are 64-byte compact and must be low-S. Binding `chain_id`, `id`
  and `commitment` means a signature cannot be replayed on another chain, used on
  another escrow, or used on this escrow if it were ever re-created.
- `recipient` is not a blocked address (module accounts refuse; see
  blocked-module-accounts).
- Module → recipient through the bank, then the escrow is removed. Emits
  `email_send_released{id, recipient}`.

**MsgUpdateParams** `{authority, params}`. Signer: the gov module account only.
Validates:
- at least one attestor;
- the sign keys are 33 bytes and parse; the seal keys pass
  `xwing.ValidatePublicKey` (1,216 bytes, no low-order X25519 half, and the ML-KEM public key passes the
  modulus check: every coefficient is below q);
- the sign keys are distinct, and so are the seal keys;
- every minimum is positive;
- every limit is at least 1.

### End of block

The block refunds expired escrows: walk `ByExpiry` up to block time, at most
`max_expiries_per_block` per block (refund module → sender, remove, emit
`email_send_expired`). A backlog carries over to the next block. Nothing in the
block divides by a parameter, but `Params.Validate` still refuses zero for both
limits (genesis-divisor-halts-the-chain).

### Queries

- `Escrow(id)`;
- `EscrowsBySender(sender, pagination)` for the sender's list;
- `EscrowsAfter(id, limit)` so a service can catch up on new escrows in order;
- `Params`.

### Invariant

The module account's balance equals the sum of the open escrows' amounts, per
denom. It is registered as a crisis-style invariant and checked in the keeper
tests after every operation.

### Wiring

- Module account `emailpay` with **no** Minter or Burner permission. It is added
  to `blockAccAddrs` so a direct bank send to it is refused instead of stranding
  money.
- EndBlocker placed after x/enforcement, so a freeze made in a block applies
  before that block's refunds (refunds are receipts, which a freeze allows, but
  the order should not depend on that).

## Account services (tools/custodian, both roles)

Each service gets two new keys:
- the release-signing key, secp256k1: `/etc/yamale/custodian.emailpay-sign-key`, and
  `/etc/yamale/recovery.emailpay-sign-key` on the Pi;
- the seal key, a 32-byte X-Wing seed: `/etc/yamale/custodian.emailpay-seal-key`, and
  `/etc/yamale/recovery.emailpay-seal-key` on the Pi.

They live outside the data directory, like the sign-in code key. They are never
printed; only their public halves go into Params.

**Catching up.** On demand, each service reads `EscrowsAfter(last_seen)`, opens
the box addressed to it, checks that the commitment matches what it opened, and
keeps an index `email → [escrow id]` in its own store. The index can be rebuilt
from the chain, so losing it costs only a rescan. A box that does not open, or
does not match its commitment, is ignored. That escrow then never gets both
signatures and goes back to the sender at expiry.

**Attesting.** New endpoint `POST /v1/emailpay/attest`. The request is signed by
the account's own key, like the other account requests. The service:
1. finds the account it enrolled for that key, which has its email and its
   address;
2. catches up;
3. returns a signature for every open escrow indexed under that email, with the
   sender's message from the box, so the app can show it when the money
   arrives.

It never signs for an email whose account it did not enrol after a verified
code. That is the whole of the guarantee.

**Telling the recipient (custodian only).** A background loop every 30 s catches
up, and emails the recipient of each new escrow once. The email gives:
- the sender's name and email address, from the custodian's own records;
- the amount;
- the sender's message, as plain text under "Message from <sender email>",
  never as HTML, and with no address in it turned into a link;
- the sign-up link.

The custodian sends no invitation for a sender it has not enrolled, since it
would have no name or address to vouch for. pay only offers sending to an
email from an enrolled account. Limits:
- 5 invitation emails per sender per day;
- one email per recipient per day, as a digest;
- none to an address that bounced before.

An escrow whose email was not sent still releases normally if the person
registers anyway.

**Rotating a key.** The new public keys go into Params by proposal. The service
keeps the old seal key until every escrow sealed to it has closed: at most
`expiry_seconds` after the proposal. The HKDF info binds `seal_pubkey`, so while
the service holds an old and a new seal key it cannot tell which one a box was
sealed to; it tries each key in turn until one opens it.

## Relay (accounts API, tools/traceabilityapi)

`POST /api/accounts/emailpay/release {id, recipient, signatures}` broadcasts
MsgReleaseEmailSend from the sponsor account (YAMALE-ONBOARD), which pays the fee.
A new account has nothing to pay fees with on mainnet. The endpoint only relays,
and gains no power from it: a bad signature fails on chain. It is rate-limited
per recipient.

## Clients

- **pay, sending.** Look the email up, as now.
  - If it has an account: an ordinary send.
  - If not: draw a salt, compute the commitment, seal the plaintext above to
    each attestor's `seal_pubkey` from Params, and broadcast MsgSendToEmail.
  - The waiting list and "Take it back" (MsgCancelEmailSend) read from
    `EscrowsBySender`. The email and the message shown next to each item are
    kept on the device; when they are missing, the list says "an email address".
- **Every app, receiving.** After enrolment, and at each start while signed in:
  1. ask both services to attest;
  2. if both return signatures for the same escrow, post them to the relay;
  3. show "50 USDC from Amara Diallo arrived", with the sender's message.

  This also covers the race where someone registered between the lookup and the
  send.
- **Retiring the link.** New sends stop using one-time accounts. pay keeps the
  receive panel for links already sent, so none of that money is stranded, and
  drops it once none is left.

## Abuse and failure

| Case | Outcome |
|---|---|
| Sender spams escrows to strangers | minimum amount, 20 open per sender, fee, and invitation limits; unclaimed money returns to the spammer at expiry |
| Someone registers with an email they don't own | impossible without the code that both services emailed to that address |
| Recipient's mailbox is compromised | the attacker can register and receive, the same as with any account recovery by email |
| One service is down | no release until it is back; the money is safe and the sender can still cancel |
| A service's index is lost | rescan from the chain |
| Sender seals a wrong or mismatched box | never released; refunded at expiry |
| Sender uses the message to phish | it arrives as plain text, under the sender's real email address, which the custodian vouches for; the sender is a known, enrolled account |
| Release and cancel race in one block | the first in the block wins; the second fails cleanly ("no open escrow") |
| Sender frozen after sending | can still cancel or be refunded (a receipt); cannot send a new one |
| Recipient frozen | receives (x/enforcement blocks sending, not receiving) |
| Restricted denom (KYC-gated token) | not in `minimums`, refused at send; even if allowed, the bank restriction applies on both legs |

## Testing

- **Keeper tests** on testutil/integration with real bank balances:
  - each message's success path and every refusal above;
  - the invariant after every operation;
  - expiry with a backlog larger than `max_expiries_per_block`;
  - genesis export → import byte-identical, with the indexes rebuilt.
- **Signature vectors.** A Go test and a TypeScript test both compute the release
  digest and an X-Wing box from fixed inputs (the encapsulation randomness
  included, as testdata/vectors/xwing-draft.json does) and must agree byte for byte, so the
  services and the client cannot drift from the chain. A fixed vector needs fixed
  encapsulation randomness on the TypeScript side too. noble's
  `encapsulate(publicKey, rand)` accepts it, but `clients/sdk/src/xwing.ts` does not
  pass it through yet, so the escrow implementation must add that.
- **Simulation.** Send and cancel as weighted operations. Release needs attestor
  keys, so the simulation genesis seeds known attestor keys and the release
  operation signs with them (sim-genesis-seeds-approvals). Check the "ok" counts
  after a run.
- **Services:** catch-up, attest only for enrolled-and-verified emails, rescan
  after index loss, invitation limits.
- **Live on devnet-2:**
  1. send to a fresh email;
  2. register with it in Jewels and watch the money arrive;
  3. send again, then cancel;
  4. send with a short expiry set by proposal and watch the refund;
  5. check that a frozen sender is refused.

## Delivery

1. x/emailpay with its tests and simulation (local devnet).
2. Services: keys, catch-up, attest endpoint, invitation loop. Deploy both.
3. Relay endpoint on the accounts API.
4. pay sending, and receiving in pay, Jewels and the accounts page.
5. Upgrade on devnet-2. The handler adds the store and writes Params with both
   services' public keys. I submit the proposal; the owner votes.
6. Stop new link sends, after the first escrow is released on devnet-2.

Adding a module is consensus-breaking: step 5 is a coordinated upgrade of all
three validators, following devnet2-upgrade-run-recipe.

## Decisions taken (owner, 2026-11-26)

1. **Money waits 7 days**, then returns to the sender.
2. **The smallest amount is 1 USDC**, or the equivalent for each allowed
   currency. USDC, YML and the platform stablecoins are allowed; restricted
   tokens are not.
3. **The optional code** passed on another channel is dropped. The registration
   code proves the email.
4. **The invitation names the sender**, with their name and email address, and
   carries a message the sender can add.
