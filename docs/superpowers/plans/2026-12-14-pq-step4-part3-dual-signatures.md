# Post-quantum step 4 part 3: dual signatures, implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** every signed request to the traceability API and the custodian carries an ML-DSA-65 signature by the key in the address's live binding, besides its secp256k1 signature; the servers refuse a request without one (`--pq-signatures=required`), except `pq-claim` and custodian registration.

**Architecture:** a shared Go package `pqsig/` holds the binding format and the ML-DSA-65 verifier (circl). The API checks the second signature in `verify()` (auth.go), the one function every signed request ends in. The custodian asks the API for the binding and checks the signature in `verifyKeySigned` and `handlePassword`. In the apps, every signing helper takes the account secret (version 2 carries the seed) instead of the bare key, and adds the ML-DSA signature.

**Tech Stack:** Go 1.26 (`C:\Program Files\Go\bin`), `github.com/cloudflare/circl` v1.6.5 (`sign/mldsa/mldsa65`), cosmos-sdk secp256k1; TypeScript with `@noble/post-quantum` (`ml_dsa65`), Node's test runner (`node --experimental-strip-types --test`), Vite builds.

Spec: `docs/superpowers/specs/2026-12-14-pq-step4-part3-dual-signatures-design.md`.

## Global Constraints

- API header: `X-Yamale-PQ-Signature`, standard base64 of a 3,309-byte ML-DSA-65 signature over exactly `yamale-traceability/v1:<purpose>:<chain id>:<subject>:<issued>` (the bytes `signBytes` returns), ML-DSA context string `yamale-traceability/v1`.
- Custodian JSON field: `mldsa65_signature` (base64), in `keySigned` over the 32-byte `keySignedDigest`, and in `Deposit` over the 32-byte `recovery.DepositDigest`; context string `yamale/custodian/v1`.
- The binding's context string stays `yamale/pq-binding/v1`.
- Live binding = an active binding, or a pending claim whose `expires_at` is still in the future (`pqRecord.live`).
- Exempt from the ML-DSA signature: purpose `pq-claim` at the API; registration (`Enrol`) at the custodian. Everything else requires it.
- 401 messages, verbatim:
  - no binding: `this account has no post-quantum key yet: open it once in any Yamale app`
  - lapsed claim: `this account's post-quantum claim has lapsed: open it once in any Yamale app to claim again`
  - missing or wrong signature: `this request is not signed with the account's post-quantum key`
