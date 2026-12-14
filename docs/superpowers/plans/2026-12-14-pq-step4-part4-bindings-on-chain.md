# Post-quantum step 4, part 4: active bindings on chain — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An account's active post-quantum binding (X-Wing and ML-DSA-65 keys) is written to `x/alias` by the account itself, verified by every validator, cleared only by governance, and read first by the traceability API; the apps activate by transaction.

**Architecture:** `x/alias` gains a `PQBindings` map, `MsgBindPQKeys` (signer = the binding's address; checked with the existing `pqsig.VerifyBinding`), a gov-only `MsgClearPQBinding`, queries and genesis, shipped by upgrade `pq-bindings`. The traceability API's `loadPq` asks the chain's REST first, keeps its pending claims, and retires `pq-activate`. `activateBinding` in the shared account code sends `MsgBindPQKeys` with the sponsor as fee granter.

**Tech Stack:** Cosmos SDK v0.53.6 (collections, autocli, depinject), gogoproto via buf (`go tool github.com/bufbuild/buf/cmd/buf`), `github.com/cloudflare/circl` ML-DSA-65 (already in go.mod, through `pqsig/`), TypeScript SDK (ts-proto, CosmJS `ChainSigner` in `clients/sdk/src/signing.ts`), node `--experimental-strip-types --test`.

Spec: `docs/superpowers/specs/2026-12-14-pq-step4-part4-bindings-on-chain-design.md`.

## Global Constraints

- Commit messages: plain and descriptive. NEVER add `Co-Authored-By` or any trailer. Do not push.
- Go is at `C:\Program Files\Go\bin` (`export PATH="/c/Program Files/Go/bin:$PATH"` in Git Bash). Windows app-control may block a Go test binary ("fork/exec … stratégie de contrôle"): that is policy, not a failing test; retry once, then report it.
- There is no `make` on this machine. Run the Makefile recipes' commands directly from Git Bash (they are listed in each task).
- `docs/reference` is generated (`go tool …buf build` + `go run ./tools/docgen`), never hand-edited; improve proto comments to improve it.
- Files with CRLF line endings (check with `file` or Python) are edited byte-wise; never `sed -i` them (it strips CRs).
- Proto field names must not collide with the SDK's transaction flags (`fees`, `from`, `gas`, `note`, `node`, `chain_id`, `yes`, `sign_mode`, `fee_granter`, `fee_payer`…): autocli redefines the flag and the binary panics at start.
- Exact values: upgrade name `pq-bindings`; message type URLs `/blockchain.alias.v1.MsgBindPQKeys` and `/blockchain.alias.v1.MsgClearPQBinding`; gas constant `PQBindGas = 400000`; events `pq_binding_bound` {address, digest} and `pq_binding_cleared` {address, digest, reason}; clear reason at most 512 bytes; REST `/yamale/blockchain/alias/v1/pq_binding/{address}` and `/yamale/blockchain/alias/v1/pq_bindings`; API cache 5 minutes for chain answers, NotFound not cached; `ownerList = 5`; retired route answers 410 with "activation is now the transaction MsgBindPQKeys"; conflict messages "this address already has post-quantum keys bound; only governance can clear them" (chain) and "this address's post-quantum keys are bound on chain" (API 409).
- The binding bytes are `pqsig.Binding` (`pqsig/pqsig.go`): address, 33-byte secp256k1 key, 1,216-byte X-Wing key, 1,952-byte ML-DSA-65 key, 64-byte secp256k1 signature, 3,309-byte ML-DSA-65 signature; message `pqsig.Binding.Message()`, digest `pqsig.Binding.Digest()`. Never re-implement either.
- Tests assert real behaviour (use `testutil/integration` fixtures for keeper tests where the module already does).

## File Structure

- `proto/blockchain/alias/v1/pq_binding.proto` (new): `PQBinding`.
- `proto/blockchain/alias/v1/tx.proto`, `query.proto`, `genesis.proto`: messages, queries, genesis field.
- `x/alias/types/*.pb.go`, `*.pb.gw.go` (generated), `x/alias/types/pq_binding.go` (new: conversion to `pqsig.Binding`, ValidateBasic-style checks), `codec.go`, `errors.go`, `keys.go`, `genesis.go`.
- `x/alias/keeper/keeper.go` (map), `msg_server_pq_binding.go`, `query_pq_binding.go`, `genesis.go`, tests beside them.
- `x/alias/module/autocli.go`.
- `app/upgrades.go`, `app/upgrades_test.go`.
- `docs/reference/**` (generated).
- `clients/sdk/src/generated/**` (generated), `clients/sdk/src/pqbinding.ts` (+ chain helpers), registry wiring.
- `tools/traceabilityapi/pqbinding.go`, `sponsor.go`, `main.go`, tests; `deploy/yamale-us/traceability/pq-binding-clear`.
- `clients/shared/account/pqclient.ts`, `pqstate.ts`, tests; the three apps' contexts.

---

### Task 1: protos and generated code

**Files:** `proto/blockchain/alias/v1/pq_binding.proto` (create), `tx.proto`, `query.proto`, `genesis.proto` (modify); generated `x/alias/types/*.pb.go`, `query.pb.gw.go`; generated `clients/sdk/src/generated/blockchain/alias/v1/*`.

**Interfaces — produces:** Go types `types.PQBinding{Address string; Secp256k1PublicKey, XwingPublicKey, Mldsa65PublicKey, Secp256k1Signature, Mldsa65Signature []byte; BoundHeight int64}`, `types.MsgBindPQKeys{Signer string; Secp256k1PublicKey, XwingPublicKey, Mldsa65PublicKey, Secp256k1Signature, Mldsa65Signature []byte}`, `types.MsgClearPQBinding{Authority, Address, Reason string}`, query `PQBinding(QueryPQBindingRequest{Address}) → {Binding}` and `PQBindings(pagination) → {Bindings, Pagination}`, `GenesisState.PqBindings []PQBinding`. TS equivalents under `clients/sdk/src/generated/blockchain/alias/v1/`.

- [ ] Step 1: Write `pq_binding.proto` following `viewing_key.proto`'s style (package, go_package, gogoproto options, `cosmos.AddressString` scalar on address). Comment every field with its exact size and meaning — these comments become `docs/reference`.
- [ ] Step 2: In `tx.proto` add `rpc BindPQKeys` and `rpc ClearPQBinding` with `cosmos.msg.v1.signer` = `signer` / `authority`, amino names following the file's existing pattern, and response messages (`MsgBindPQKeysResponse{bool already_bound}`, empty clear response). Comment the rules from the spec (first write wins, same keys succeed, gov-only clear).
- [ ] Step 3: In `query.proto` add the two queries with the REST paths in Global Constraints; in `genesis.proto` add `repeated PQBinding pq_bindings` with the next free field number and `(gogoproto.nullable) = false` like its siblings.
- [ ] Step 4: Generate Go (Makefile `proto-gen`): `rm -rf yamale && go tool github.com/bufbuild/buf/cmd/buf generate --template proto/buf.gen.gogo.yaml && cp -r yamale/blockchain/x/. x/ && rm -rf yamale`. Lint: `go tool github.com/bufbuild/buf/cmd/buf lint`.
- [ ] Step 5: Generate TS (Makefile `proto-ts`, all three buf runs in order, then the `sed` fix-up) exactly as in the Makefile; check `git status` shows only alias-related generated changes plus nothing unexpected (if other generated files change, stop and report — it means the tree had drifted).
- [ ] Step 6: `go build ./...` passes (keeper code that does not yet implement the new RPCs may need stub methods returning `status.Error(codes.Unimplemented, …)`; add them in `x/alias/keeper/msg_server_pq_binding.go` / `query_pq_binding.go` so the build is green — Task 2 replaces them).
- [ ] Step 7: Commit: "alias: protos for post-quantum bindings on chain (MsgBindPQKeys, MsgClearPQBinding, queries, genesis), generated Go and TypeScript".

### Task 2: the keeper — state, messages, queries, genesis, autocli

**Files:** `x/alias/keeper/keeper.go`, `msg_server_pq_binding.go`, `query_pq_binding.go`, `genesis.go`, `x/alias/types/pq_binding.go`, `keys.go`, `errors.go`, `codec.go`, `genesis.go`, `x/alias/module/autocli.go`, tests (`x/alias/keeper/pq_binding_test.go`, `x/alias/types/genesis_test.go`).

**Interfaces — consumes:** Task 1 types; `pqsig.Binding`, `pqsig.VerifyBinding`, `pqsig.Binding.Digest`. **Produces:** `Keeper.PQBindings collections.Map[string, types.PQBinding]`; `types.PQBindGas uint64 = 400000`; `(m MsgBindPQKeys) Binding() pqsig.Binding`; `(b PQBinding) Binding() pqsig.Binding`; errors `ErrPQBindingExists`, `ErrPQBindingNotFound`, `ErrPQBindingInvalid` (next free codes in errors.go).

- [ ] Step 1: Write failing keeper tests (use `pqsig/pqsigtest`: `Keys(seed)`, `SignBinding(cosmos *secp256k1.PrivKey, seed)`):
  - bind stores the binding with `BoundHeight` = block height and emits `pq_binding_bound` {address, digest};
  - the same keys again succeed with `already_bound = true` and change nothing (BoundHeight unchanged);
  - other keys for the same address → `ErrPQBindingExists` with the exact message;
  - signer ≠ binding address, a bad ML-DSA signature, a bad secp256k1 signature, wrong sizes → `ErrPQBindingInvalid`;
  - gas: the context's gas meter shows at least `PQBindGas` consumed by the handler;
  - clear by the gov authority removes it and emits `pq_binding_cleared`; clear by anyone else → the module's existing unauthorized error; clear of a missing binding → `ErrPQBindingNotFound`; reason over 512 bytes refused;
  - queries: found, NotFound (gRPC `codes.NotFound`), paginated list.
- [ ] Step 2: Implement. Keys prefix: next free prefix in `types/keys.go`. In `MsgBindPQKeys` handler: `ctx.GasMeter().ConsumeGas(types.PQBindGas, "ml-dsa-65 binding verification")` BEFORE verifying; then `pqsig.VerifyBinding(msg.Binding(), msg.Signer)`; compare with any stored binding by `Digest()`.
- [ ] Step 3: Genesis: export/import the map; `GenesisState.Validate` runs `pqsig.VerifyBinding(b.Binding(), b.Address)` on each entry and refuses duplicate addresses. Test: a valid round trip; a tampered entry and a duplicate fail validation. Derived state: none — a module with no bindings exports an empty list, not null mismatches (see the repo's "derived state must match genesis byte-for-byte" rule: write nothing when there is nothing).
- [ ] Step 4: Register the new messages in `codec.go` (interfaces + amino like siblings). autocli: `BindPQKeys` is not sensible from the CLI positionally (6 KB of bytes) — expose it with `Skip: true` if the file's pattern supports that, otherwise leave it to the default flags; `ClearPQBinding` gov-only (follow how `UpdateParams` is handled); queries `pq-binding [address]` and `pq-bindings`.
- [ ] Step 5: `go test ./x/alias/...` and `go vet ./x/alias/...` pass. Then build the binary and run `blockchaind version` and `blockchaind tx alias --help` and `blockchaind q alias --help` to prove autocli does not panic (`go build -o /tmp/... ./cmd/blockchaind` into the scratch dir, not the repo).
- [ ] Step 6: Commit: "alias: post-quantum bindings on chain — MsgBindPQKeys (the account binds once, the same keys again succeed, others refused), MsgClearPQBinding (governance), queries, genesis".

### Task 3: upgrade `pq-bindings`, simulation, reference docs

**Files:** `app/upgrades.go`, `app/upgrades_test.go`, simulation files if `x/alias` has simulation messages registered (check `x/alias/module` / app sim wiring), `docs/reference/**` (generated).

- [ ] Step 1: Failing test in `app/upgrades_test.go` following the `hybrid-viewing-keys` test: the upgrade is registered under `pq-bindings`, has no store upgrades, and its handler runs on a state with zero bindings and with one valid binding (seeded through the keeper) and logs/returns without error.
- [ ] Step 2: Add the entry after `hybrid-viewing-keys` in the same list, with a comment in the file's voice: what it adds, that the prefix lives in the existing store (no store upgrade), shipped alone by the owner's decision of 2026-12-14. Handler: `RunMigrations`, walk `PQBindings` running `pqsig.VerifyBinding` on each (refuse the upgrade on a bad one), log count and the new message.
- [ ] Step 3: If the module has simulation operations, add none for the new messages unless the existing pattern requires a weight entry; the sim genesis must still validate (run the app's sim/genesis tests that exist: `go test ./app/... -run 'Genesis|Upgrade'`).
- [ ] Step 4: Regenerate docs (Makefile `docs`): `go tool github.com/bufbuild/buf/cmd/buf build --as-file-descriptor-set --exclude-imports -o .docgen-descriptor.binpb && go run ./tools/docgen --descriptor .docgen-descriptor.binpb --out docs/reference --root . && rm -f .docgen-descriptor.binpb`. Read the generated alias page: the new messages, errors and queries appear with your proto comments.
- [ ] Step 5: `go test ./app/... ./x/alias/...` pass (the app suite can be long; give it `-timeout 30m`).
- [ ] Step 6: Commit: "app: upgrade pq-bindings (x/alias post-quantum bindings, no store upgrade, checks every binding); reference docs regenerated".

### Task 4: the traceability API reads the chain first

**Files:** `tools/traceabilityapi/pqbinding.go`, `auth.go` (only if `loadPq`'s signature changes), `sponsor.go`, `main.go`, `pqbinding_test.go`, `pqauth_test.go`, `sponsor_test.go`, `deploy/yamale-us/traceability/pq-binding-clear`.

**Interfaces — consumes:** REST `GET <rest>/yamale/blockchain/alias/v1/pq_binding/{address}` → `{"binding": {address, secp256k1_public_key, xwing_public_key, mldsa65_public_key, secp256k1_signature, mldsa65_signature, bound_height}}` (base64 bytes, as gogoproto JSON emits — confirm the exact JSON field names from the generated gateway/proto), 404 or gRPC NotFound JSON when absent. **Produces:** unchanged `verify()` contract from part 3; `loadPq(address) (rec, live bool, err error)` keeps its meaning (live = chain-bound, or pending and unexpired).

- [ ] Step 1: Introduce a small `chainBindings` interface on the server (`Lookup(ctx, address) (pqsig.Binding, found bool, err error)`) with a REST implementation (5 s timeout, `--rest` base already a flag) and an in-memory 5-minute cache of found answers only. Tests use a fake.
- [ ] Step 2: Failing tests:
  - a chain binding makes `verify` accept a request signed by its ML-DSA key even when the file store has nothing;
  - chain binding present and a different pending claim in the file store → the chain's key governs (a request signed by the file's key is refused);
  - a claim (`POST /v1/pq/binding`) with keys different from the chain's → 409 "this address's post-quantum keys are bound on chain"; the chain's own keys → 200;
  - `GET /v1/pq/binding/{address}` returns the chain's binding with `status: "active"`; falls back to the pending claim; 404 otherwise;
  - `POST /v1/pq/binding/{address}/activate` → 410 with the exact message;
  - a REST failure → 500 through `serverFault` (no URL or address in the body), like part 3's storage fault;
  - the chain answer is cached (fake counts calls) and a NotFound is not;
  - the chain lookup re-verifies the binding with `pqsig.VerifyBinding` before trusting it (a fake returning a tampered binding → treated as a fault, 500).
- [ ] Step 3: Implement; keep the file store and its records (nothing deleted).
- [ ] Step 4: `sponsor.go`: append `"/blockchain.alias.v1.MsgBindPQKeys"` to `ownerMessages`, `ownerList = 5` with the history comment line "5: + binding the account's post-quantum keys on chain (2026-12-14)"; extend the existing re-grant test to list 5.
- [ ] Step 5: `pq-binding-clear` (bash, LF endings): before moving a file aside, query `blockchaind q alias pq-binding <address>` (or curl the local REST); if the chain holds it, refuse with a message naming `MsgClearPQBinding` and that it needs a governance proposal.
- [ ] Step 6: `go test ./tools/traceabilityapi/... ./pqsig/...` pass; `go vet`. Commit: "traceabilityapi: post-quantum bindings are read from the chain first (cached five minutes), pending claims stay in the file store, claims that differ from the chain answer 409, pq-activate answers 410, MsgBindPQKeys joins the sponsored messages (list 5); pq-binding-clear refuses an on-chain binding".

### Task 5: the SDK binds on chain

**Files:** `clients/sdk/src/pqbinding.ts` (or a new `pqchain.ts` if pqbinding.ts is already long), the SDK's message registry (find where `MsgRegisterAlias` is registered for `ChainSigner` — `clients/sdk/src/signing.ts` / `alias.ts`), tests, `testdata/vectors/pq-account.json` consumers, `pqsig/vectors_test.go` (or a new Go test).

**Interfaces — produces:** `bindMessage(b: Binding, signer: string): EncodeObject` (typeUrl `/blockchain.alias.v1.MsgBindPQKeys`), `readChainBinding(rest: string, address: string, fetchImpl?): Promise<Binding | null>`, `BIND_PQ_GAS` (a gas limit for the transaction: measure from the keeper test's gas used plus margin; document how it was chosen).

- [ ] Step 1: Failing tests: `bindMessage` of the vector binding encodes (via the registry) to bytes that, decoded in Go (`types.MsgBindPQKeys.Unmarshal`) and converted with `.Binding()`, pass `pqsig.VerifyBinding` — prove it with a vector: the TS test writes the encoded `value` bytes (hex) into a vectors file under `testdata/vectors/` when `YAMALE_WRITE_VECTORS=1`, and a Go test reads them back and verifies. `readChainBinding` parses the REST JSON shape from Task 4 (fake fetch), returns null on 404.
- [ ] Step 2: Implement; register the type so `ChainSigner` can sign it.
- [ ] Step 3: `node --experimental-strip-types --test src/*.test.ts` in `clients/sdk` and `tsc` (`node ../node_modules/typescript/bin/tsc --noEmit -p .`) pass; the Go vector test passes. Commit.

### Task 6: the apps activate by transaction

**Files:** `clients/shared/account/pqclient.ts` (`activateBinding`), `pqstate.ts`, their tests; the context each app passes to `startFirstOpen`/`pqstate` (accounts page, Pay `clients/app`, Jewels `clients/traceability`): it must now provide what a chain transaction needs (RPC endpoint, chain id, the sponsor address as fee granter, and a way to ensure sponsorship).

**Interfaces — consumes:** Task 5 `bindMessage`, `BIND_PQ_GAS`; the API's `/v1/sponsor` (Jewels `ensureSponsored` shows the call). **Keeps:** `ActivateResult` = `'ok' | 'gone' | 'conflict' | 'unreachable'` and every caller's handling of it.

- [ ] Step 1: Read how each app already signs sponsored chain messages (Jewels: `clients/traceability/src/session.tsx` and its jewel transactions; Pay: `clients/app/src/account.ts`; the accounts page may have none — if it has no chain context, give `PqContext` an optional `chain` field and have the accounts page leave activation to the next open in Pay or Jewels, recording that as a deliberate choice in the report).
- [ ] Step 2: Failing tests for `activateBinding`: ensures sponsorship first; broadcasts one `MsgBindPQKeys` with the fee granter set; a committed tx → `'ok'`; a chain refusal carrying "already has post-quantum keys bound" → `'conflict'`; a network failure or any other refusal → `'unreachable'`; it never calls the retired `/activate` route.
- [ ] Step 2b: Migration (spec, "Migration"): at every open, when the read route reports the account's binding `state: "active"` with `on_chain: false` (activated at the API before the upgrade), send `MsgBindPQKeys` for it with the same keys (the binding JSON the route returns plus the account's own signatures are the binding; rebuild it from the seed with `signBinding` if that is how pqstate already holds it). Failure leaves it for the next open; never block the app on it. Test: an active, off-chain binding triggers one bind; an on-chain one triggers none.
- [ ] Step 3: Implement; wire each app's context. Keep the secret handling rules of part 3 (sign through `withSecret`, zero copies).
- [ ] Step 4: All client suites pass: shared account, sdk, app, traceability, accounts (their test scripts); `tsc` in each app, one at a time. Do not run vite builds (the controller does). Commit.

### Task 7: rollout (controller, not a subagent)

**Gate:** Tasks 1–6 complete and reviewed; final review clean.

- [ ] Step 1: Build the Linux `blockchaind` from the branch; follow the devnet-2 coordinated-upgrade recipe in memory (`devnet2-upgrade-run-recipe.md`, `chain-on-yamale-us.md`): propose `pq-bindings` at a height ~30 min of voting ahead, hand the owner the vote command (never cast it), stage the binary on both validators for the upgrade height.
- [ ] Step 2: After the height: both validators past it; `blockchaind q alias pq-bindings` answers an empty list.
- [ ] Step 3: Order is load-bearing (final review, 2026-12-14):
  - **The API only after the upgrade height.** Before it, the node's gateway answers 501 for the unknown route, which the API turns into 500 on every signed request (and the custodian's check fails with it).
  - **The API before the apps**, so the sponsor answers list 5 and re-grants.
  - **The gate (`deploy-gate.sh`) before Pay**, for `/api/accounts/v1/sponsor`.
  - Then the accounts page, Pay and Jewels (as in part 3), backups `.prev-<stamp>` throughout.
- [ ] Step 3b: Measure `BIND_PQ_GAS`: simulate a `MsgBindPQKeys` against the upgraded chain and confirm 1,500,000 covers it with margin.
- [ ] Step 4: Live check with a throwaway key and seed: claim; get sponsored; send `MsgBindPQKeys`; read it from the chain and from the API (status active); a request signed with the bound key passes; a claim with other keys → 409; a second bind with other keys refused by the chain. Migration: a binding the API activated before the upgrade (state active, on_chain false) is sent as `MsgBindPQKeys` at its next open in Pay or Jewels, and the read route then reports `on_chain: true`. Run the Jewels smoke script once.
- [ ] Step 5: Record: `docs/scope/gaps.md` row next to the part 3 row; memory `pq-step4-deployed.md`; commit locally.
