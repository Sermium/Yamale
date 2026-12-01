# Forgotten password: a reset through both account services

Status: direction chosen by the owner 2026-12-01 ("reset via both services");
the details below are for review. Nothing here is built.

## Why

An account's key is sealed under its password on the device, and the two
account services (custodian on yamale-us, recovery on the Pi) each keep a share
of that sealed copy (tools/custodian, recovery package: seal, then split).
Neither service, nor both together, can open it. So a forgotten password cannot
be reset. Jewels can be moved to a new account by the public 30-day
reassignment, but money in the account is lost. Now that accounts hold USDC,
that is not acceptable.

## What changes in the trust model

A second copy of the key is kept that the password does not protect. It is
locked with a random secret, and that secret is split in two halves, one per
service. **Together, the two services can open any account that has a reset
copy.** One service alone cannot. Yamalé runs both, so Yamalé becomes joint
custodian of every account. The screens must say so: "If you forget your
password, Yamalé can help you reset it."

Three things keep that power from being used quietly:

1. **A 72-hour notice.** A reset is announced by email to the account's address
   at once, and completes only after 72 hours.
2. **The owner can stop it.** A link in the notice cancels it. So does any
   device where the account is still signed in.
3. **The second step is still required.** Starting and finishing a reset both
   need the account's second step (emailed code, authenticator code or PIN).

## What people see

**Forgot password** (on every sign-in form, in every app):

1. Email address, then the account's second step.
2. "Your password will be reset in 72 hours. We have emailed you; if this was
   not you, the email lets you stop it."
3. After 72 hours, on the same device: the second step again, then a new
   password. The account opens; the old password no longer works anywhere.

The device that started the reset keeps a note of it, so the person comes back
to step 3 without retyping. Starting it again from another device is allowed;
the 72 hours count from the first start.

**Change password** (Account page, while signed in): the current password, a
new one, and the second step. Immediate, with an email to say it happened.

## The reset copy

Made on the device, whenever the open key is in hand and the account has none:
at sign-up, and for existing accounts at their next unlock.

```
R  = 32 random bytes
C  = ChaCha20-Poly1305(key = R, nonce, aad = "yamale/reset/v1" || address).encrypt(account key)
Rc = 32 random bytes;  Rr = R XOR Rc
custodian ← {C, nonce, Rc};  recovery ← {C, nonce, Rr}
```

The deposit is signed by the account key, over the digest of what is deposited,
so nobody else can store or replace a reset copy for an account. Each service
keeps its half next to the account's record. A half alone, or C alone, opens
nothing.

## Service endpoints (both roles, tools/custodian)

| Endpoint | Proof | Does |
|---|---|---|
| `POST /v1/reset/deposit` | signed by the account key | stores or replaces {C, nonce, half} |
| `POST /v1/reset/start` | email + second step | opens a reset (ready_at = now + 72 h), emails the notice with a cancel link; a second start returns the open reset |
| `POST /v1/reset/cancel` | the notice's cancel token, or signed by the account key | closes the reset |
| `POST /v1/reset/claim` | reset id + email + second step, after ready_at | returns {C, nonce, half}, closes the reset |
| `POST /v1/password` | signed by the account key + second step | replaces the sealed holding with one under the new password; emails the owner |

- **Shared rules.** Every endpoint takes the failure throttle sign-in uses.
- **One record.** A reset reuses the recovery machinery's records and notices:
  one open reset or recovery per account at a time.
- **Freeze.** The existing `/v1/freeze` also stops a reset.
- **Expiry.** A claim not made within 14 days of `ready_at` expires; the
  person starts again.
- **Cancel tokens.** Each service mints its own cancel token, so the owner gets
  two notices, and either link cancels at both. The page behind the link calls
  the other service, by the reset id.

## The device, finishing a reset

1. It claims from both services and combines the halves into R. It opens C and
   checks that the key gives the account's address.
2. It seals the key under the new password, making a fresh device holding.
3. It replaces the services' holdings through `/v1/password`, signed by the
   recovered key.
4. It makes a new reset copy with a fresh R, so the halves just released are
   dead.

## Abuse and failure

| Case | Outcome |
|---|---|
| Someone with the mailbox and the second step | resets after 72 h unless the owner cancels; the same as any provider's email reset, with a delay |
| Second step is the emailed code | the mailbox alone is enough, after 72 h; the notice goes to the same mailbox, so the sign-up screen will recommend a PIN or an authenticator |
| One service compromised | it holds a half and C: nothing opens |
| Both services compromised | every account with a reset copy can be opened: the cost of this design, stated above |
| One service down | no reset until it is back; signing in with the password still works |
| An old reset claimed after a new password was set | the halves were replaced at step 4, so the old R no longer opens anything |
| Account without a reset copy yet (never unlocked since the release) | "Forgot password" says so plainly; the old 30-day jewel reassignment remains |

## Testing

- **Go.** Deposit signature checks, start and claim refused before 72 h, cancel
  by token and by key, expiry, the throttle, one open reset per account,
  replacement of holdings by `/v1/password`. Both roles.
- **TypeScript.** Split and recombine, the address check, re-sealing, and a
  test vector shared with Go for the deposit digest.
- **Live.** A throwaway account on the devnet: deposit, start, cancel by link;
  start again, wait with a shortened delay on a test build, claim, new password,
  sign in elsewhere with it.

## Delivery

1. Services (both roles), with tests; deploy to yamale-us and the Pi.
2. Shared account code: the reset copy made at sign-up and at unlock, the forgot
   flow, change password.
3. The forgot and change screens in Jewels, Pay and the accounts page, in the
   five languages.

## Decisions for the owner

1. The notice period: 72 hours proposed.
2. Cancelling from the email link alone, without signing in: proposed yes,
   since only the mailbox's owner receives it.
3. Recommending a PIN or an authenticator at sign-up, because with the emailed
   code as second step the mailbox alone resets the password: proposed yes.