- Custodian when the API does not answer: 503, `the post-quantum key registry did not answer; try again`.
- Flag on both servers: `--pq-signatures=optional|required`, default `required`. `optional`: verify when present, refuse a wrong one, tolerate a missing one, and tolerate any request from an address without a live binding.
- Custodian flag: `--pq-binding-url` (the API's base URL, e.g. `http://127.0.0.1:8095`). Timeout five seconds.
- Test servers built by the existing helpers (`testServer` in the API, `newService` in the custodian) run in `optional` mode, so the existing suites keep passing unchanged; the new tests set `required`.
- Never add `Co-Authored-By` or any other trailer to a commit message. Commit messages say what changed and why, in the repository's style (lower-case area prefix, e.g. `traceabilityapi: …`).
- Many repository files have CRLF line endings. Keep each file's existing endings; check with `file <path>` before editing and after.
- Windows application control sometimes refuses to run a test binary: `fork/exec …: Une stratégie de contrôle d'application a bloqué ce fichier` (or `Permission denied` on an `.exe` under a go-build directory). That is not a test failure: rerun the same command. A real failure names a test.
- Put Go on the path first: `export PATH="/c/Program Files/Go/bin:$PATH"`.
- No deployment, no ssh to any host, no push. Task 8 (deployment) is the controller's.

## File Structure

- Create `pqsig/pqsig.go`: constants, `VerifyMLDSA65`, `Binding` and its `Message`/`Digest`/`Check`, `VerifyBinding`.
- Create `pqsig/pqsig_test.go`: the part-one vector verified in Go, tampering, sizes.
- Create `pqsig/pqsigtest/pqsigtest.go`: deterministic test keys and signing (imported only by tests).
- Modify `tools/traceabilityapi/pqbinding.go`: `pqBinding` becomes an alias of `pqsig.Binding`; the claim verifies the ML-DSA self-signature.
- Modify `tools/traceabilityapi/auth.go`: the header, the rule in `verify()`.
- Modify `tools/traceabilityapi/main.go`: `pqOptional` field, `--pq-signatures` flag.
- Modify `tools/traceabilityapi/pqbinding_test.go`, `helpers_test.go`, `cardvault_test.go` (only where they build bindings): real signed bindings.
- Create `tools/traceabilityapi/pqauth_test.go`.
- Create `tools/custodian/pqbinding.go`: the binding source and the check.
- Modify `tools/custodian/reset.go`, `enrol.go`, `main.go`.
- Create `tools/custodian/pqbinding_test.go`.
- Create `clients/sdk/src/pqsign.ts`, `clients/sdk/src/pqsign.test.ts`; modify `clients/sdk/src/traceabilityauth.ts`, `traceabilityauth.test.ts`, `index.ts`.
- Create `testdata/vectors/pq-requests.json` (written by `pqsign.test.ts`), read by `pqsig/vectors_test.go`.
- Modify `clients/shared/account/reset.ts`, `pqclient.ts`, `people.ts` and their callers.
- Modify `clients/traceability/src/api.ts`, `src/card/vaultSync.ts` and callers, `scripts/smoke.ts`.
- Modify `clients/app/src/account.ts` (Pay).

---

### Task 1: `pqsig`, the shared binding format and ML-DSA-65 verifier

**Files:**
- Create: `pqsig/pqsig.go`, `pqsig/pqsig_test.go`, `pqsig/pqsigtest/pqsigtest.go`
- Modify: `go.mod`, `go.sum`

**Interfaces:**
- Produces (used by Tasks 2, 3, 4):
  - `pqsig.VerifyMLDSA65(pub, msg []byte, context string, sig []byte) error` → `nil` or `pqsig.ErrBadSignature`
  - constants `pqsig.XWingPublicKeySize` (1216), `MLDSA65PublicKeySize` (1952), `MLDSA65SignatureSize` (3309), `BindingContext` (`yamale/pq-binding/v1`), `RequestContext` (`yamale-traceability/v1`), `CustodianContext` (`yamale/custodian/v1`)
  - `type pqsig.Binding struct { Address string; Secp256k1Key, XWingKey, MLDSA65Key, Secp256k1Sig, MLDSA65Sig []byte }` with the JSON tags `address`, `secp256k1_public_key`, `xwing_public_key`, `mldsa65_public_key`, `secp256k1_signature`, `mldsa65_signature`
  - `(Binding) Message() []byte`, `(Binding) Digest() string`, `(Binding) Check() error` (shape → `ErrMalformed`; wrong address or secp256k1 signature → `ErrUnsigned`; does not check ML-DSA)
  - `pqsig.VerifyBinding(b Binding, address string) error`: `b.Address == address`, `Check`, and the ML-DSA self-signature (→ `ErrUnsigned` on any signature failure, `ErrMalformed` on shape)
  - `pqsigtest.Keys(seed []byte) (xwingPub []byte, pub *mldsa65.PublicKey, priv *mldsa65.PrivateKey)` derived exactly as `clients/sdk/src/pqbinding.ts` `pqKeys`
  - `pqsigtest.Sign(priv *mldsa65.PrivateKey, msg []byte, context string) []byte` (deterministic)
  - `pqsigtest.SignBinding(k *secp256k1.PrivKey, seed []byte) pqsig.Binding` (cosmos `crypto/keys/secp256k1` PrivKey)

- [ ] **Step 1: Add the dependency**

```bash
cd /d/Sermium/Yamale/Blockchain && export PATH="/c/Program Files/Go/bin:$PATH"
go get github.com/cloudflare/circl@v1.6.5
```

- [ ] **Step 2: Write the failing tests** in `pqsig/pqsig_test.go`

```go
package pqsig_test

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
)

// The part-one vectors were written by the apps' library (@noble/post-quantum).
// Verifying them here is what proves circl and noble agree.
type accountVectors struct {
	Keys []struct {
		SeedHex             string `json:"seed_hex"`
		XWingPublicKeyHex   string `json:"xwing_public_key_hex"`
		MLDSA65PublicKeyHex string `json:"mldsa65_public_key_hex"`
	} `json:"keys"`
	Binding []struct {
		Address   string        `json:"address"`
		DigestHex string        `json:"digest_hex"`
		Binding   pqsig.Binding `json:"binding"`
	} `json:"binding"`
}

func loadAccountVectors(t *testing.T) accountVectors {
	t.Helper()
	raw, err := os.ReadFile("../testdata/vectors/pq-account.json")
	require.NoError(t, err)
	var v accountVectors
	require.NoError(t, json.Unmarshal(raw, &v))
	require.NotEmpty(t, v.Keys)
	require.NotEmpty(t, v.Binding)
	return v
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	require.NoError(t, err)
	return b
}

func TestTheSeedGivesTheSDKsKeys(t *testing.T) {
	for _, k := range loadAccountVectors(t).Keys {
		xw, pub, _ := pqsigtest.Keys(unhex(t, k.SeedHex))
		require.Equal(t, k.XWingPublicKeyHex, hex.EncodeToString(xw))
		require.Equal(t, k.MLDSA65PublicKeyHex, hex.EncodeToString(pub.Bytes()))
	}
}

func TestTheSDKsBindingVerifiesBothWays(t *testing.T) {
	for _, v := range loadAccountVectors(t).Binding {
		require.Equal(t, v.DigestHex, v.Binding.Digest())
		require.NoError(t, pqsig.VerifyBinding(v.Binding, v.Address))

		other := v.Binding
		other.MLDSA65Sig = append([]byte(nil), v.Binding.MLDSA65Sig...)
		other.MLDSA65Sig[100] ^= 1
		require.ErrorIs(t, pqsig.VerifyBinding(other, v.Address), pqsig.ErrUnsigned)

		require.ErrorIs(t, pqsig.VerifyBinding(v.Binding, "yml1l3e9pgs3mmwuwrh95fecme0s0qtn28803u30cx"), pqsig.ErrUnsigned)
	}
}

func TestABindingSignedHereVerifies(t *testing.T) {
	k := secp256k1.GenPrivKeyFromSecret([]byte("pqsig-test"))
	b := pqsigtest.SignBinding(k, make([]byte, 32))
	require.NoError(t, pqsig.VerifyBinding(b, b.Address))

	short := b
	short.MLDSA65Sig = b.MLDSA65Sig[:3308]
	require.ErrorIs(t, pqsig.VerifyBinding(short, b.Address), pqsig.ErrMalformed)

	swapped := b
	swapped.XWingKey = append([]byte(nil), b.XWingKey...)
	swapped.XWingKey[0] ^= 1
	require.ErrorIs(t, pqsig.VerifyBinding(swapped, b.Address), pqsig.ErrUnsigned)
}

func TestTheContextStringIsPartOfTheSignature(t *testing.T) {
	_, pub, priv := pqsigtest.Keys(make([]byte, 32))
	msg := []byte("yamale-traceability/v1:file:yamale-test-1:abc:1790000000")
	sig := pqsigtest.Sign(priv, msg, pqsig.RequestContext)
	require.NoError(t, pqsig.VerifyMLDSA65(pub.Bytes(), msg, pqsig.RequestContext, sig))
	require.ErrorIs(t, pqsig.VerifyMLDSA65(pub.Bytes(), msg, pqsig.CustodianContext, sig), pqsig.ErrBadSignature)
	require.ErrorIs(t, pqsig.VerifyMLDSA65(pub.Bytes(), msg, pqsig.BindingContext, sig), pqsig.ErrBadSignature)
	require.ErrorIs(t, pqsig.VerifyMLDSA65(pub.Bytes(), append(msg, '1'), pqsig.RequestContext, sig), pqsig.ErrBadSignature)
	require.ErrorIs(t, pqsig.VerifyMLDSA65(pub.Bytes()[:100], msg, pqsig.RequestContext, sig), pqsig.ErrBadSignature)
	require.ErrorIs(t, pqsig.VerifyMLDSA65(pub.Bytes(), msg, pqsig.RequestContext, sig[:3000]), pqsig.ErrBadSignature)
}
```

- [ ] **Step 3: Run them to see them fail**

Run: `go test ./pqsig/...`
Expected: a build failure, `package yamale/blockchain/pqsig is not in std` or undefined names.

- [ ] **Step 4: Write `pqsig/pqsig.go`**

```go
// Package pqsig is the post-quantum half of the signed requests to Yamale's own
// services (docs/superpowers/specs/2026-12-14-pq-step4-part3-dual-signatures-design.md):
// the binding of an address to its X-Wing and ML-DSA-65 keys, as the apps sign
// it and the traceability API keeps it, and the ML-DSA-65 verifier both
// servers use.
//
// The binding message, shared with clients/sdk/src/pqbinding.ts and pinned by
// testdata/vectors/pq-account.json:
//
//	"yamale/pq-binding/v1" || 0x00 || address || 0x00 || X-Wing key (1216) || ML-DSA-65 key (1952)
package pqsig

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"

	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/cosmos/cosmos-sdk/types/bech32"
)

const (
	XWingPublicKeySize   = 1216
	MLDSA65PublicKeySize = mldsa65.PublicKeySize // 1952
	MLDSA65SignatureSize = mldsa65.SignatureSize // 3309

	// The ML-DSA context strings. Each is distinct, so a signature made for one
	// purpose cannot be offered as another.
	BindingContext   = "yamale/pq-binding/v1"
	RequestContext   = "yamale-traceability/v1"
	CustodianContext = "yamale/custodian/v1"
)

var (
	ErrBadSignature = errors.New("the post-quantum signature does not verify")
	ErrUnsigned     = errors.New("the binding is not signed by the key of its address")
	ErrMalformed    = errors.New("a binding is a 33-byte secp256k1 key, a 1216-byte X-Wing key, a 1952-byte ML-DSA-65 key, a 64-byte secp256k1 signature and a 3309-byte ML-DSA-65 signature")
)

// VerifyMLDSA65 checks an ML-DSA-65 signature (FIPS 204) over msg with the
// given context string.
func VerifyMLDSA65(pub, msg []byte, context string, sig []byte) error {
	if len(pub) != MLDSA65PublicKeySize || len(sig) != MLDSA65SignatureSize {
		return ErrBadSignature
	}
	var pk mldsa65.PublicKey
	if err := pk.UnmarshalBinary(pub); err != nil {
		return ErrBadSignature
	}
	if !mldsa65.Verify(&pk, msg, []byte(context), sig) {
		return ErrBadSignature
	}
	return nil
}

// Binding is the binding as the apps send it: every key and signature in
// standard base64, which is how encoding/json reads and writes []byte.
type Binding struct {
	Address      string `json:"address"`
	Secp256k1Key []byte `json:"secp256k1_public_key"`
	XWingKey     []byte `json:"xwing_public_key"`
	MLDSA65Key   []byte `json:"mldsa65_public_key"`
	Secp256k1Sig []byte `json:"secp256k1_signature"`
	MLDSA65Sig   []byte `json:"mldsa65_signature"`
}

// Message is what both of the binding's signatures sign.
func (b Binding) Message() []byte {
	m := make([]byte, 0, len(BindingContext)+2+len(b.Address)+len(b.XWingKey)+len(b.MLDSA65Key))
	m = append(m, BindingContext...)
	m = append(m, 0)
	m = append(m, b.Address...)
	m = append(m, 0)
	m = append(m, b.XWingKey...)
	return append(m, b.MLDSA65Key...)
}

// Digest names the binding: SHA-256 of its message, in hex. Two claims with the
// same digest bind the same keys, whatever their signatures' randomness.
func (b Binding) Digest() string {
	sum := sha256.Sum256(b.Message())
	return hex.EncodeToString(sum[:])
}

// Check returns ErrMalformed for a binding of the wrong shape, and ErrUnsigned
// for one whose secp256k1 key is not its address's or whose secp256k1
// signature (as Cosmos signs: SHA-256, low-S, r‖s) does not verify. It does
// not check the ML-DSA-65 signature; VerifyBinding does.
func (b Binding) Check() error {
	if len(b.Secp256k1Key) != secp256k1.PubKeySize || len(b.XWingKey) != XWingPublicKeySize ||
		len(b.MLDSA65Key) != MLDSA65PublicKeySize || len(b.Secp256k1Sig) != 64 || len(b.MLDSA65Sig) != MLDSA65SignatureSize {
		return ErrMalformed
	}
	pk := &secp256k1.PubKey{Key: b.Secp256k1Key}
	address, err := bech32.ConvertAndEncode("yml", pk.Address())
	if err != nil || address != b.Address {
		return ErrUnsigned
	}
	if !pk.VerifySignature(b.Message(), b.Secp256k1Sig) {
		return ErrUnsigned
	}
	return nil
}

// VerifyBinding is everything a server checks before it trusts a binding's
// ML-DSA key for address: the shape, the address, and both signatures.
func VerifyBinding(b Binding, address string) error {
	if b.Address != address {
		return ErrUnsigned
	}
	if err := b.Check(); err != nil {
		return err
	}
	if VerifyMLDSA65(b.MLDSA65Key, b.Message(), BindingContext, b.MLDSA65Sig) != nil {
		return ErrUnsigned
	}
	return nil
}
```

- [ ] **Step 5: Write `pqsig/pqsigtest/pqsigtest.go`**

```go
// Package pqsigtest makes post-quantum keys, signatures and bindings for tests,
// exactly as the apps make them (clients/sdk/src/pqbinding.ts). Tests only.
package pqsigtest

import (
	"crypto/hkdf"
	"crypto/sha256"

	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/cosmos/cosmos-sdk/types/bech32"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/xwing"
)

func derive(seed []byte, info string) []byte {
	out, err := hkdf.Key(sha256.New, seed, nil, info, 32)
	if err != nil {
		panic(err)
	}
	return out
}

// Keys gives the X-Wing public key and the ML-DSA-65 key pair of a 32-byte
// post-quantum seed, as pqKeys in the SDK does.
func Keys(seed []byte) ([]byte, *mldsa65.PublicKey, *mldsa65.PrivateKey) {
	xk, err := xwing.NewPrivateKey(derive(seed, "yamale/pq/xwing/v1"))
	if err != nil {
		panic(err)
	}
	var ms [mldsa65.SeedSize]byte
	copy(ms[:], derive(seed, "yamale/pq/mldsa65/v1"))
	pub, priv := mldsa65.NewKeyFromSeed(&ms)
	return xk.PublicKey(), pub, priv
}

// Sign makes a deterministic ML-DSA-65 signature.
func Sign(priv *mldsa65.PrivateKey, msg []byte, context string) []byte {
	sig := make([]byte, mldsa65.SignatureSize)
	if err := mldsa65.SignTo(priv, msg, []byte(context), false, sig); err != nil {
		panic(err)
	}
	return sig
}

// SignBinding binds the keys of seed to k's address, signed with both keys.
func SignBinding(k *secp256k1.PrivKey, seed []byte) pqsig.Binding {
	address, err := bech32.ConvertAndEncode("yml", k.PubKey().Address())
	if err != nil {
		panic(err)
	}
	xw, pub, priv := Keys(seed)
	b := pqsig.Binding{Address: address, Secp256k1Key: k.PubKey().Bytes(), XWingKey: xw, MLDSA65Key: pub.Bytes()}
	sig, err := k.Sign(b.Message())
	if err != nil {
		panic(err)
	}
	b.Secp256k1Sig = sig
	b.MLDSA65Sig = Sign(priv, b.Message(), pqsig.BindingContext)
	return b
}
```

- [ ] **Step 6: Run the tests**

Run: `go test ./pqsig/...` (retry past an application-control block)
Expected: `ok  yamale/blockchain/pqsig`. If `TestTheSeedGivesTheSDKsKeys` fails on the X-Wing key only, compare with how `clients/sdk/src/xwing.ts` `xwingPublicKey(seed)` expands its seed and match it; do not change the vector.

- [ ] **Step 7: Vet and commit**

```bash
go vet ./pqsig/...
git add go.mod go.sum pqsig/
git commit -m "pqsig: the binding format and an ML-DSA-65 verifier (circl) shared by the traceability API and the custodian; the part-one binding vector, signed by the apps' library, verifies here in full"
```

---

### Task 2: the API requires the second signature

**Files:**
- Modify: `tools/traceabilityapi/pqbinding.go`, `auth.go`, `main.go`
- Modify: `tools/traceabilityapi/pqbinding_test.go`, `helpers_test.go`, and any other test that builds a binding with filler ML-DSA bytes (`grep -n "testBinding\|bytesOf(pqMLDSA" tools/traceabilityapi/*_test.go`)
- Create: `tools/traceabilityapi/pqauth_test.go`

**Interfaces:**
- Consumes: Task 1's `pqsig` and `pqsigtest`.
- Produces: `server.pqOptional bool`; flag `--pq-signatures` (`required` default, `optional`); header constant `headerPQSignature = "X-Yamale-PQ-Signature"`.

- [ ] **Step 1: Make `pqBinding` the shared type.** In `pqbinding.go`:
  - replace the `pqBinding` struct, `message()`, `digest()`, `check()` and `errPqUnsigned` with `type pqBinding = pqsig.Binding` and use `b.Message()`, `b.Digest()`;
  - delete the constants `pqXWingKeyBytes`, `pqMLDSAKeyBytes`, `pqMLDSASignatureBytes` and `pqBindingDomain` and use `pqsig.XWingPublicKeySize` etc. wherever they were used (tests included);
  - in `handlePqClaim`, replace the `b.check()` block with:

```go
	if !validAddress(b.Address) {
		refuse(w, http.StatusBadRequest, "a binding names a yml address")
		return
	}
	if err := pqsig.VerifyBinding(b, b.Address); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, pqsig.ErrUnsigned) {
			status = http.StatusUnauthorized
		}
		refuse(w, status, err.Error())
		return
	}
```

  - update the file's header comment: the ML-DSA-65 signature is now checked here too, with `pqsig`; delete the sentence saying this server takes no post-quantum dependency.

- [ ] **Step 2: Fix the existing tests' bindings.** In `pqbinding_test.go`, `testBinding(t, k, fill)` becomes a real signed binding, so every existing claim test keeps passing now that the claim checks ML-DSA:

```go
// testBinding binds the keys of a filler seed to k's address, signed with both
// keys exactly as the apps sign.
func testBinding(t *testing.T, k *secp256k1PrivKey, fill byte) pqBinding {
	t.Helper()
	return pqsigtest.SignBinding(k, bytesOf(32, fill))
}
```

  Cases in `TestAMalformedBindingIsRefused` that cut a field keep working (they expect 400). Do the same for any other `_test.go` that builds a binding with filler ML-DSA bytes (Task 2 Files).

- [ ] **Step 3: `helpers_test.go`.** `testServer` sets `pqOptional: true` in the struct literal (the existing suites send no ML-DSA signature). Add:

```go
// signPQ adds the ML-DSA-65 signature of seed's key to a request sign() signed.
func signPQ(t *testing.T, r *http.Request, seed []byte, purpose, subject string, issued int64) *http.Request {
	t.Helper()
	_, _, priv := pqsigtest.Keys(seed)
	sig := pqsigtest.Sign(priv, signBytes(purpose, testChain, subject, issued), pqsig.RequestContext)
	r.Header.Set(headerPQSignature, base64.StdEncoding.EncodeToString(sig))
	return r
}

// bindPq stores k's binding to seed's keys directly, in the given state.
func bindPq(t *testing.T, s *server, k *secp256k1PrivKey, seed []byte, state string, expiresAt int64) {
	t.Helper()
	rec := pqRecord{Binding: pqsigtest.SignBinding(k, seed), State: state, ClaimedAt: s.now().Unix(), ExpiresAt: expiresAt}
	if state == pqStateActive {
		rec.ActivatedAt = s.now().Unix()
	}
	require.NoError(t, s.savePq(rec))
}
```

- [ ] **Step 4: Write the failing tests** in `tools/traceabilityapi/pqauth_test.go`

```go
package main

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig/pqsigtest"
)

// Part 3: every signed request carries the account's ML-DSA-65 signature too,
// by the key in its live binding; pq-claim alone is exempt.

var seedA, seedB = bytesOf(32, 0xA1), bytesOf(32, 0xB2)

func requiredServer(t *testing.T) (*server, *secp256k1PrivKey) {
	t.Helper()
	biz, staff := testKey("pq-biz"), testKey("pq-staff")
	s := testServer(t, activeJeweler("1", biz, staff))
	s.pqOptional = false
	return s, staff
}

func upload(t *testing.T, s *server, k *secp256k1PrivKey, seed []byte) *httptest.ResponseRecorder {
	t.Helper()
	r := sign(t, request("POST", "/v1/files", pngBytes), k, "file", hashHex(pngBytes), testNow.Unix())
	if seed != nil {
		r = signPQ(t, r, seed, "file", hashHex(pngBytes), testNow.Unix())
	}
	return serve(s, r)
}

func TestARequestWithoutABindingIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	w := upload(t, s, staff, seedA)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this account has no post-quantum key yet: open it once in any Yamale app")
}

func TestARequestWhoseClaimLapsedIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStatePending, testNow.Add(-time.Second).Unix())
	w := upload(t, s, staff, seedA)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this account's post-quantum claim has lapsed")
}

func TestASingleSignedRequestIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	w := upload(t, s, staff, nil)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this request is not signed with the account's post-quantum key")
}

func TestASignatureByAnotherKeyIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	w := upload(t, s, staff, seedB)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this request is not signed with the account's post-quantum key")
}

func TestASignatureOverAnotherRequestIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	r := sign(t, request("POST", "/v1/files", pngBytes), staff, "file", hashHex(pngBytes), testNow.Unix())
	r = signPQ(t, r, seedA, "file", hashHex([]byte("another body")), testNow.Unix())
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
}

func TestAMalformedPQHeaderIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	r := sign(t, request("POST", "/v1/files", pngBytes), staff, "file", hashHex(pngBytes), testNow.Unix())
	r.Header.Set(headerPQSignature, base64.StdEncoding.EncodeToString(bytesOf(100, 1)))
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
}

func TestBothSignaturesPassWithAPendingOrAnActiveBinding(t *testing.T) {
	for _, state := range []string{pqStatePending, pqStateActive} {
		s, staff := requiredServer(t)
		var expires int64
		if state == pqStatePending {
			expires = testNow.Add(time.Hour).Unix()
		}
		bindPq(t, s, staff, seedA, state, expires)
		w := upload(t, s, staff, seedA)
		require.Equal(t, http.StatusCreated, w.Code, state+": "+w.Body.String())
	}
}

func TestTheRuleCoversRequestsCheckedBySigner(t *testing.T) {
	// person-read goes through signer(), not straight to verify().
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	r := sign(t, request("GET", "/v1/people/me", nil), staff, "person-read", addrOf(staff), testNow.Unix())
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
	r = sign(t, request("GET", "/v1/people/me", nil), staff, "person-read", addrOf(staff), testNow.Unix())
	r = signPQ(t, r, seedA, "person-read", addrOf(staff), testNow.Unix())
	require.NotEqual(t, http.StatusUnauthorized, serve(s, r).Code)
}

func TestAClaimNeedsNoPQHeaderButItsBindingMustVerify(t *testing.T) {
	s, staff := requiredServer(t)
	b := pqsigtest.SignBinding(staff, seedA)
	require.Equal(t, http.StatusOK, claimPq(t, s, staff, b))

	s2, staff2 := requiredServer(t)
	bad := pqsigtest.SignBinding(staff2, seedB)
	bad.MLDSA65Sig[0] ^= 1
	require.Equal(t, http.StatusUnauthorized, claimPq(t, s2, staff2, bad))
}

func TestActivationNeedsBothSignatures(t *testing.T) {
	s, staff := requiredServer(t)
	b := pqsigtest.SignBinding(staff, seedA)
	require.Equal(t, http.StatusOK, claimPq(t, s, staff, b))
	require.Equal(t, http.StatusUnauthorized, activatePq(t, s, staff, b.Address, b.Digest()))

	body, _ := json.Marshal(map[string]string{"digest": b.Digest()})
	subject := b.Address + "." + b.Digest()
	r := sign(t, request(http.MethodPost, "/v1/pq/binding/"+b.Address+"/activate", body), staff, "pq-activate", subject, testNow.Unix())
	r = signPQ(t, r, seedA, "pq-activate", subject, testNow.Unix())
	require.Equal(t, http.StatusOK, serve(s, r).Code)
}

func TestOptionalToleratesAMissingSignatureButNotAWrongOne(t *testing.T) {
	s, staff := requiredServer(t)
	s.pqOptional = true
	require.Equal(t, http.StatusCreated, upload(t, s, staff, nil).Code)

	s2, staff2 := requiredServer(t)
	s2.pqOptional = true
	bindPq(t, s2, staff2, seedA, pqStateActive, 0)
	require.Equal(t, http.StatusUnauthorized, upload(t, s2, staff2, seedB).Code)
	require.Equal(t, http.StatusCreated, upload(t, s2, staff2, nil).Code)
}
```

  Each test has its own server and `t.TempDir()`, so a file stored by one test does not collide with another. A claim and an activation answer 200, as in `TestAClaimIsPendingThenActiveForGood`.

- [ ] **Step 5: Run them to see them fail**

Run: `go test ./tools/traceabilityapi/ -run 'Pq|PQ|Binding|Claim|Activation|Optional|Signer|Signature|Request'`
Expected: build errors (`pqOptional`, `headerPQSignature` undefined).

- [ ] **Step 6: Implement in `auth.go`.**
  - Add `headerPQSignature = "X-Yamale-PQ-Signature"` to the header constants.
  - Add `pqSig []byte` to `claim`. In `claimed()`, after the secp256k1 signature:

```go
	var pqSig []byte
	if h := r.Header.Get(headerPQSignature); h != "" {
		pqSig, err = base64.StdEncoding.DecodeString(h)
		if err != nil || len(pqSig) != pqsig.MLDSA65SignatureSize {
			return claim{}, errors.New("the request is not signed: " + headerPQSignature + " must be a 3309-byte ML-DSA-65 signature in base64")
		}
	}
```

    and return it in the `claim`.
  - Replace `verify()`:

```go
var (
	errPqNoKey     = errors.New("this account has no post-quantum key yet: open it once in any Yamale app")
	errPqLapsed    = errors.New("this account's post-quantum claim has lapsed: open it once in any Yamale app to claim again")
	errPqUnsignedR = errors.New("this request is not signed with the account's post-quantum key")
)

// verify checks the claimed signatures for purpose and subject: the secp256k1
// one, and the ML-DSA-65 one by the key in the address's live binding
// (pqbinding.go). pq-claim is exempt from the second: no binding can exist
// before it, and its handler checks the binding's own ML-DSA signature. With
// --pq-signatures=optional a missing second signature is tolerated, a wrong
// one is not.
func (s *server) verify(c claim, purpose, subject string) error {
	msg := signBytes(purpose, s.chainID, subject, c.issued)
	if _, ok := types.VerifySecp256k1(c.pub, msg, c.sig); !ok {
		return errors.New("the signature does not match this request")
	}
	if purpose == "pq-claim" || (c.pqSig == nil && s.pqOptional) {
		return nil
	}
	rec, live, err := s.loadPq(c.address)
	if err != nil {
		return fmt.Errorf("the post-quantum key could not be read: %w", err)
	}
	switch {
	case !live && s.pqOptional:
		return nil
	case !live && rec.State != "":
		return errPqLapsed
	case !live:
		return errPqNoKey
	case c.pqSig == nil:
		return errPqUnsignedR
	}
	if pqsig.VerifyMLDSA65(rec.Binding.MLDSA65Key, msg, pqsig.RequestContext, c.pqSig) != nil {
		return errPqUnsignedR
	}
	return nil
}
```

  - Extend the file's header comment: the request also carries `X-Yamale-PQ-Signature` (ML-DSA-65, context `yamale-traceability/v1`, over the same bytes) by the key in the address's live binding; required for every purpose but `pq-claim`.

- [ ] **Step 7: `main.go`.** Add `pqOptional bool // --pq-signatures=optional: a missing ML-DSA signature is tolerated (rollout only)` to `server`, and the flag:

```go
	pqMode := flag.String("pq-signatures", "required", "required: every signed request but pq-claim carries the account's ML-DSA-65 signature; optional: verified when present (rollout only)")
```

  After `flag.Parse()`:

```go
	if *pqMode != "required" && *pqMode != "optional" {
		log.Fatalf("--pq-signatures is required or optional, not %q", *pqMode)
	}
```

  and set `pqOptional: *pqMode == "optional"` where the `server` is built.

- [ ] **Step 8: Run the whole package**

Run: `go vet ./tools/traceabilityapi/ && go test ./tools/traceabilityapi/` (retry past application-control blocks)
Expected: `ok`. Every pre-existing test must still pass.

- [ ] **Step 9: Commit**

```bash
git add tools/traceabilityapi/
git commit -m "traceabilityapi: every signed request but pq-claim carries an ML-DSA-65 signature (X-Yamale-PQ-Signature) by the key in the address's live binding, checked in verify(); the claim checks the binding's own ML-DSA signature; --pq-signatures=optional for the rollout"
```

---

### Task 3: the custodian requires the second signature

**Files:**
- Create: `tools/custodian/pqbinding.go`, `tools/custodian/pqbinding_test.go`
- Modify: `tools/custodian/reset.go` (`keySigned`, `verifyKeySigned`, `handlePassword`), `tools/custodian/enrol.go` (`Deposit`), `tools/custodian/main.go` (`server`, flags)

**Interfaces:**
- Consumes: `pqsig.VerifyBinding`, `pqsig.VerifyMLDSA65`, `pqsig.CustodianContext`, `pqsigtest`.
- Produces: `type bindingSource interface { MLDSAKey(ctx context.Context, address string) ([]byte, error) }`, `errNoBinding`, `errRegistryDown`; `server.pqBindings bindingSource`, `server.pqRequired bool`; JSON field `mldsa65_signature` on `keySigned` and `Deposit`.

- [ ] **Step 1: Write `tools/custodian/pqbinding.go`**

```go
package main

// Post-quantum step 4 part 3: a request signed by the account key carries an
// ML-DSA-65 signature too, by the key the account bound at the traceability
// API (docs/superpowers/specs/2026-12-14-pq-step4-part3-dual-signatures-design.md).
// The custodian keeps no copy of the bindings: it asks the API, re-verifies
// what it is told, and refuses when the API does not answer.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"yamale/blockchain/pqsig"
)

var (
	errNoBinding    = errors.New("this account has no post-quantum key yet: open it once in any Yamale app")
	errRegistryDown = errors.New("the post-quantum key registry did not answer; try again")
	errPqUnsigned   = errors.New("this request is not signed with the account's post-quantum key")
)

// bindingSource gives the ML-DSA-65 key of an address's live binding,
// errNoBinding when it has none, and errRegistryDown when it cannot tell.
type bindingSource interface {
	MLDSAKey(ctx context.Context, address string) ([]byte, error)
}

// apiBindings asks the traceability API: GET <base>/v1/pq/binding/<address>.
type apiBindings struct {
	base   string
	client *http.Client
}

func newAPIBindings(base string) *apiBindings {
	return &apiBindings{base: strings.TrimRight(base, "/"), client: &http.Client{Timeout: 5 * time.Second}}
}

func (a *apiBindings) MLDSAKey(ctx context.Context, address string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.base+"/v1/pq/binding/"+address, nil)
	if err != nil {
		return nil, errRegistryDown
	}
	res, err := a.client.Do(req)
	if err != nil {
		return nil, errRegistryDown
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return nil, errNoBinding
	default:
		return nil, errRegistryDown
	}
	var view struct {
		Binding pqsig.Binding `json:"binding"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&view); err != nil {
		return nil, errRegistryDown
	}
	// Re-verified: an answer that is not the account's own signed binding
	// cannot introduce a key the account never signed.
	if err := pqsig.VerifyBinding(view.Binding, address); err != nil {
		return nil, fmt.Errorf("%w: %v", errRegistryDown, err)
	}
	return view.Binding.MLDSA65Key, nil
}

