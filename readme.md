# Yamale

**A quantum-ready settlement chain for institutions that have to answer to somebody.**

Yamale is a permissioned blockchain for payments between regulated institutions,
national currencies, public registers (land, livestock, jewellery) and
investments in real assets. It is built for finance ministries, central banks,
registries and the businesses they supervise. Transactions are final in about
five seconds. Its rules bind the people who operate it as well as the people who
use it, and its accounts already carry post-quantum keys.

**Status: pre-testnet.** Not audited. It runs on a development network,
`yamale-devnet-2`, whose units have no value. Do not put money on it.

[Try the apps](https://chain.yamaletech.com/) ·
[Explorer](https://explorer.yamaletech.com/) ·
[Documentation](docs/README.md) ·
[What is built and what is not](docs/scope/gaps.md)

---

## Quantum-ready

Most blockchains protect every account with one elliptic-curve signature. A
large enough quantum computer could work out the private key from the public one
and sign in the owner's name. None exists today, but two things cannot wait for
one:

- **Data recorded now can be decrypted later.** Payment details encrypted with
  classical keys alone and kept for years are exposed from the day they are
  written.
- **Moving every account to new keys takes years.** A chain that starts when the
  threat arrives starts too late.

Yamale's answer is **hybrid: post-quantum cryptography beside classical
cryptography, never instead of it.** An attacker has to break both. If one of the
new algorithms turns out to be weak, security falls back to what it is today and
not below it. The algorithms are the NIST standards: **ML-DSA-65** (FIPS 204) for
signatures, and **ML-KEM-768** (FIPS 203) combined with X25519, as X-Wing, for
encryption.

### What is running on the development network

| Layer | How it is protected |
|---|---|
| **Accounts** | An account opened in Yamale's apps gets post-quantum keys beside its classical one, tied to its address on the chain. The first keys recorded stay: a stolen classical key cannot replace them, and only a governance vote can clear them. |
| **Transactions** | A transaction can carry two signatures, secp256k1 and ML-DSA-65. The chain checks both and refuses the transaction if the second is wrong. The address does not change. |
| **Leaving the protection** | Taking an account's key into self-custody, the one step that exempts it from the rule below, always needs both signatures. A stolen classical key is not enough. |
| **Payment details** | Kept off the chain in encrypted envelopes. An envelope uses X-Wing for each recipient that has registered a hybrid key. |
| **Requests to Yamale's services** | Signed requests to the traceability service and the account custodian must carry both signatures. |
| **Sign-in between apps** | The account passes from the accounts page to an app sealed with X-Wing. |
| **Websites** | Connections use the hybrid X25519MLKEM768 key exchange when the browser supports it. |

### The switch

Whether two signatures are *mandatory* is a parameter of the chain,
`pq_signatures_required`, and only a governance vote can change it. It is **off
today**: accounts with post-quantum keys may sign twice, and the chain checks it
when they do. Turning it on makes both signatures compulsory for every account
that has registered keys, except those already in self-custody. That needs a
vote, not a new chain or new addresses.

### What is still classical

- **Validators** sign blocks with ed25519 and connect to each other over
  Curve25519. Both come from CometBFT, the consensus engine.
- **Accounts without registered post-quantum keys** sign with secp256k1 alone.
- **Envelopes** use classical encryption for recipients with no hybrid key.

"Quantum-ready" therefore means that the keys, the formats, the checks and the
switch are in place and running. It does not mean that every part of the network
already resists a quantum computer. The full analysis is in the
[post-quantum design](docs/superpowers/specs/2026-12-03-post-quantum-design.md),
and the open points are in [gaps.md](docs/scope/gaps.md).

---

## What the chain does

### Money and payments

- **Institutional payments** (`paymsg`): credit transfers shaped like ISO 20022,
  with the end-to-end reference and purpose code as proper fields. Only approved
  institutions can send them, for customers they have registered.
- **National currencies** (`stablecoin`): one approved issuer per currency, and
  only that issuer can mint or redeem. The development network carries 44 African
  currencies as test units.
- **Netting** (`netting`): institutions settle retail activity on their own books
  and submit only what they owe each other, netted against reserves paid in
  advance. High-value items settle one by one.
- **Exchange** (`amm`): liquidity pools between currencies, priced by the pool's
  own reserves.
- **Prices and valuations** (`oracle`): exchange rates agreed by the validators,
  and real assets valued by appointed, named appraisers. A rate too old to trust
  is not used.
- **Assets held elsewhere** (`custody`): a claim is issued here only once enough
  attestors confirm that a custodian holds the asset.

### Registers and real assets

- **Land** (`land`): one title per survey, deeds, mortgages and restrictions.
  A transfer needs independent registry offices to attest it, and anybody can
  object.
- **Livestock** (`herd`): animals identified by chip, tattoo or national number,
  with pedigrees the chain checks and supervised sales.
- **Jewellery** (`jewel`): each piece has its own record, issued by an admitted
  jeweller. It changes owner by offer and acceptance, by a sale, or by a claim
  made with its ownership card and approved by the shop. It can be reported
  stolen.
- **Tokenised assets** (`tokenisation`): a fixed number of shares in a real asset,
  with income paid to holders according to how long they held them.
- **Private placements** (`syndicate`): investors' money is held by the chain
  until a deal closes, and goes back if it does not reach its minimum.
- **Secondary market** (`market`): fixed-price listings, auctions and an order
  book for those shares.

### Control and accountability

- **Identity and jurisdiction** (`alias`): a readable user ID for each account,
  the country it belongs to, and roles limited to that country. It also holds the
  post-quantum keys.
- **Shared treasuries** (`treasury`): roles, spending limits, escrow and vesting.
  Money committed to somebody cannot be spent by anyone else.
- **Freezing and recovery** (`enforcement`): a stolen balance can be frozen in
  the next block. Taking it needs a two-thirds vote and leaves a public record.
- **Self-custody** (`selfcustody`): a customer can take full control of their own
  key, after a warning and a waiting period.
- **Constitution** (`constitution`): thirteen limits that an ordinary governance
  vote cannot change.
- **Validators** (`validatorgov`): admitted by governance, with limits on how much
  one entity, owner or country can hold.
- **Issuance and fees** (`emission`, `builderfee`): a shrinking issuance that
  approaches a fixed cap, and a share of fees for the developers whose features
  are used.

---

## What it refuses

A chain like this is easier to judge by what it will not do.

| | |
|---|---|
| **Payments** | An institution no authority approved, or a customer that institution never registered. |
| **Currencies** | A second issuer for a currency that already has one. |
| **Land** | A second title over the same survey. A transfer somebody has objected to: the objection stops it. The objector needs no legal standing, because the people this protects can rarely prove it. |
| **Tokenised assets** | Issuing more shares later: the number is fixed at the start. |
| **Netting** | An obligation the sender's reserve does not already cover. |
| **Seizure** | Anything below two thirds of the validators' voting power, or sent anywhere but the address the constitution names. A freeze expires by itself unless a case passes. |
| **Governance** | Changing one of the thirteen limits by ordinary proposal. An amendment needs 80% of voting power and then a seven-day wait. |

---

## The apps

| For | Apps |
|---|---|
| **Anyone** | [Yamale Pay](https://pay.yamaletech.com/) · [Explorer](https://explorer.yamaletech.com/) · [Yamale Jewels](https://traceability.yamaletech.com/) (traceability) · [Land register](https://land.yamaletech.com/) · [Livestock register](https://ladoum.yamaletech.com/) · [Identify an animal](https://herd.yamaletech.com/) · [Guided tour](https://demo.yamaletech.com/) |
| **Institutions** | [Wallet](https://wallet.yamaletech.com/) · [Onboarding](https://institution.yamaletech.com/) · [Safe](https://safe.yamaletech.com/) · [Markets](https://markets.yamaletech.com/) · [Tokenisation](https://rwa.yamaletech.com/) · [Syndicate](https://syndicate.yamaletech.com/) |
| **Supervisors and operators** | [Governance](https://governance.yamaletech.com/) · [Oversight](https://oversight.yamaletech.com/) · [Foundation](https://foundation.yamaletech.com/) · [Validator console](https://validator.yamaletech.com/) |

In Yamale Pay and Yamale Jewels a person signs in with a password and never
handles a recovery phrase. The key is sealed under that password first, and only
then split between the device, a custodian service and a recovery service. No
single service can open it or sign with it.

## How it is built

Yamale uses Cosmos SDK v0.53 and CometBFT v0.38: proof-of-stake consensus in
which a block, once committed, is final. Validators are admitted by a governance
vote instead of an open auction.

It is meant to be deployed by others rather than run as one network for
everybody, so it comes in profiles. The **settlement** profile leaves out the
native token's issuance and the commercial modules, for a deployment that wants
payments and nothing else. **IBC**, the connection to other chains, is left out
unless a build asks for it.

## The development network is not the mainnet

`yamale-devnet-2` exists to build and demonstrate. One team runs both of its
validators, and one of the two holds about 96% of the voting power (read on
24 December 2026). The limits on concentration are opened to 100% there, because
a network run by one team could not meet them.

**None of that is meant for a mainnet.** The defaults written into the chain are
for a network of independent operators:

| Limit | Default | Development network |
|---|---|---|
| Voting power of one entity | 20% | 100% |
| Voting power of one owner, across all their entities | 25% | 100% |
| Voting power under one country's authority | 33.33% | 100% |
| Smallest set of validators these limits act on | 5 | 1 |

With those defaults, no single operator, owner or country can reach the two
thirds a seizure needs, or block one alone. There is no mainnet yet.

## Honest limitations

- **No audit has been performed.** Two independent reviews with non-overlapping
  scopes are required before any commercial deployment.
- **No institutional payment has been made** on the development network, and
  netting is switched off there.
- **Account recovery is offline** until about January 2027.
- **Two signatures are not yet mandatory**, as explained above.

## Read more

- **[docs/scope/gaps.md](docs/scope/gaps.md)**: what is built, what is only
  designed, and every known defect. Read it before believing anything else.
- **[docs/guides/](docs/guides/)**: how each part works and why, including
  [running a local chain](docs/guides/local-devnet.md).
- **[docs/reference/](docs/reference/)**: every message, query, parameter and
  error, generated from the code.

## Licence

**Proprietary.** See [LICENSE](LICENSE). All rights reserved.

You may read, compile, run and audit this software on a test network, and you
may publish what you find: security research on a system meant to hold public
money should not need anybody's permission. Running it on a network carrying
real value, or distributing it, requires a written agreement.
