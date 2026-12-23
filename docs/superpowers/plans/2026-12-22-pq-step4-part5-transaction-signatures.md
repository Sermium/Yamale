# Post-quantum step 4, part 5: two signatures on transactions — implementation plan

**Goal:** A bound account's transactions carry an ML-DSA-65 signature beside the secp256k1 one; the chain verifies it, and requires it once governance says so.

Spec: `docs/superpowers/specs/2026-12-22-pq-step4-part5-transaction-signatures-design.md`.

**Constraints:** no commit trailers, no push; no `make` here (run the recipes' commands); `docs/reference` and `clients/sdk/src/generated` are generated; CRLF files are edited byte-wise; run `blockchaind version` after any proto change.

**Exact values:** type URL `/blockchain.alias.v1.PQTxSignatures`; context `yamale/tx/v1`; `PQTxSigGas = 10000`; errors 27 and 28; param `pq_signatures_required` (field 3); event `pq_tx_signature` {signer}; upgrade `pq-tx-signatures`; client gas margin `PQ_TX_GAS = 100_000`.

- [x] **Task 1, protos.** `proto/blockchain/alias/v1/pq_tx_signature.proto`, `params.proto`; generate Go and TypeScript; register the extension in `codec.go`.
- [x] **Task 2, the check.** `pqsig.TxContext`; `x/alias/types/pq_tx_signature.go` (split the body, build the sign bytes); `x/alias/ante` decorator; wire it in `app/ante.go`. Tests: optional and required, wrong signature, stripped, replayed on another sequence or chain, duplicate, not last, unknown signer, unbound, disclosed, two signers, simulate, recheck, gas; and a full ante chain test on real encoded transactions.
- [x] **Task 3, upgrade.** `pq-tx-signatures` in `app/upgrades.go` with its test; reference docs.
- [x] **Task 4, SDK.** Co-signer in `ChainSigner`; a vector proves Go verifies what the SDK signs.
- [x] **Task 5, apps.** Shared co-signer; Pay, Jewels; the explorer's line, in five languages.
- [x] **Task 6, local chain.** Both signatures, the rule on, refusals, self-custody exit, against a real node.
- [x] **Task 7, rollout.** Upgrade at 2,005,000 on 2026-12-22 (proposal 43); the four apps after the height; live check passed.
- [ ] **Task 8, the rule on** (needs the owner's vote): only after the points in `docs/scope/gaps.md`, "before the vote that turns the rule on".