// checkPQ applies the rule to one signed request. digest is what the
// secp256k1 signature signed; sig is the request's mldsa65_signature.
func (s *server) checkPQ(ctx context.Context, address string, digest []byte, sig []byte) error {
	if len(sig) == 0 && !s.pqRequired {
		return nil
	}
	if s.pqBindings == nil {
		if s.pqRequired {
			return errRegistryDown
		}
		return nil
	}
	key, err := s.pqBindings.MLDSAKey(ctx, address)
	switch {
	case errors.Is(err, errNoBinding) && !s.pqRequired:
		return nil
	case err != nil:
		return err
	case len(sig) == 0:
		return errPqUnsigned
	}
	if pqsig.VerifyMLDSA65(key, digest, pqsig.CustodianContext, sig) != nil {
		return errPqUnsigned
	}
	return nil
}

// pqStatus is the HTTP status for an error from checkPQ.
func pqStatus(err error) int {
	if errors.Is(err, errRegistryDown) {
		return http.StatusServiceUnavailable
	}
	return http.StatusUnauthorized
}
```

  (A lapsed claim is a 404 at the API, so it arrives as `errNoBinding`; the API's own lapsed message is not available to the custodian, and that is accepted.)

- [ ] **Step 2: Wire it.**
  - `main.go`: add to `server`:

```go
	// pqBindings answers which ML-DSA-65 key an address bound (pqbinding.go);
	// nil without --pq-binding-url. pqRequired is --pq-signatures=required.
	pqBindings bindingSource
	pqRequired bool
