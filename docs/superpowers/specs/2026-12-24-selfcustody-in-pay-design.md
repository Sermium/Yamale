# Taking your own key, in Pay

Status: built 2026-12-24 on branch `selfcustody-in-pay`. Nothing is offered to
anybody until governance publishes the new terms (below).

`x/selfcustody` has been on devnet-2 since September: ask, wait 48 hours,
confirm. No app offered it. The rule that makes two signatures mandatory
(`2026-12-22-pq-step4-part5-transaction-signatures-design.md`) needs a way out
that people can use, and this is it.

## The terms had to change first

The published text (version 2026-09-1) describes the threshold accounts removed
on 2026-09-22: "it was created in three pieces ... it has never existed in one
piece", "moving your money needs two of the three pieces". Today the key exists
whole on the device, sealed under the password. Asking somebody to accept a false
text would make the acceptance worthless. Nobody has accepted it (count: 0).

Version 2026-12-1 (`x/selfcustody/types/acknowledgement-v2.md`, public copy in
`docs/legal/`) says what is true now: who holds what, that the post-quantum
protection ends, that the services go on keeping their parts, and that the
platform is no longer responsible for the key after the confirmation. **The owner
approves the wording before the vote.**

Publishing it needs a vote on `MsgUpdateParams` and no upgrade: the chain checks a
version and a fingerprint, not a file. The message replaces every parameter, so it
carries the delay (172,800 s) and the expiry (2,592,000 s) unchanged. The text in
the binary is only the default of a new chain.

## Where, and what a person sees

**Pay, Settings, App.** Pay holds the account, signs with both keys and
its transactions cost the person nothing. The accounts page has no chain of its
own. The Wallet refuses to add its second signature to these steps for another
app, and its own phrase accounts already have their key.

1. **Terms.** The main points in the person's language, then the full text in
   English (the chain records the fingerprint of one exact text), a tick and the
   password.
2. **Ask.** The custodian emails the owner first; if it cannot, nothing is sent
   to the chain. An account with no registered email is told so and may go on.
3. **Wait.** Pay, Jewels and the accounts page show a banner, read from the chain,
   for as long as the request is open. Cancelling is one button and asks for
   nothing.
4. **Confirm.** The terms, the tick and the password again.
5. **The key.** 64 hex digits, shown after the password, only once the chain says
   the account is recorded. The post-quantum seed is not shown: the account no
   longer needs it.

Pay compares its text with the fingerprint on chain and offers nothing if they
differ. Before the vote, the card says the terms are not published yet.

## The email

`POST /v1/selfcustody/notice` at the custodian, signed by the account with both
keys (the reset's key-signed form, purposes `selfcustody-requested`,
`-cancelled`, `-confirmed`; the date is under the signature). The service stores
no address: the app supplies it and the blind index checks it. One per minute and
five an hour for each kind.

It cannot announce a request sent to the chain without the app. Whoever does that
holds both keys of the account already. The banner covers that case.

## Not done

- The Cosmos armored key file (the September decision named it beside the hex).
- A second signature from the command line.
- The `/keys/` console still describes the threshold accounts and links to version
  1 of the text.