```

    and the flags:

```go
	pqURL := flag.String("pq-binding-url", "", "the traceability API's base URL, asked for each account's post-quantum binding; required with --pq-signatures=required")
	pqMode := flag.String("pq-signatures", "required", "required: account-key-signed requests but registration carry the account's ML-DSA-65 signature; optional: verified when present (rollout only)")
```

    After parsing: refuse any mode other than `required`/`optional` with `log.Fatalf`; refuse `required` with an empty `--pq-binding-url` (`log.Fatalf("--pq-signatures=required needs --pq-binding-url")`); when the URL is set, `pqBindings: newAPIBindings(*pqURL)`; `pqRequired: *pqMode == "required"`. Skip both checks for the `--import` path if it exits before serving.
  - `enrol.go`, `Deposit`: add

```go
	// MLDSA65Signature is over the same digest, with context
	// yamale/custodian/v1, by the account's bound ML-DSA-65 key. Registration
	// does not need it (no binding can exist yet); a password change does.
	MLDSA65Signature []byte `json:"mldsa65_signature,omitempty"`
```

    `Enrol` does not read it.
  - `reset.go`, `keySigned`: add `MLDSA65Signature []byte \`json:"mldsa65_signature,omitempty"\``. Change `verifyKeySigned` to take the request context (`ctx context.Context` first parameter; callers pass `r.Context()`) and, after the address check, run:

```go
	if err := s.checkPQ(ctx, account.Address, digest[:], k.MLDSA65Signature); err != nil {
		return err
	}
```

    At its three call sites (cancel, status, deposit), use `pqStatus(err)` for the status when `err` is one of `errNoBinding`, `errRegistryDown` or `errPqUnsigned` (`errors.Is`), and keep today's status otherwise. Keep each handler's message for its existing secp256k1 failure unchanged; for a part 3 failure, send `err.Error()`.
  - `reset.go`, `handlePassword`: after the `address != account.Address` check, add:

```go
	digest := recovery.DepositDigest(email, s.role, req.PubKey, req.Holding)
	if err := s.checkPQ(r.Context(), account.Address, digest[:], req.MLDSA65Signature); err != nil {
		refuse(w, pqStatus(err), err.Error())
		return
	}
```

    Check `recovery.DepositDigest`'s first argument: `VerifyDeposit` passes `email`, so use the same value here.

- [ ] **Step 3: Write the tests** in `tools/custodian/pqbinding_test.go`. Use `newResetPair` (reset_test.go) for the accounts and its `deposit`, status and cancel helpers. A fake source:

```go
type fakeBindings struct {
	keys map[string][]byte
	down bool
}

func (f *fakeBindings) MLDSAKey(_ context.Context, address string) ([]byte, error) {
	if f.down {
		return nil, errRegistryDown
	}
	k, ok := f.keys[address]
	if !ok {
		return nil, errNoBinding
	}
	return k, nil
}
```

  The account's ML-DSA key: `_, pub, priv := pqsigtest.Keys(bytesOf32(0xC3))`; sign with `pqsigtest.Sign(priv, digest[:], pqsig.CustodianContext)`. Set on both services of the pair: `sv.server.pqRequired = true; sv.server.pqBindings = &fakeBindings{keys: map[string][]byte{p.address: pub.Bytes()}}`.

  Tests, each asserting the status and the message from Global Constraints:
  1. Reset deposit with both signatures → 200 (as `TestOnlyTheAccountKeyDepositsAResetCopy` does today).
  2. Reset deposit without `mldsa65_signature` → 401 `this request is not signed with the account's post-quantum key`.
  3. The same with an ML-DSA signature by another seed's key → 401.
  4. An account with no binding (empty fake map) → 401 `this account has no post-quantum key yet`.
  5. The fake `down` → 503 `the post-quantum key registry did not answer; try again`.
  6. Status and cancel: refused without the second signature, accepted with it.
  7. `/v1/password` signed-in change (as `TestASignedInPersonChangesTheirPassword`): refused without `mldsa65_signature` (401), accepted with one over `recovery.DepositDigest(email, role, pubkey, holding)`.
  8. Registration (`Enrol`) succeeds with `pqRequired` true and no `mldsa65_signature`.
  9. `pqRequired` false: a deposit without the field passes; one with a wrong signature for a bound account → 401.
  10. `apiBindings` against an `httptest.Server`:
      - serving a real binding (`pqsigtest.SignBinding`) in `{"binding": …, "state": "active"}` returns its key;
      - a 404 gives `errNoBinding`;
      - a 500 gives `errRegistryDown`;
      - a binding for another address gives `errRegistryDown`;
      - a server that never answers gives `errRegistryDown`. Set `client.Timeout` to 50 ms in that test.

  Change the existing helpers only by adding an optional signer, without changing what existing tests send.

- [ ] **Step 4: Run**

Run: `go vet ./tools/custodian/ && go test ./tools/custodian/` (retry past application-control blocks)
Expected: `ok`, every pre-existing test included (the default `newService` server has `pqRequired` false and no source).

- [ ] **Step 5: Commit**

```bash
git add tools/custodian/
git commit -m "custodian: the reset deposit, status and cancel and the password change carry an ML-DSA-65 signature (mldsa65_signature, context yamale/custodian/v1) by the key bound at the traceability API, which the custodian asks and re-verifies; 503 when it does not answer; registration exempt; --pq-signatures and --pq-binding-url"
```

---

### Task 4: the SDK signs twice, and the request vectors

**Files:**
- Create: `clients/sdk/src/pqsign.ts`, `clients/sdk/src/pqsign.test.ts`, `pqsig/vectors_test.go`, `testdata/vectors/pq-requests.json` (generated)
- Modify: `clients/sdk/src/traceabilityauth.ts`, `clients/sdk/src/traceabilityauth.test.ts`, `clients/sdk/src/index.ts`

**Interfaces:**
- Produces (used by Tasks 5–7):
  - `REQUEST_CONTEXT = 'yamale-traceability/v1'`, `CUSTODIAN_CONTEXT = 'yamale/custodian/v1'`
  - `class NoPqSeed extends Error` (message `this account has no post-quantum key yet: open it once in any Yamale app`)
  - `pqSign(secret: Uint8Array, msg: Uint8Array, context: string, opts?: { deterministic?: boolean }): Uint8Array`: throws `NoPqSeed` for a version 1 secret (32 bytes)
  - `signedHeaders(secret: Uint8Array, purpose, chainId, subject, issued?)`: the first argument is now the **account secret** (version 1, 32 bytes, or version 2, 65 bytes). It returns the four headers, `X-Yamale-PQ-Signature` included, and throws `NoPqSeed` for a version 1 secret.
  - `PQ_SIGNATURE_HEADER = 'X-Yamale-PQ-Signature'`

- [ ] **Step 1: Write `clients/sdk/src/pqsign.ts`**

```ts
/**
 * The post-quantum half of a signed request (post-quantum step 4 part 3,
 * docs/superpowers/specs/2026-12-14-pq-step4-part3-dual-signatures-design.md):
 * an ML-DSA-65 signature by the key the account's seed gives, over the same
 * bytes its secp256k1 signature signs. The servers check it against the key in
 * the account's binding (pqbinding.ts).
 */
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

import { secretSeed } from './accountsecret.ts';
import { pqKeys } from './pqbinding.ts';

export const REQUEST_CONTEXT = 'yamale-traceability/v1';
export const CUSTODIAN_CONTEXT = 'yamale/custodian/v1';
export const PQ_SIGNATURE_HEADER = 'X-Yamale-PQ-Signature';

export class NoPqSeed extends Error {
  constructor() {
    super('this account has no post-quantum key yet: open it once in any Yamale app');
    this.name = 'NoPqSeed';
  }
}

const utf8 = new TextEncoder();

/** Sign msg with the account's ML-DSA-65 key. `deterministic` is for test vectors only. */
export function pqSign(secret: Uint8Array, msg: Uint8Array, context: string, opts: { deterministic?: boolean } = {}): Uint8Array {
  const seed = secretSeed(secret);
  if (!seed) throw new NoPqSeed();
  const keys = pqKeys(seed);
  try {
    return ml_dsa65.sign(msg, keys.mldsaSecretKey, {
      context: utf8.encode(context), ...(opts.deterministic ? { extraEntropy: false as const } : {}),
    });
  } finally {
    keys.xwingSeed.fill(0);
    keys.mldsaSeed.fill(0);
    keys.mldsaSecretKey.fill(0);
  }
}
```

  Check `secretSeed` in `accountsecret.ts`. If it returns a view into the secret, do not zero it. If it returns a copy, zero it after `pqKeys` the same way.

- [ ] **Step 2: Change `signedHeaders`** in `traceabilityauth.ts`:

```ts
/**
 * The four headers of a signed request. `secret` is the account secret
 * (accountsecret.ts): its secp256k1 key signs as before, and its seed's
 * ML-DSA-65 key signs the same bytes. A version 1 secret has no seed and
 * throws NoPqSeed: the servers would refuse the request.
 */
export function signedHeaders(
  secret: Uint8Array, purpose: TraceabilityPurpose, chainId: string, subject: string,
  issued: number = Math.floor(Date.now() / 1000), opts: { deterministic?: boolean } = {},
): Record<string, string> {
  const key = signingKey(secret);
  const msg = traceabilitySignBytes(purpose, chainId, subject, issued);
  const pq = pqSign(secret, msg, REQUEST_CONTEXT, opts);
  return {
    'X-Yamale-Key': toBase64(compressedPublicKey(key)),
    'X-Yamale-Signature': toBase64(signArbitrary(key, msg)),
    'X-Yamale-Issued': String(Math.floor(issued)),
    [PQ_SIGNATURE_HEADER]: toBase64(pq),
  };
}
```

  Import `signingKey` from `./accountsecret.ts` and `pqSign`, `REQUEST_CONTEXT`, `PQ_SIGNATURE_HEADER` from `./pqsign.ts`. Export everything in `pqsign.ts` from `clients/sdk/src/index.ts`, the way `pqbinding.ts` is exported.

- [ ] **Step 3: Tests.**
  - `traceabilityauth.test.ts`: the existing vector test passes a 32-byte key. Make it pass `secretV2(fromHex(v.priv_key), seed)` with a fixed seed. Its expectations for the three secp256k1 headers are unchanged, because the secp256k1 signature depends only on the key. Add a test that a 32-byte secret throws `NoPqSeed`.
  - `pqsign.test.ts`, modelled on `pqaccount.test.ts`:
    - It writes `testdata/vectors/pq-requests.json` when `YAMALE_WRITE_VECTORS=1`, and otherwise reads it back and checks the bytes are unchanged.
    - Each vector is `{seed_hex, mldsa65_public_key_hex, context, message_hex, signature_hex}`, signed deterministically. Make one with context `yamale-traceability/v1` and message `traceabilitySignBytes('file', 'yamale-test-1', 'abc', 1790000000)`. Make one with context `yamale/custodian/v1` and a 32-byte digest of `0x42` bytes.
    - It checks `ml_dsa65.verify` accepts each signature and rejects it under the other context.
    - It writes a `note` field naming the file that writes it and the Go test that reads it.
- [ ] **Step 4: Generate the vectors and run the SDK tests**

```bash
cd /d/Sermium/Yamale/Blockchain/clients/sdk
YAMALE_WRITE_VECTORS=1 node --experimental-strip-types --test src/pqsign.test.ts
npm test
```

Expected: all pass, and `testdata/vectors/pq-requests.json` exists.

- [ ] **Step 5: Write `pqsig/vectors_test.go`.** It reads `../testdata/vectors/pq-requests.json`. For each vector:
  - `pqsigtest.Keys(seed)` gives `mldsa65_public_key_hex`;
  - `pqsig.VerifyMLDSA65(pub, message, context, signature)` is `nil`;
  - the same call under the other context returns `ErrBadSignature`.

Run: `go test ./pqsig/...` → `ok`.

- [ ] **Step 6: Commit**

```bash
git add clients/sdk/src/ testdata/vectors/pq-requests.json pqsig/vectors_test.go
git commit -m "sdk: signedHeaders takes the account secret and adds X-Yamale-PQ-Signature (ML-DSA-65 over the same bytes); a secret without a seed refuses to sign; pq-requests vectors written by the SDK and verified by pqsig in Go"
```

---

### Task 5: the shared account code signs twice

**Files:**
- Modify: `clients/shared/account/reset.ts`, `clients/shared/account/pqclient.ts`, `clients/shared/account/people.ts`, their tests, and every caller of the functions whose parameter changes (find them with `git grep -n "<function name>(" -- clients ':!**/node_modules/**'`)

**Interfaces:**
- Consumes: `signedHeaders(secret, …)`, `pqSign`, `CUSTODIAN_CONTEXT`, `NoPqSeed` (Task 4).
- Produces: every exported function here that signs takes the **account secret** where it took a key. The parameter keeps its position; rename it to `secret` where it was `key`.

- [ ] **Step 1: `reset.ts`.**
  - `keySigned(secret, purpose, email, id, payload)` returns `{ pubkey, issued, signature, mldsa65_signature }`. The new field is `base64(pqSign(secret, keySignedDigest(...same arguments...), CUSTODIAN_CONTEXT))`. The function already receives the secret: it calls `signingKey(key)`.
  - In `replacePassword`, each role's body gains `mldsa65_signature: base64(pqSign(key, depositDigest(canonicalEmail(email), role, compressedPublicKey(key), holding), CUSTODIAN_CONTEXT))`. `depositDigest` comes from `clients/wallet/src/account/deposit.ts`. Pass the same email form `signDeposit` uses (it receives `email` unchanged and canonicalises inside `depositDigest`, so check and match).
  - Registration (`clients/wallet/src/account/enrol.ts`) is not changed.
  - `depositResetCopy` and the status/cancel helpers already pass the secret through. If a function finds no seed it lets `NoPqSeed` propagate, and its caller turns it into the existing `Failure` shape `{ ok: false, status: 401, error: err.message }`. Check how each caller already handles failures, and follow it.
- [ ] **Step 2: `pqclient.ts`.** Lines 54 and 73 change `signedHeaders(signingKey(secret), …)` to `signedHeaders(secret, …)`. `pq-claim` is exempt at the server, but the client still sends both signatures; that is harmless and keeps one helper. Exception: a version 1 secret claiming for the first time cannot happen, because the claim runs after the seed exists. Keep the claim path as it is if it already holds the version 2 secret.
- [ ] **Step 3: `people.ts`.** Its functions take `key` and pass it to `signedHeaders`. Rename the parameter to `secret` and trace every caller (`git grep -n "readMe\|savePerson\|lookupPerson\|onboard" -- clients`, using the real exported names in the file). Make each caller pass the account secret it holds, not `signingKey(secret)`. Where a caller holds only a bare key, follow it back to where the secret was available and keep the secret instead.
- [ ] **Step 4: Tests.** Update the existing tests in `clients/shared/account/*.test.ts` that call these functions: give them version 2 secrets via `secretV2(key, seed)`. Add a test that `keySigned`'s output carries a `mldsa65_signature` which `ml_dsa65.verify` accepts under `yamale/custodian/v1` for `pqKeys(seed).mldsaPublicKey`. Run the tests the way `clients/shared` runs them; look for a `package.json` script, or use `node --experimental-strip-types --test clients/shared/account/*.test.ts`.
- [ ] **Step 5: Type-check** each app that imports `clients/shared/account`: run `npx tsc --noEmit -p .` in `clients/accounts`, `clients/app` and `clients/traceability`, or their `build` script if there is no tsconfig check. Fix the errors that belong to this task (call sites of `shared/account`). Errors in calls to `signedHeaders` inside `clients/traceability/src/api.ts` and `clients/app/src/account.ts` belong to Tasks 6 and 7; leave them and list them in the report.
- [ ] **Step 6: Commit**

```bash
git add clients/shared clients/wallet clients/accounts
git commit -m "shared/account: the reset requests and the password change carry mldsa65_signature, and every signed call takes the account secret so its seed signs too"
```

---

### Task 6: Jewels signs twice

**Files:**
- Modify: `clients/traceability/src/api.ts`, `clients/traceability/src/card/vaultSync.ts`, `clients/traceability/src/account/session.tsx` (only if it hands a bare key to an API function), every caller of an `api.ts` function that takes `key`, and `clients/traceability/scripts/smoke.ts`

**Interfaces:**
- Consumes: `signedHeaders(secret, …)` (Task 4) and the `shared/account` functions changed in Task 5.
- Produces: every `api.ts` function that signs takes the account secret as its first parameter, renamed `secret`.

- [ ] **Step 1: `api.ts`.** Rename `key` to `secret` in each signing function: `requestSponsorship`, `uploadFile`, `signedSend` and its callers, the catalogue, design and card-vault functions. Leave the bodies alone: they already pass the parameter to `signedHeaders`.
- [ ] **Step 2: The callers.** Jewels unlocks with `withKey((k) => …)`, and `k` is the account secret. Wherever a caller passes `signingKey(k)` to an `api.ts` function, pass `k` instead. Two known sites are `vaultSync.ts:33` (`readVault(signingKey(k), …)`) and `vaultSync.ts:89` (`putVault(signingKey(k), …)`); find the rest with `git grep -n "signingKey(" -- clients/traceability/src`. `signingKey(k)` stays where the key itself is needed: the chain wallet in `session.tsx:211`, and the ECDH in `card/vault.ts:88`.
- [ ] **Step 3: The order.** A brand-new account in Jewels has to claim its binding before its first signed request, which is `sponsor` in the sign-up flow. Read `clients/traceability/src/account/` to see where the first open (`startFirstOpen` / `pqstate.ts`) runs for a new account, and where sponsorship is asked for. If sponsorship can run before the claim has landed, make the sign-up await the first open's claim first. If the first open cannot claim (no network), refuse the sponsorship with the `NoPqSeed`-style message rather than sending a request that fails.
- [ ] **Step 4: `scripts/smoke.ts`.**
  - Make the throwaway account's secret with `secretV2(key, newPqSeed())`, and pass the secret, not the key, to `signedHeaders`.
  - Before the first signed request, claim the binding. POST `signBinding(key, seed)` to `/v1/pq/binding`, with headers `signedHeaders(secret, 'pq-claim', CHAIN, `${address}.${bindingDigest(binding)}`)`, exactly as `pqclient.ts` does.
  - Do not clear the binding afterwards.
- [ ] **Step 5: Build and test.** Run `npm test` (if it exists) and `npm run build` in `clients/traceability`. Expected: clean.
- [ ] **Step 6: Commit**

```bash
git add clients/traceability
git commit -m "traceability: Jewels signs every API request with the account secret, so the ML-DSA-65 signature goes with the secp256k1 one; a new account claims its binding before it asks for sponsorship; the smoke script claims one for its throwaway account"
```

---

### Task 7: Pay signs twice

**Files:**
- Modify: `clients/app/src/account.ts`, and `clients/app/src/signing.ts` if it builds API headers

**Interfaces:**
- Consumes: `signedHeaders(secret, …)` (Task 4); `startFirstOpen` / `lookOnly` from `clients/shared/account/pqstate.ts`.
- Produces: `Signer.apiHeaders(purpose, subject)` unchanged in signature, now signing with both keys.

- [ ] **Step 1: Keep the secret.** Pay's `Signer` keeps only the secp256k1 key today: `fromKey` calls `signingKey(privateKey).slice()` and the constructor takes `key: Uint8Array | null`. Make the `Signer` hold the account secret too, as a private copy.
  - **Where it comes from.** `fromKey` receives the secret. The first open (`firstOpen` → `startFirstOpen`) may replace a version 1 secret with a version 2 one: read `pqstate.ts` to see what `startFirstOpen` resolves to and where the result is stored.
  - **Keeping it current.** The `Signer` must sign with the newest secret: the one the first open produced, or the one the device stores after it.
  - **Waiting for it.** `apiHeaders` awaits the in-flight first open before it signs, so a request made right after sign-in carries the new seed.
  - **Zeroing.** Copies are still zeroed when no longer needed, as now.
- [ ] **Step 2: `apiHeaders`.** Sign with `signedHeaders(secret, purpose, CHAIN_ID, subject)`.
  - **Phrase accounts.** A legacy account (`this.key === null`, it has a phrase) has no seed. It throws `NoPqSeed`, and the screen that asked shows its error as it shows other API failures. Do not invent a seed for phrase accounts: that is out of scope, and the spec accepts that they break.
- [ ] **Step 3: Other API signers.** Check `clients/app/src` for any other API call that signs headers (`git grep -n "signedHeaders\|signRequestWithKey\|apiHeaders" -- clients/app/src`), and make each one use the secret.
- [ ] **Step 4: Build and test.** Run `npm test` (if it exists) and `npm run build` in `clients/app`, and the type-check or build of `clients/accounts`. Expected: clean.
- [ ] **Step 5: Commit**

```bash
git add clients/app
git commit -m "app: Pay keeps the account secret its first open produces and signs API requests with both keys; a phrase account, which has no seed, gets the server's own refusal"
```

---

### Task 8: rollout (controller, not a subagent)

**Gate:** Tasks 1–7 complete and reviewed, and a final review clean. Then deploy all three steps on yamale-us, under the owner's standing go-ahead for this part. Use the memory notes for the deploy mechanics. Never print a secret.

- [ ] **Step 1: Build.** Build the Linux API and custodian binaries (`GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build`), and the accounts page, Pay and Jewels as in part one's deploy.
- [ ] **Step 2: Servers on `optional`.**
  - **Before installing:** back up both binaries and their units (`.prev-<stamp>`). Check the gate's `large_client_header_buffers` will pass a 4.4 KB header: `docker exec` into the gate and run `nginx -T | grep large_client_header_buffers`. With nothing set, the default 8 KB is enough.
  - **API:** install the new binary with `--pq-signatures=optional` added to its unit's ExecStart (`deploy/yamale-us/traceability/install-traceability.sh` holds the unit: change it there and install).
  - **Custodian:** install it with `--pq-signatures=optional --pq-binding-url http://127.0.0.1:8095`. Confirm the API's listen address on the live unit first.
  - **After installing:** check health on both, and that a request from today's apps still passes.
- [ ] **Step 3: Apps.** Deploy the accounts page, Pay and Jewels, keeping the previous copies (`.prev-<stamp>`). Check that each serves its new bundle.
- [ ] **Step 4: `required`.** Change both units to `--pq-signatures=required` and restart. Then check live against yamale-us:
  - a request signed with secp256k1 alone gets 401 with the message;
  - the same request signed twice passes;
  - `/v1/health` answers.

  Use a throwaway key and seed, and claim its binding first. The Jewels smoke script does all of this; respect the five-minute gap between smoke runs.
- [ ] **Step 5: Record.**
  - Update `docs/scope/gaps.md`: add a row for part 3 next to row 377, and note there that the Pi's recovery service needs this custodian build with `--pq-binding-url` set to the public traceability host before it starts.
  - Update `deploy/systemd/yamale-custodian.service` with the two flags.
  - Update the memory note `pq-step4-deployed.md`.
  - Commit locally.
