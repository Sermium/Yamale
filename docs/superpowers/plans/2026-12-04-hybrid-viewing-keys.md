# Hybrid viewing keys and envelope version 2: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Payment detail sealed to a participant who has published a hybrid key can no longer be recorded today and read once X25519 falls. This is step 2 of `docs/superpowers/specs/2026-12-03-post-quantum-design.md`.

**Architecture:**

- **One secret, two halves.** A viewing secret becomes a 32-byte X-Wing seed. Its X25519 half is published in the existing `public_key` field, and the full X-Wing key (ML-KEM-768 then X25519, 1,216 bytes) in a new `xwing_public_key` field. A sender that predates this change still seals to the same secret through `public_key`.
- **The chain only validates and stores.** `x/alias` checks a hybrid key and stores it: its ML-KEM half parses, and its X25519 half equals `public_key`. The envelope itself never reaches the chain.
- **Envelope version 2.** It keeps the version 1 construction (a content key under ChaCha20-Poly1305, one wrapped copy per recipient) and replaces the per-recipient X25519 agreement with X-Wing encapsulation for recipients that have a hybrid key. Version 1 stays readable for ever.

**Tech Stack:**

- **Go:** 1.26.6 toolchain (go.mod `go 1.25.10`, `toolchain go1.26.6`), with `crypto/mlkem`, `crypto/sha3` and `crypto/ecdh`. Tests also use `crypto/mlkem/mlkemtest` and `crypto/hpke`.
- **TypeScript:** `@noble/post-quantum` 0.7.1 (`ml_kem768_x25519` is X-Wing), with the existing `@noble/curves`, `@noble/hashes` and `@noble/ciphers` 1.x.
- **Protobuf:** buf, through `go tool`.

## Global Constraints

- **Hybrid, never post-quantum alone.** Every key agreement combines X25519 with ML-KEM-768, as X-Wing (draft-connolly-cfrg-xwing-kem).
- **Every format carries a version.** Changing the algorithm means a new version number, never a reinterpretation of old bytes.
- **Version 1 envelopes stay readable for ever.** The store and every reader accept versions 1 and 2.
- **No chain upgrade, proposal or deployment in this plan.** The owner decided on 2026-12-04 that this change ships in the same coordinated upgrade as x/emailpay, so validators upgrade once. Do not add an entry to `app/upgrades.go`. Do not install a chain binary built from this code on any host.
- **Commit messages carry no trailer of any kind**, no `Co-Authored-By` and no `Signed-off-by`.
- **The repository is public.** Never write a host's IP address into a file. Before any push, scan the unpushed range for IP addresses, secrets and blobs over 50 MB.
- **`make` does not exist on this Windows machine.** Run the commands each task gives, in Git Bash, from `D:\Sermium\Yamale\Blockchain`, with `export PATH="/c/Program Files/Go/bin:$PATH"`.
- **Line endings.** Working-copy files may be CRLF. Patch with the Edit tool, or with a node script that normalises to `\n` and restores CRLF. Never use a bash heredoc that contains backslashes: it eats them, and X-Wing's label is `\.//^\`.
- **Generated files** (`*.pb.go`, `clients/sdk/src/generated/**`, `docs/reference/**`, `docs/static/openapi.json`) are regenerated, never hand-edited.

## File structure

| File | Responsibility |
| --- | --- |
| `xwing/xwing.go` (new) | X-Wing KEM: keys from a seed, encapsulate, decapsulate, public-key validation. No knowledge of envelopes. |
| `xwing/xwing_test.go` (new) | Official draft vectors, a cross-check against `crypto/hpke`, a round trip, validation. |
| `testdata/vectors/xwing-draft.json` (new) | The three official X-Wing vectors (seed, eseed, ss, sk, pk, ct), copied verbatim from the draft's repository. |
| `proto/blockchain/alias/v1/viewing_key.proto`, `tx.proto` | `xwing_public_key` on `ViewingKey` (field 7) and `MsgRegisterViewingKey` (field 3). |
| `x/alias/types/viewing_key.go` | `ValidateHybridViewingKey`, `ViewingKey.Hybrid()`. |
| `x/alias/types/genesis.go` | Genesis refuses an invalid hybrid key. |
| `x/alias/keeper/msg_server_viewing_key.go` | Registration validates and stores the hybrid key. |
| `x/alias/module/autocli.go` | Help text names the new flag. |
| `proto/blockchain/paymsg/v1/payload_envelope.proto` | `RecipientBlock.kem_ciphertext` (field 4). |
| `x/paymsg/types/envelope.go` | Version 2 sealing and `OpenPayloadXWing`, `ClassicalBlocks`, `ResealPayload`, `SupportedEnvelopeVersion`. |
| `x/paymsg/types/envelope_hybrid_test.go` (new) | Behaviour of version 2. |
| `x/paymsg/types/hybrid_vectors_test.go` (new) | Writes (on request) and reads the hybrid cross-language vector. |
| `testdata/vectors/confidentiality-hybrid.json` (new) | One mixed version 2 envelope with its readers and non-readers. |
| `tools/payloadstore/store.go`, `store_test.go` | The store accepts version 2. |
| `clients/sdk/src/xwing.ts` (new), `xwing.test.ts` (new) | X-Wing for the browser, on `@noble/post-quantum`; official vectors. |
| `clients/sdk/src/envelope.ts`, `envelope.test.ts` | Version 2 in TypeScript; `ViewingSecret`; the hybrid vector. |
| `clients/sdk/src/payloadstore.ts`, `signing.ts`, `index.ts` | Hybrid secrets in the store client, registration with both halves, exports. |
| `clients/explorer/src/feed.ts` | The feed says when a published key is post-quantum. |
| `docs/scope/confidentiality.md`, `docs/scope/gaps.md`, the spec | Record what was built and what waits for the upgrade. |

---

### Task 1: The X-Wing KEM in Go

**Files:**
- Create: `xwing/xwing.go`
- Create: `xwing/xwing_test.go`
- Create: `testdata/vectors/xwing-draft.json`

**Interfaces:**
- Produces (package `yamale/blockchain/xwing`):
  - `const SeedSize = 32`, `PublicKeySize = 1216`, `CiphertextSize = 1120`, `SharedSecretSize = 32`
  - `type PrivateKey struct{ /* unexported */ }`
  - `func NewPrivateKey(seed []byte) (*PrivateKey, error)`
  - `func GenerateKey() (*PrivateKey, error)`
  - `func (k *PrivateKey) Seed() []byte`
  - `func (k *PrivateKey) PublicKey() []byte` (1,216 bytes)
  - `func (k *PrivateKey) X25519() *ecdh.PrivateKey`
  - `func (k *PrivateKey) Decapsulate(ciphertext []byte) ([]byte, error)`
  - `func ValidatePublicKey(publicKey []byte) error`
  - `func X25519Part(publicKey []byte) []byte` (the last 32 bytes; it assumes the length was validated)
  - `func Encapsulate(publicKey []byte) (sharedSecret, ciphertext []byte, err error)`

- [ ] **Step 1: Copy the official vectors**

```bash
mkdir -p testdata/vectors
curl -sL --max-time 30 -o testdata/vectors/xwing-draft.json \
  https://raw.githubusercontent.com/dconnolly/draft-connolly-cfrg-xwing-kem/main/spec/test-vectors.json
node -e "const v=require('./testdata/vectors/xwing-draft.json'); console.log(v.length, Object.keys(v[0]).join(','))"
```

Expected: `3 seed,eseed,ss,sk,pk,ct`.

- [ ] **Step 2: Write the failing tests**

`xwing/xwing_test.go`:

```go
package xwing

import (
	"bytes"
	"crypto/ecdh"
	"crypto/hpke"
	"crypto/mlkem"
	"crypto/mlkem/mlkemtest"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

type draftVector struct {
	Seed  string `json:"seed"`
	ESeed string `json:"eseed"`
	SS    string `json:"ss"`
	SK    string `json:"sk"`
	PK    string `json:"pk"`
	CT    string `json:"ct"`
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func draftVectors(t *testing.T) []draftVector {
	t.Helper()
	raw, err := os.ReadFile("../testdata/vectors/xwing-draft.json")
	if err != nil {
		t.Fatal(err)
	}
	var vs []draftVector
	if err := json.Unmarshal(raw, &vs); err != nil {
		t.Fatal(err)
	}
	if len(vs) == 0 {
		t.Fatal("no X-Wing vectors: every case below would pass by iterating over nothing")
	}
	return vs
}

// The draft's own vectors, with the encapsulation randomness they record:
// eseed is 32 bytes of ML-KEM coins followed by the 32-byte X25519 ephemeral.
func TestDraftVectors(t *testing.T) {
	for i, v := range draftVectors(t) {
		k, err := NewPrivateKey(unhex(t, v.Seed))
		if err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		if !bytes.Equal(k.Seed(), unhex(t, v.SK)) {
			t.Fatalf("vector %d: the private key is the seed", i)
		}
		if !bytes.Equal(k.PublicKey(), unhex(t, v.PK)) {
			t.Fatalf("vector %d: public key differs", i)
		}
		eseed := unhex(t, v.ESeed)
		eph, err := ecdh.X25519().NewPrivateKey(eseed[32:])
		if err != nil {
			t.Fatal(err)
		}
		ss, ct, err := encapsulate(k.PublicKey(), func(ek *mlkem.EncapsulationKey768) ([]byte, []byte, error) {
			return mlkemtest.Encapsulate768(ek, eseed[:32])
		}, eph)
		if err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		if !bytes.Equal(ct, unhex(t, v.CT)) {
			t.Fatalf("vector %d: ciphertext differs", i)
		}
		if !bytes.Equal(ss, unhex(t, v.SS)) {
			t.Fatalf("vector %d: shared secret differs", i)
		}
		got, err := k.Decapsulate(ct)
		if err != nil || !bytes.Equal(got, ss) {
			t.Fatalf("vector %d: decapsulation gave a different secret (%v)", i, err)
		}
	}
}

// The standard library's MLKEM768-X25519 is X-Wing. Its public key from the
// same seed must be byte-identical to ours, which pins the seed expansion.
func TestPublicKeyMatchesTheStandardLibrary(t *testing.T) {
	for i, v := range draftVectors(t) {
		std, err := hpke.MLKEM768X25519().NewPrivateKey(unhex(t, v.Seed))
		if err != nil {
			t.Fatal(err)
		}
		k, err := NewPrivateKey(unhex(t, v.Seed))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(std.PublicKey().Bytes(), k.PublicKey()) {
			t.Fatalf("vector %d: crypto/hpke derives a different public key", i)
		}
	}
}

func TestRoundTripAndAStrangerGetsADifferentSecret(t *testing.T) {
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	stranger, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	ss, ct, err := Encapsulate(k.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	if len(ss) != SharedSecretSize || len(ct) != CiphertextSize {
		t.Fatalf("sizes %d and %d", len(ss), len(ct))
	}
	got, err := k.Decapsulate(ct)
	if err != nil || !bytes.Equal(got, ss) {
		t.Fatalf("round trip failed: %v", err)
	}
	// ML-KEM rejects implicitly: the wrong key yields a different secret
	// rather than an error, and the AEAD tag above it is what refuses.
	other, err := stranger.Decapsulate(ct)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(other, ss) {
		t.Fatal("a stranger derived the same secret")
	}
}

// The X25519 half of the public key is the public key of X25519(), which is
// what lets one seed open both classical and hybrid envelope blocks.
func TestTheX25519PartIsTheDerivedKey(t *testing.T) {
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(X25519Part(k.PublicKey()), k.X25519().PublicKey().Bytes()) {
		t.Fatal("X25519Part disagrees with X25519()")
	}
}

func TestValidatePublicKey(t *testing.T) {
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidatePublicKey(k.PublicKey()); err != nil {
		t.Fatalf("a real key was refused: %v", err)
	}
	if err := ValidatePublicKey(k.PublicKey()[:PublicKeySize-1]); err == nil {
		t.Fatal("a short key was accepted")
	}
	zeroX := append([]byte(nil), k.PublicKey()...)
	copy(zeroX[mlkem.EncapsulationKeySize768:], make([]byte, 32))
	if err := ValidatePublicKey(zeroX); err == nil {
		t.Fatal("an all-zero X25519 half was accepted")
	}
	// 0xFFF in the first 12-bit coefficient is above q = 3329, which FIPS 203
	// requires an encapsulation key check to refuse.
	badM := append([]byte(nil), k.PublicKey()...)
	badM[0], badM[1] = 0xff, 0x0f
	if err := ValidatePublicKey(badM); err == nil {
		t.Fatal("an ML-KEM half with an out-of-range coefficient was accepted")
	}
	if _, err := NewPrivateKey(make([]byte, SeedSize-1)); err == nil {
		t.Fatal("a short seed was accepted")
	}
}
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `go test ./xwing/`
Expected: FAIL, build failed with `undefined: NewPrivateKey` (and the other names).

- [ ] **Step 4: Write the implementation**

`xwing/xwing.go`:

```go
// Package xwing implements X-Wing, the hybrid key encapsulation mechanism that
// combines ML-KEM-768 (FIPS 203) with X25519 (draft-connolly-cfrg-xwing-kem).
//
// It exists because every key agreement on this chain is to be hybrid, never
// post-quantum alone (docs/superpowers/specs/2026-12-03-post-quantum-design.md):
// an attacker has to break both halves, so if ML-KEM is ever found weak we are
// back to today's security, not below it.
//
// The private key is a 32-byte seed. SHAKE256 expands it into the ML-KEM seed
// and the X25519 private key, so one stored secret holds both, and the X25519
// half is an ordinary X25519 key that a classical sender can still seal to.
//
// Pinned by testdata/vectors/xwing-draft.json (the draft's own vectors) and by
// the standard library's crypto/hpke MLKEM768X25519, which derives the same
// public key from the same seed. crypto/hpke is not used directly because it
// exposes only whole HPKE encryption, not the raw encapsulation the envelope
// needs.
package xwing

import (
	"bytes"
	"crypto/ecdh"
	"crypto/mlkem"
	"crypto/rand"
	"crypto/sha3"
	"errors"
	"fmt"
)

const (
	// SeedSize is the private key: everything else is derived from it.
	SeedSize = 32
	// PublicKeySize is the ML-KEM-768 encapsulation key followed by X25519.
	PublicKeySize = mlkem.EncapsulationKeySize768 + 32
	// CiphertextSize is the ML-KEM-768 ciphertext followed by the X25519 ephemeral.
	CiphertextSize = mlkem.CiphertextSize768 + 32
	// SharedSecretSize is the combiner's output, a SHA3-256 digest.
	SharedSecretSize = 32
)

// label is X-Wing's domain separator, the six ASCII bytes \.//^\ (backslash,
// dot, slash, slash, caret, backslash). It is a raw string literal because
// every other form of it has been mangled by an editor or a shell at least once.
var label = []byte(`\.//^\`)

// PrivateKey is an X-Wing decapsulation key.
type PrivateKey struct {
	seed   []byte
	m      *mlkem.DecapsulationKey768
	x      *ecdh.PrivateKey
	public []byte
}

// NewPrivateKey expands a 32-byte seed.
func NewPrivateKey(seed []byte) (*PrivateKey, error) {
	if len(seed) != SeedSize {
		return nil, fmt.Errorf("an X-Wing seed is %d bytes, got %d", SeedSize, len(seed))
	}
	expanded := sha3.SumSHAKE256(seed, 96)
	m, err := mlkem.NewDecapsulationKey768(expanded[:64])
	if err != nil {
		return nil, err
	}
	x, err := ecdh.X25519().NewPrivateKey(expanded[64:96])
	if err != nil {
		return nil, err
	}
	public := append(m.EncapsulationKey().Bytes(), x.PublicKey().Bytes()...)
	return &PrivateKey{seed: bytes.Clone(seed), m: m, x: x, public: public}, nil
}

// GenerateKey makes a new private key from a fresh random seed.
func GenerateKey() (*PrivateKey, error) {
	seed := make([]byte, SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return nil, err
	}
	return NewPrivateKey(seed)
}

// Seed returns a copy of the seed, which is the whole private key.
func (k *PrivateKey) Seed() []byte { return bytes.Clone(k.seed) }

// PublicKey returns a copy of the 1,216-byte public key.
func (k *PrivateKey) PublicKey() []byte { return bytes.Clone(k.public) }

// X25519 returns the classical half, which opens blocks a sender sealed to
// X25519Part(PublicKey()) alone.
func (k *PrivateKey) X25519() *ecdh.PrivateKey { return k.x }

// Decapsulate recovers the shared secret from a 1,120-byte ciphertext.
//
// ML-KEM rejects implicitly: a ciphertext made for somebody else yields a
// pseudo-random secret, not an error. The caller's AEAD is what refuses it.
func (k *PrivateKey) Decapsulate(ciphertext []byte) ([]byte, error) {
	if len(ciphertext) != CiphertextSize {
		return nil, fmt.Errorf("an X-Wing ciphertext is %d bytes, got %d", CiphertextSize, len(ciphertext))
	}
	ssM, err := k.m.Decapsulate(ciphertext[:mlkem.CiphertextSize768])
	if err != nil {
		return nil, err
	}
	ctX := ciphertext[mlkem.CiphertextSize768:]
	ephemeral, err := ecdh.X25519().NewPublicKey(ctX)
	if err != nil {
		return nil, err
	}
	ssX, err := k.x.ECDH(ephemeral)
	if err != nil {
		return nil, err
	}
	return combine(ssM, ssX, ctX, k.x.PublicKey().Bytes()), nil
}

// ValidatePublicKey refuses anything that is not a usable X-Wing public key.
//
// Checked where keys are published (x/alias) as well as where they are used,
// because a key nobody can seal to is discovered only by the party who needed
// to read what was sealed.
func ValidatePublicKey(publicKey []byte) error {
	if len(publicKey) != PublicKeySize {
		return fmt.Errorf("an X-Wing public key is %d bytes, got %d", PublicKeySize, len(publicKey))
	}
	// FIPS 203's encapsulation key check: every coefficient below q.
	if _, err := mlkem.NewEncapsulationKey768(publicKey[:mlkem.EncapsulationKeySize768]); err != nil {
		return fmt.Errorf("the ML-KEM-768 half is not a valid encapsulation key: %w", err)
	}
	if bytes.Equal(publicKey[mlkem.EncapsulationKeySize768:], make([]byte, 32)) {
		return errors.New("the X25519 half is all zero, which is not a public key")
	}
	return nil
}

// X25519Part returns the classical half of a public key that has passed
// ValidatePublicKey.
func X25519Part(publicKey []byte) []byte {
	return bytes.Clone(publicKey[mlkem.EncapsulationKeySize768:])
}

// Encapsulate produces a fresh shared secret for a public key, and the
// ciphertext its holder decapsulates it from.
func Encapsulate(publicKey []byte) (sharedSecret, ciphertext []byte, err error) {
	ephemeral, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	return encapsulate(publicKey, func(ek *mlkem.EncapsulationKey768) ([]byte, []byte, error) {
		ss, ct := ek.Encapsulate()
		return ss, ct, nil
	}, ephemeral)
}

// encapsulate is Encapsulate with its randomness supplied, so the draft's
// vectors (which record that randomness) test the same code path.
func encapsulate(publicKey []byte, encapsM func(*mlkem.EncapsulationKey768) ([]byte, []byte, error),
	ephemeral *ecdh.PrivateKey) ([]byte, []byte, error) {
	if err := ValidatePublicKey(publicKey); err != nil {
		return nil, nil, err
	}
	ek, err := mlkem.NewEncapsulationKey768(publicKey[:mlkem.EncapsulationKeySize768])
	if err != nil {
		return nil, nil, err
	}
	pkX, err := ecdh.X25519().NewPublicKey(publicKey[mlkem.EncapsulationKeySize768:])
	if err != nil {
		return nil, nil, err
	}
	ssX, err := ephemeral.ECDH(pkX)
	if err != nil {
		return nil, nil, err
	}
	ssM, ctM, err := encapsM(ek)
	if err != nil {
		return nil, nil, err
	}
	ctX := ephemeral.PublicKey().Bytes()
	return combine(ssM, ssX, ctX, pkX.Bytes()), append(ctM, ctX...), nil
}

// combine is X-Wing's combiner: SHA3-256(ss_M || ss_X || ct_X || pk_X || label).
func combine(ssM, ssX, ctX, pkX []byte) []byte {
	h := sha3.New256()
	h.Write(ssM)
	h.Write(ssX)
	h.Write(ctX)
	h.Write(pkX)
	h.Write(label)
	return h.Sum(nil)
}
```

Note: in Go 1.26, `(*mlkem.EncapsulationKey768).Encapsulate()` returns `(sharedKey, ciphertext []byte)` with no error. If `go vet` reports a different signature, run `go doc crypto/mlkem EncapsulationKey768.Encapsulate` and match it.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `go test ./xwing/ -v`
Expected: PASS for all five tests.

- [ ] **Step 6: Commit**

```bash
git add xwing/xwing.go xwing/xwing_test.go testdata/vectors/xwing-draft.json
git commit -m "xwing: the X-Wing hybrid KEM (ML-KEM-768 + X25519) on the standard library, pinned by the draft's own vectors and by crypto/hpke's public key for the same seed"
```

---

### Task 2: x/alias accepts a hybrid viewing key

**Files:**
- Modify: `proto/blockchain/alias/v1/viewing_key.proto` (message `ViewingKey`)
- Modify: `proto/blockchain/alias/v1/tx.proto` (message `MsgRegisterViewingKey`)
- Regenerate: `x/alias/types/*.pb.go`, `clients/sdk/src/generated/blockchain/alias/v1/*.ts`, `docs/reference/**`, `docs/static/openapi.json`
- Modify: `x/alias/types/viewing_key.go`
- Modify: `x/alias/types/genesis.go:217`
- Modify: `x/alias/keeper/msg_server_viewing_key.go:31-70`
- Modify: `x/alias/module/autocli.go:125-130`
- Test: `x/alias/keeper/viewing_key_test.go`, `x/alias/types/genesis_test.go`

**Interfaces:**
- Consumes: `xwing.ValidatePublicKey`, `xwing.X25519Part`, `xwing.GenerateKey` (Task 1).
- Produces:
  - Go: the field `XwingPublicKey []byte` on `types.ViewingKey` and on `types.MsgRegisterViewingKey`.
  - Go: `func ValidateHybridViewingKey(classical, hybrid []byte) error` and `func (k ViewingKey) Hybrid() bool`.
  - TS: the field `xwingPublicKey: Uint8Array` on the generated `ViewingKey` and `MsgRegisterViewingKey`.

- [ ] **Step 1: Add the proto fields**

In `viewing_key.proto`, after `int64 revoked_at_height = 6;` inside `message ViewingKey`:

```proto

  // xwing_public_key is the post-quantum hybrid form of this key: 1,216 bytes
  // of X-Wing, the ML-KEM-768 encapsulation key followed by X25519. Empty for a
  // key registered before hybrid keys existed, or by a holder who has none.
  //
  // Its last 32 bytes must equal public_key. Both come from the holder's one
  // 32-byte X-Wing seed, so a sender that predates hybrid keys still seals to
  // a key the holder can open, and the holder keeps a single secret.
  // Envelopes sealed to this field (version 2) cannot be read by somebody who
  // breaks X25519 alone. See
  // docs/superpowers/specs/2026-12-03-post-quantum-design.md.
  bytes xwing_public_key = 7;
```

In `tx.proto`, inside `message MsgRegisterViewingKey`, after `bytes public_key = 2;`:

```proto

  // xwing_public_key is optional: 1,216 bytes of X-Wing whose last 32 bytes
  // are public_key. Registering it makes payment detail sealed to this account
  // post-quantum. See ViewingKey.xwing_public_key.
  bytes xwing_public_key = 3;
```

- [ ] **Step 2: Regenerate Go, TypeScript, the reference and the OpenAPI document**

```bash
go tool github.com/bufbuild/buf/cmd/buf generate --template proto/buf.gen.gogo.yaml
cp -r yamale/blockchain/x/. x/
rm -r yamale
go tool github.com/bufbuild/buf/cmd/buf generate --template proto/buf.gen.ts.yaml
find clients/sdk/src/generated -name '*.ts' -exec sed -i 's#protobufjs/minimal\.ts#protobufjs/minimal.js#' {} +
go tool github.com/bufbuild/buf/cmd/buf build --as-file-descriptor-set --exclude-imports -o .docgen-descriptor.binpb
go run ./tools/docgen --descriptor .docgen-descriptor.binpb --out docs/reference --root .
rm .docgen-descriptor.binpb
go tool github.com/bufbuild/buf/cmd/buf generate --template proto/buf.gen.sta.yaml -o .openapi-tmp
go run ./tools/openapi --in .openapi-tmp --out docs/static/openapi.json
rm -r .openapi-tmp
git status --short
```

Expected: changes only in
- `proto/blockchain/alias/v1/*.proto` and `x/alias/types/{viewing_key,tx}.pb.go`;
- `clients/sdk/src/generated/blockchain/alias/v1/{viewing_key,tx}.ts`;
- files under `docs/reference/` that mention alias;
- `docs/static/openapi.json`.

If any other generated file changed, stop. A shared file regenerated differently means the full `proto-ts` sequence in the `Makefile` (lines 232-276) has to be run instead. Restore the stray files with `git checkout -- <path>` and run that sequence.

- [ ] **Step 3: Write the failing keeper tests**

Append to `x/alias/keeper/viewing_key_test.go`, and add `"bytes"` and `"yamale/blockchain/xwing"` to its imports:

```go
// hybridKey returns the two halves a holder registers: the X25519 part as
// public_key and the whole X-Wing key as xwing_public_key.
func hybridKey(t *testing.T) (classical, hybrid []byte) {
	t.Helper()
	k, err := xwing.GenerateKey()
	require.NoError(t, err)
	return xwing.X25519Part(k.PublicKey()), k.PublicKey()
}

func TestRegisteringAHybridKeyStoresBothHalves(t *testing.T) {
	env, _, ms, qs := setup(t)
	_, addr := env.Addr(t)
	classical, hybrid := hybridKey(t)

	_, err := ms.RegisterViewingKey(env.Ctx, &types.MsgRegisterViewingKey{
		Account: addr, PublicKey: classical, XwingPublicKey: hybrid,
	})
	require.NoError(t, err)

	got, err := qs.ViewingKeys(env.Ctx, &types.QueryViewingKeysRequest{Address: addr})
	require.NoError(t, err)
	require.Len(t, got.Keys, 1)
	require.Equal(t, classical, got.Keys[0].PublicKey)
	require.Equal(t, hybrid, got.Keys[0].XwingPublicKey)
	require.True(t, got.Keys[0].Hybrid())
}

// A classical registration is unchanged, and reads as not hybrid.
func TestAClassicalKeyIsNotHybrid(t *testing.T) {
	env, _, ms, qs := setup(t)
	_, addr := env.Addr(t)
	_, err := ms.RegisterViewingKey(env.Ctx, &types.MsgRegisterViewingKey{Account: addr, PublicKey: publicKey(t)})
	require.NoError(t, err)
	got, err := qs.ViewingKeys(env.Ctx, &types.QueryViewingKeysRequest{Address: addr})
	require.NoError(t, err)
	require.False(t, got.Keys[0].Hybrid())
}

// If the halves came from different seeds, a classical sender would seal to a
// key the holder of the hybrid one cannot open.
func TestAHybridKeyWhoseX25519HalfIsNotThePublicKeyIsRefused(t *testing.T) {
	env, _, ms, _ := setup(t)
	_, addr := env.Addr(t)
	_, hybrid := hybridKey(t)
	_, err := ms.RegisterViewingKey(env.Ctx, &types.MsgRegisterViewingKey{
		Account: addr, PublicKey: publicKey(t), XwingPublicKey: hybrid,
	})
	require.ErrorIs(t, err, types.ErrInvalidViewingKey)
}

func TestAMalformedHybridKeyIsRefused(t *testing.T) {
	env, _, ms, _ := setup(t)
	_, addr := env.Addr(t)
	classical, hybrid := hybridKey(t)

	short := hybrid[:len(hybrid)-1]
	_, err := ms.RegisterViewingKey(env.Ctx, &types.MsgRegisterViewingKey{
		Account: addr, PublicKey: classical, XwingPublicKey: short,
	})
	require.ErrorIs(t, err, types.ErrInvalidViewingKey)

	badM := bytes.Clone(hybrid)
	badM[0], badM[1] = 0xff, 0x0f
	_, err = ms.RegisterViewingKey(env.Ctx, &types.MsgRegisterViewingKey{
		Account: addr, PublicKey: classical, XwingPublicKey: badM,
	})
	require.ErrorIs(t, err, types.ErrInvalidViewingKey)
}
```

Append to `x/alias/types/genesis_test.go` a case refusing a genesis viewing key whose hybrid half does not match. First read the file and copy how its existing viewing-key cases build a valid `GenesisState` and assert the error, then use the same shape:

```go
func TestGenesisRefusesAHybridKeyWhoseHalvesDisagree(t *testing.T) {
	k, err := xwing.GenerateKey()
	require.NoError(t, err)
	other, err := xwing.GenerateKey()
	require.NoError(t, err)

	gs := types.DefaultGenesis()
	gs.ViewingKeys = []types.ViewingKey{{
		Address:        sdk.AccAddress(bytes.Repeat([]byte{1}, 20)).String(),
		Version:        1,
		PublicKey:      xwing.X25519Part(other.PublicKey()),
		XwingPublicKey: k.PublicKey(),
	}}
	require.ErrorContains(t, gs.Validate(), "X25519 half")
}
```

If the existing cases build addresses another way (for example with a test helper or a `yml1...` literal), use that instead of the `sdk.AccAddress` line, keeping the rest. The imports needed are `bytes`, `sdk "github.com/cosmos/cosmos-sdk/types"` (only if used), `yamale/blockchain/xwing`, and `require`.

- [ ] **Step 4: Run the tests to verify they fail**

Run: `go test ./x/alias/... -run "Hybrid|Classical|HalvesDisagree"`
Expected: FAIL. `Hybrid()` and `ValidateHybridViewingKey` are undefined, or the refusal tests pass registration that should be refused.

- [ ] **Step 5: Implement the validation and storage**

Append to `x/alias/types/viewing_key.go`, and add `"bytes"` and `"yamale/blockchain/xwing"` to its imports:

```go
// HybridViewingKeyLength is the size of an X-Wing public key.
const HybridViewingKeyLength = xwing.PublicKeySize

// ValidateHybridViewingKey checks the optional post-quantum half against the
// classical key registered with it.
//
// Its X25519 part must BE the classical key. Both come from one X-Wing seed,
// so a sender that predates hybrid keys seals to the same secret the holder
// keeps. Two halves from different seeds would split the holder's payment
// detail across two secrets, and the half they lost would be found only when
// somebody failed to read a payment.
func ValidateHybridViewingKey(classical, hybrid []byte) error {
	if len(hybrid) == 0 {
		return nil
	}
	if err := xwing.ValidatePublicKey(hybrid); err != nil {
		return fmt.Errorf("hybrid viewing key: %w", err)
	}
	if !bytes.Equal(xwing.X25519Part(hybrid), classical) {
		return fmt.Errorf("the X25519 half of the hybrid viewing key must be the classical viewing key it is registered with")
	}
	return nil
}

// Hybrid reports whether envelopes sealed to this key can be post-quantum.
func (k ViewingKey) Hybrid() bool { return len(k.XwingPublicKey) > 0 }
```

In `x/alias/types/genesis.go`, directly after the `ValidateViewingKey(v.PublicKey)` check (line 217-219):

```go
		if err := ValidateHybridViewingKey(v.PublicKey, v.XwingPublicKey); err != nil {
			return fmt.Errorf("viewing key %s/%d: %w", v.Address, v.Version, err)
		}
```

In `x/alias/keeper/msg_server_viewing_key.go`, in `RegisterViewingKey`, after the `ValidateViewingKey` check:

```go
	if err := types.ValidateHybridViewingKey(msg.PublicKey, msg.XwingPublicKey); err != nil {
		return nil, errorsmod.Wrap(types.ErrInvalidViewingKey, err.Error())
	}
```

Then add `XwingPublicKey: msg.XwingPublicKey,` to the `types.ViewingKey{...}` literal, and add this attribute to the `viewing_key_registered` event:

```go
		sdk.NewAttribute("hybrid", strconv.FormatBool(len(msg.XwingPublicKey) > 0)),
```

In `x/alias/module/autocli.go`, replace the `RegisterViewingKey` entry's `Short` and `Long`:

```go
					Short:          "Publish the public key your payment payloads are sealed to (X25519, optionally with its X-Wing hybrid form)",
					Long:           "Only the public half. Pass --xwing-public-key with the 1,216-byte X-Wing key whose last 32 bytes are public-key, to have payment detail sealed post-quantum. Sending it again rotates: the old version stays queryable so payloads already sealed to it remain readable, and new payloads are sealed to the new one.",
```

- [ ] **Step 6: Run the module tests**

Run: `go test ./x/alias/... ./xwing/`
Expected: PASS.

- [ ] **Step 7: Check the command line by running the binary**

A proto field name can collide with an SDK transaction flag and panic only when the CLI is built (see the `fees` incident in the project notes). No test constructs the CLI, so run it:

```bash
go build -o /tmp/blockchaind-hybrid ./cmd/blockchaind
/tmp/blockchaind-hybrid tx alias register-viewing-key --help | grep -i xwing
rm /tmp/blockchaind-hybrid
```

Expected: a line showing the `--xwing-public-key` flag, and no panic.

- [ ] **Step 8: Commit**

```bash
git add proto/blockchain/alias x/alias xwing clients/sdk/src/generated docs/reference docs/static/openapi.json
git commit -m "alias: a viewing key may carry its X-Wing hybrid form, whose X25519 half must be the classical key so one seed opens both; refused at registration and at genesis when it does not parse or its halves disagree (not yet in an upgrade)"
```

---

### Task 3: Envelope version 2 in Go, and the store accepts it

**Files:**
- Modify: `proto/blockchain/paymsg/v1/payload_envelope.proto` (message `RecipientBlock`)
- Regenerate: `x/paymsg/types/payload_envelope.pb.go`, `clients/sdk/src/generated/blockchain/paymsg/v1/payload_envelope.ts`, `docs/reference/**`
- Modify: `x/paymsg/types/envelope.go`
- Create: `x/paymsg/types/envelope_hybrid_test.go`
- Modify: `tools/payloadstore/store.go:343-349`
- Test: `tools/payloadstore/store_test.go`

**Interfaces:**
- Consumes: from Task 1, `xwing.Encapsulate`, `xwing.ValidatePublicKey`, `xwing.X25519Part`, `(*xwing.PrivateKey).{PublicKey,Decapsulate,X25519}` and `xwing.GenerateKey`.
- Produces (package `yamale/blockchain/x/paymsg/types`):
  - `const EnvelopeVersion = 1` (unchanged) and `const EnvelopeVersionHybrid = 2`.
  - `func SupportedEnvelopeVersion(v uint32) bool`.
  - `type Recipient struct { PublicKey []byte; XWingPublicKey []byte }`.
  - `func OpenPayloadXWing(env PayloadEnvelope, key *xwing.PrivateKey, aad []byte) (PaymentMetadata, error)`.
  - `func (env PayloadEnvelope) ClassicalBlocks() int`.
  - `func ResealPayload(env PayloadEnvelope, key *xwing.PrivateKey, recipients []Recipient, aad []byte) (PayloadEnvelope, error)`.
  - The generated field `RecipientBlock.KemCiphertext []byte`.
  - The wire format of a hybrid block:
    - `key_id` = first 8 bytes of SHA-256 over the 1,216-byte X-Wing key;
    - `ephemeral_public_key` empty;
    - `kem_ciphertext` = 1,120 bytes;
    - `wrapped_key` = ChaCha20-Poly1305 under `HKDF-SHA256(ikm = X-Wing shared secret, salt = none, info = "yamale/paymsg/payload-envelope/v2" || 0x00 || kem_ciphertext || xwing_public_key, 32 bytes)`, with a zero nonce and associated data `key_id`.

- [ ] **Step 1: Add the proto field and regenerate**

In `payload_envelope.proto`, inside `message RecipientBlock`, after `bytes wrapped_key = 3;`:

```proto

  // kem_ciphertext is set on a hybrid block (envelope version 2): 1,120 bytes
  // of X-Wing encapsulation to the recipient's xwing_public_key in x/alias.
  // ephemeral_public_key is then empty and key_id is taken over the X-Wing key.
  //
  // The wrapping key is HKDF-SHA256 over the X-Wing shared secret with info
  // "yamale/paymsg/payload-envelope/v2" || 0x00 || kem_ciphertext ||
  // xwing_public_key. An envelope's content key is only as safe as its weakest
  // block, so a version 2 envelope that still holds a classical block (a
  // recipient with no hybrid key) can still be read by breaking X25519.
  // ClassicalBlocks counts them.
  bytes kem_ciphertext = 4;
```

Then run Task 2 Step 2's command block unchanged. Expected: changes only in
- `payload_envelope.pb.go`;
- `clients/sdk/src/generated/blockchain/paymsg/v1/payload_envelope.ts`;
- `docs/reference/` files that mention paymsg.

`openapi.json` should not change, because `PayloadEnvelope` is in no query.

- [ ] **Step 2: Write the failing tests**

`x/paymsg/types/envelope_hybrid_test.go`:

```go
package types_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"testing"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/x/paymsg/types"
	"yamale/blockchain/xwing"
)

func samplePayload() types.PaymentMetadata {
	return types.PaymentMetadata{
		Salt:                  bytes.Repeat([]byte{7}, types.MetadataSaltLength),
		PurposeCode:           "SALA",
		RemittanceInformation: "March salary",
	}
}

func hybridParty(t *testing.T) (*xwing.PrivateKey, types.Recipient) {
	t.Helper()
	k, err := xwing.GenerateKey()
	require.NoError(t, err)
	return k, types.Recipient{PublicKey: xwing.X25519Part(k.PublicKey()), XWingPublicKey: k.PublicKey()}
}

func classicalParty(t *testing.T) (*ecdh.PrivateKey, types.Recipient) {
	t.Helper()
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	require.NoError(t, err)
	return k, types.Recipient{PublicKey: k.PublicKey().Bytes()}
}

var hybridAAD = types.PaymentAAD("yml1bankone", "E2E-HYBRID")

func TestAnAllHybridEnvelopeIsVersionTwoWithNoClassicalBlock(t *testing.T) {
	payer, payerR := hybridParty(t)
	payee, payeeR := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{payerR, payeeR}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersionHybrid), env.Version)
	require.Zero(t, env.ClassicalBlocks())
	for _, b := range env.Recipients {
		require.Len(t, b.KemCiphertext, xwing.CiphertextSize)
		require.Empty(t, b.EphemeralPublicKey)
	}
	for _, k := range []*xwing.PrivateKey{payer, payee} {
		got, err := types.OpenPayloadXWing(env, k, hybridAAD)
		require.NoError(t, err)
		require.Equal(t, "March salary", got.RemittanceInformation)
	}
}

// Readers that predate version 2 must keep working for every payment sealed
// to classical keys only, so such an envelope is still written as version 1.
func TestAnAllClassicalEnvelopeStaysVersionOne(t *testing.T) {
	_, a := classicalParty(t)
	_, b := classicalParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{a, b}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersion), env.Version)
	require.Equal(t, 2, env.ClassicalBlocks())
}

func TestAMixedEnvelopeOpensForBothKindsAndCountsItsClassicalBlock(t *testing.T) {
	payer, payerR := hybridParty(t)
	regulator, regulatorR := classicalParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{payerR, regulatorR}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersionHybrid), env.Version)
	require.Equal(t, 1, env.ClassicalBlocks())

	_, err = types.OpenPayloadXWing(env, payer, hybridAAD)
	require.NoError(t, err)
	_, err = types.OpenPayload(env, regulator, hybridAAD)
	require.NoError(t, err)
}

// A sender that only knows the classical half seals a version 1 block; the
// holder of the seed opens it with the X25519 key the seed also holds.
func TestASeedOpensABlockSealedToItsX25519Half(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{{PublicKey: r.PublicKey}}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersion), env.Version)
	_, err = types.OpenPayloadXWing(env, k, hybridAAD)
	require.NoError(t, err)
}

// Breaking X25519 must not be enough: the classical half alone cannot open a
// hybrid block, which is the whole point of version 2.
func TestTheX25519HalfAloneCannotOpenAHybridBlock(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	_, err = types.OpenPayload(env, k.X25519(), hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeUnreadable)
}

func TestAStrangerCannotOpenAHybridEnvelope(t *testing.T) {
	_, r := hybridParty(t)
	stranger, _ := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	_, err = types.OpenPayloadXWing(env, stranger, hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeUnreadable)
}

func TestATamperedKEMCiphertextDoesNotOpen(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	env.Recipients[0].KemCiphertext[10] ^= 1
	_, err = types.OpenPayloadXWing(env, k, hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeUnreadable)
}

func TestARecipientWhoseHalvesDisagreeIsRefused(t *testing.T) {
	_, r := hybridParty(t)
	_, other := classicalParty(t)
	_, err := types.SealPayload(samplePayload(),
		[]types.Recipient{{PublicKey: other.PublicKey, XWingPublicKey: r.XWingPublicKey}}, hybridAAD)
	require.Error(t, err)
}

// Re-sealing is how an envelope written before hybrid keys stops being
// harvestable: open it, seal it again to the recipients' current keys.
func TestResealTurnsAClassicalEnvelopeHybrid(t *testing.T) {
	payer, payerR := hybridParty(t)
	payee, payeeR := hybridParty(t)
	old, err := types.SealPayload(samplePayload(),
		[]types.Recipient{{PublicKey: payerR.PublicKey}, {PublicKey: payeeR.PublicKey}}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, 2, old.ClassicalBlocks())

	resealed, err := types.ResealPayload(old, payer, []types.Recipient{payerR, payeeR}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersionHybrid), resealed.Version)
	require.Zero(t, resealed.ClassicalBlocks())
	got, err := types.OpenPayloadXWing(resealed, payee, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, "March salary", got.RemittanceInformation)
}

func TestAnUnknownVersionIsRefused(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	env.Version = 3
	_, err = types.OpenPayloadXWing(env, k, hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeMalformed)
	require.False(t, types.SupportedEnvelopeVersion(3))
}
```

Append to `tools/payloadstore/store_test.go`, adding `"yamale/blockchain/xwing"` to its imports:

```go
// A version 2 envelope is stored like any other: the store reads the frame,
// never the content, and refusing the new version would strand every payment
// sealed to a hybrid key.
func TestTheStoreAcceptsAHybridEnvelope(t *testing.T) {
	h := newHarness(t)
	k, err := xwing.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	env, err := types.SealPayload(types.PaymentMetadata{
		Salt:                  bytes.Repeat([]byte{7}, types.MetadataSaltLength),
		PurposeCode:           "SALA",
		RemittanceInformation: "March salary",
	}, []types.Recipient{{XWingPublicKey: k.PublicKey()}}, types.PaymentAAD(testParticipant, testE2E))
	if err != nil {
		t.Fatal(err)
	}
	blob, err := env.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPut, payloadURL(testE2E), bytes.NewReader(blob))
	req.Header.Set("Authorization", "Bearer "+testToken)
	if code, body := h.do(req); code != http.StatusOK {
		t.Fatalf("a version 2 envelope was refused: %d %s", code, body.Detail)
	}
}
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `go test ./x/paymsg/types/ ./tools/payloadstore/`
Expected: build failure on `EnvelopeVersionHybrid`, `OpenPayloadXWing`, `ClassicalBlocks`, `ResealPayload` and `SupportedEnvelopeVersion`.

- [ ] **Step 4: Implement version 2**

In `x/paymsg/types/envelope.go`:

**(a) Imports.** Add `"yamale/blockchain/xwing"`.

**(b) Constants.** Below the `EnvelopeVersion = 1` line in the const block, add:

```go

	// EnvelopeVersionHybrid is written when at least one recipient has an
	// X-Wing key: those recipients' blocks are hybrid, and recipients with
	// only a classical key get the version 1 block unchanged. An envelope
	// sealed to classical keys only is still written as version 1, so readers
	// that predate this keep working for it.
	EnvelopeVersionHybrid = 2
```

Below the `envelopeDomain` constant, add:

```go
// hybridEnvelopeDomain labels the wrapping-key derivation of hybrid blocks.
// The payload's associated data (PaymentAAD) keeps the version 1 domain: it
// names the payment, not the key agreement.
const hybridEnvelopeDomain = "yamale/paymsg/payload-envelope/v2"

// SupportedEnvelopeVersion reports whether this build reads an envelope version.
func SupportedEnvelopeVersion(v uint32) bool {
	return v == EnvelopeVersion || v == EnvelopeVersionHybrid
}
```

**(c) `Recipient`.** Replace the type with:

```go
// Recipient is one party entitled to read a payload.
type Recipient struct {
	// PublicKey is 32 bytes of X25519, as published in x/alias.
	PublicKey []byte
	// XWingPublicKey is the 1,216-byte hybrid key from x/alias, when the
	// recipient published one. It is then used instead of PublicKey, which
	// must be empty or equal to its X25519 half.
	XWingPublicKey []byte
}
```

**(d) The loop in `SealPayload`.** Replace the `blocks` loop and the returned literal with:

```go
	version := uint32(EnvelopeVersion)
	blocks := make([]*RecipientBlock, 0, len(recipients))
	for _, r := range recipients {
		var block *RecipientBlock
		if len(r.XWingPublicKey) > 0 {
			if err := xwing.ValidatePublicKey(r.XWingPublicKey); err != nil {
				return PayloadEnvelope{}, fmt.Errorf("recipient hybrid viewing key: %w", err)
			}
			if len(r.PublicKey) > 0 && !bytes.Equal(xwing.X25519Part(r.XWingPublicKey), r.PublicKey) {
				return PayloadEnvelope{}, errors.New("a recipient's hybrid key does not belong to its classical key")
			}
			block, err = wrapHybrid(contentKey, r.XWingPublicKey)
			version = EnvelopeVersionHybrid
		} else {
			block, err = wrap(contentKey, r.PublicKey)
		}
		if err != nil {
			return PayloadEnvelope{}, err
		}
		blocks = append(blocks, block)
	}

	return PayloadEnvelope{
		Version:    version,
		Recipients: blocks,
		Nonce:      nonce,
		Ciphertext: ciphertext,
	}, nil
```

**(e) `OpenPayload`, split so `OpenPayloadXWing` can share it.** Replace the whole function with:

```go
func OpenPayload(env PayloadEnvelope, privateKey *ecdh.PrivateKey, aad []byte) (PaymentMetadata, error) {
	if err := checkFrame(env); err != nil {
		return PaymentMetadata{}, err
	}
	if privateKey == nil {
		return PaymentMetadata{}, ErrEnvelopeUnreadable
	}
	contentKey, found := openClassical(env.Recipients, privateKey)
	if !found {
		return PaymentMetadata{}, ErrEnvelopeUnreadable
	}
	return openBody(env, contentKey, aad)
}

// OpenPayloadXWing decrypts an envelope with an X-Wing seed's key.
//
// It tries the hybrid blocks first, then the classical blocks with the X25519
// key the same seed holds, because a sender that predated hybrid keys sealed to
// that half.
func OpenPayloadXWing(env PayloadEnvelope, key *xwing.PrivateKey, aad []byte) (PaymentMetadata, error) {
	if err := checkFrame(env); err != nil {
		return PaymentMetadata{}, err
	}
	if key == nil {
		return PaymentMetadata{}, ErrEnvelopeUnreadable
	}
	self := key.PublicKey()
	want := KeyID(self)
	contentKey, found := unwrapHybridMatching(env.Recipients, key, self, want, true)
	if !found {
		contentKey, found = unwrapHybridMatching(env.Recipients, key, self, want, false)
	}
	if !found {
		contentKey, found = openClassical(env.Recipients, key.X25519())
	}
	if !found {
		return PaymentMetadata{}, ErrEnvelopeUnreadable
	}
	return openBody(env, contentKey, aad)
}

// ResealPayload opens an envelope and seals its payload again, under a fresh
// content key, to the recipients' current keys. This is how an envelope written
// before hybrid keys stops being harvestable. The payload, and therefore the
// hash recorded on chain, is unchanged.
func ResealPayload(env PayloadEnvelope, key *xwing.PrivateKey, recipients []Recipient, aad []byte) (PayloadEnvelope, error) {
	payload, err := OpenPayloadXWing(env, key, aad)
	if err != nil {
		return PayloadEnvelope{}, err
	}
	return SealPayload(payload, recipients, aad)
}

// ClassicalBlocks counts the blocks that X25519 alone protects. The content
// key is only as safe as the weakest block, so a non-zero count means the
// envelope can still be recorded now and read once X25519 falls.
func (env PayloadEnvelope) ClassicalBlocks() int {
	n := 0
	for _, b := range env.Recipients {
		if b != nil && len(b.KemCiphertext) == 0 {
			n++
		}
	}
	return n
}

func checkFrame(env PayloadEnvelope) error {
	if !SupportedEnvelopeVersion(env.Version) {
		return fmt.Errorf("%w: version %d", ErrEnvelopeMalformed, env.Version)
	}
	if len(env.Nonce) != chacha20poly1305.NonceSize {
		return fmt.Errorf("%w: nonce is %d bytes", ErrEnvelopeMalformed, len(env.Nonce))
	}
	return nil
}

// openClassical tries the classical blocks, matching hints first and then all of them.
func openClassical(blocks []*RecipientBlock, priv *ecdh.PrivateKey) ([]byte, bool) {
	want := KeyID(priv.PublicKey().Bytes())
	if key, ok := unwrapMatching(blocks, priv, want, true); ok {
		return key, true
	}
	// Falls back to every block. key_id is a hint and eight bytes is not a
	// commitment, so a reader that stopped at "no block matches my
	// fingerprint" would refuse an envelope it can actually open whenever two
	// keys collided, a failure that would be blamed on the store.
	return unwrapMatching(blocks, priv, want, false)
}

func openBody(env PayloadEnvelope, contentKey, aad []byte) (PaymentMetadata, error) {
	aead, err := chacha20poly1305.New(contentKey)
	if err != nil {
		return PaymentMetadata{}, err
	}
	padded, err := aead.Open(nil, env.Nonce, env.Ciphertext, aad)
	if err != nil {
		// The content key opened a block, so the reader is entitled; the body
		// still failed. That is a tampered ciphertext or the wrong payment's
		// associated data, never a key problem.
		return PaymentMetadata{}, fmt.Errorf("%w: the content key was recovered but the body did not authenticate, so the ciphertext or the payment it names has been altered", ErrEnvelopeMalformed)
	}
	plaintext, err := unpad(padded)
	if err != nil {
		return PaymentMetadata{}, err
	}
	var payload PaymentMetadata
	if err := payload.Unmarshal(plaintext); err != nil {
		return PaymentMetadata{}, fmt.Errorf("%w: %s", ErrEnvelopeMalformed, err)
	}
	return payload, nil
}
```

Keep the existing doc comment above `OpenPayload`.

**(f) `unwrapMatching`.** Add this as the first statement inside its `for` loop, after the `nil` check:

```go
		if len(block.KemCiphertext) > 0 {
			continue // a hybrid block: X25519 alone cannot open it, by design
		}
```

**(g) The hybrid wrap.** Add these functions after `unwrap`:

```go
// wrapHybrid seals a copy of the content key to one X-Wing key.
//
// Like wrap, with the X25519 agreement replaced by X-Wing encapsulation, so
// opening the block needs both the ML-KEM-768 and the X25519 secret.
func wrapHybrid(contentKey, recipientXWing []byte) (*RecipientBlock, error) {
	shared, kemCiphertext, err := xwing.Encapsulate(recipientXWing)
	if err != nil {
		return nil, fmt.Errorf("encapsulating to the recipient's hybrid viewing key failed: %w", err)
	}
	keyID := KeyID(recipientXWing)
	wrappingKey, err := deriveHybridWrappingKey(shared, kemCiphertext, recipientXWing)
	if err != nil {
		return nil, err
	}
	aead, err := chacha20poly1305.New(wrappingKey)
	if err != nil {
		return nil, err
	}
	// A zero nonce for the same reason as wrap: the wrapping key comes from a
	// fresh encapsulation and encrypts exactly once.
	nonce := make([]byte, chacha20poly1305.NonceSize)
	return &RecipientBlock{
		KeyId:         keyID,
		KemCiphertext: kemCiphertext,
		WrappedKey:    aead.Seal(nil, nonce, contentKey, keyID),
	}, nil
}

func unwrapHybridMatching(blocks []*RecipientBlock, key *xwing.PrivateKey, self, want []byte, onlyMatching bool) ([]byte, bool) {
	for _, block := range blocks {
		if block == nil || len(block.KemCiphertext) == 0 {
			continue
		}
		if onlyMatching && subtle.ConstantTimeCompare(block.KeyId, want) != 1 {
			continue
		}
		if contentKey, err := unwrapHybrid(block, key, self); err == nil {
			return contentKey, true
		}
	}
	return nil, false
}

// unwrapHybrid derives against the reader's own X-Wing public key, never the
// block's key_id, for the reason given on unwrap.
func unwrapHybrid(block *RecipientBlock, key *xwing.PrivateKey, self []byte) ([]byte, error) {
	shared, err := key.Decapsulate(block.KemCiphertext)
	if err != nil {
		return nil, err
	}
	wrappingKey, err := deriveHybridWrappingKey(shared, block.KemCiphertext, self)
	if err != nil {
		return nil, err
	}
	aead, err := chacha20poly1305.New(wrappingKey)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, chacha20poly1305.NonceSize)
	contentKey, err := aead.Open(nil, nonce, block.WrappedKey, KeyID(self))
	if err != nil {
		return nil, err
	}
	if len(contentKey) != ContentKeyLength {
		return nil, errors.New("wrapped key is not a content key")
	}
	return contentKey, nil
}

// deriveHybridWrappingKey binds the KEM ciphertext and the recipient's whole
// X-Wing key into the derivation, as deriveWrappingKey binds both X25519 keys.
func deriveHybridWrappingKey(shared, kemCiphertext, recipientXWing []byte) ([]byte, error) {
	info := make([]byte, 0, len(kemCiphertext)+len(recipientXWing))
	info = append(info, kemCiphertext...)
	info = append(info, recipientXWing...)
	return hkdf.Key(sha256.New, shared, nil, hybridEnvelopeDomain+"\x00"+string(info), ContentKeyLength)
}
```

In `tools/payloadstore/store.go`, replace the version check in `put` (lines 343-349):

```go
	if !types.SupportedEnvelopeVersion(env.Version) {
		writeJSON(w, http.StatusBadRequest, response{
			Status: statusError,
			Detail: fmt.Sprintf("envelope version %d; this store reads versions %d and %d", env.Version, types.EnvelopeVersion, types.EnvelopeVersionHybrid),
		})
		return
	}
```

- [ ] **Step 5: Run the tests**

Run: `go test ./x/paymsg/... ./tools/payloadstore/ ./xwing/ ./x/alias/...`
Expected: PASS, including every version 1 test that was already there.

- [ ] **Step 6: Commit**

```bash
git add proto/blockchain/paymsg x/paymsg tools/payloadstore clients/sdk/src/generated docs/reference
git commit -m "paymsg: envelope version 2 wraps the content key with X-Wing for every recipient that has a hybrid key, so its detail cannot be read by breaking X25519; classical-only envelopes stay version 1, ClassicalBlocks says how many blocks remain harvestable, ResealPayload moves an old envelope over, and the store accepts both versions"
```

---

### Task 4: The cross-language hybrid vector

**Files:**
- Create: `x/paymsg/types/hybrid_vectors_test.go`
- Create: `testdata/vectors/confidentiality-hybrid.json` (written by the test, then committed)

**Interfaces:**
- Consumes: everything Task 3 produced.
- Produces: the file `testdata/vectors/confidentiality-hybrid.json`, with this shape, which Task 5 reads:

```json
{
  "note": "...",
  "payload_envelope": [{
    "name": "...", "instructing_participant": "...", "end_to_end_id": "...",
    "aad_hex": "...", "envelope_hex": "...", "version": 2, "classical_blocks": 1,
    "salt_hex": "...", "purpose_code": "...", "remittance_information": "...", "hash_hex": "...",
    "readers": [{ "role": "...", "kind": "hybrid|classical", "seed_hex": "...", "private_key_hex": "...",
                  "public_key_hex": "...", "xwing_public_key_hex": "...", "key_id_hex": "..." }],
    "non_readers": [ same shape ]
  }]
}
```

`seed_hex` and `xwing_public_key_hex` are present only for `hybrid`, and `private_key_hex` only for `classical`. `key_id_hex` is the identifier of the key the block was sealed to: over the X-Wing key for a hybrid party, over the X25519 key for a classical one.

- [ ] **Step 1: Write the generator and the reader test**

`x/paymsg/types/hybrid_vectors_test.go`:

```go
package types_test

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/x/paymsg/types"
	"yamale/blockchain/xwing"
)

// hybridVectorFile holds one recorded version 2 envelope that the Go and the
// TypeScript suites both open. Sealing is randomised, so the file is written
// once, on request, and committed:
//
//	YAMALE_WRITE_VECTORS=1 go test ./x/paymsg/types -run TestWriteHybridEnvelopeVectors
const hybridVectorFile = "../../../testdata/vectors/confidentiality-hybrid.json"

type hybridParty struct {
	Role              string `json:"role"`
	Kind              string `json:"kind"`
	SeedHex           string `json:"seed_hex,omitempty"`
	PrivateKeyHex     string `json:"private_key_hex,omitempty"`
	PublicKeyHex      string `json:"public_key_hex"`
	XWingPublicKeyHex string `json:"xwing_public_key_hex,omitempty"`
	KeyIDHex          string `json:"key_id_hex"`
}

type hybridEnvelopeVector struct {
	Name                   string        `json:"name"`
	InstructingParticipant string        `json:"instructing_participant"`
	EndToEndID             string        `json:"end_to_end_id"`
	AADHex                 string        `json:"aad_hex"`
	EnvelopeHex            string        `json:"envelope_hex"`
	Version                uint32        `json:"version"`
	ClassicalBlocks        int           `json:"classical_blocks"`
	SaltHex                string        `json:"salt_hex"`
	PurposeCode            string        `json:"purpose_code"`
	RemittanceInformation  string        `json:"remittance_information"`
	HashHex                string        `json:"hash_hex"`
	Readers                []hybridParty `json:"readers"`
	NonReaders             []hybridParty `json:"non_readers"`
}

type hybridVectors struct {
	Note      string                 `json:"note"`
	Envelopes []hybridEnvelopeVector `json:"payload_envelope"`
}

func newHybridVectorParty(t *testing.T, role string) (hybridParty, types.Recipient) {
	t.Helper()
	k, err := xwing.GenerateKey()
	require.NoError(t, err)
	return hybridParty{
		Role: role, Kind: "hybrid",
		SeedHex:           hex.EncodeToString(k.Seed()),
		PublicKeyHex:      hex.EncodeToString(xwing.X25519Part(k.PublicKey())),
		XWingPublicKeyHex: hex.EncodeToString(k.PublicKey()),
		KeyIDHex:          hex.EncodeToString(types.KeyID(k.PublicKey())),
	}, types.Recipient{PublicKey: xwing.X25519Part(k.PublicKey()), XWingPublicKey: k.PublicKey()}
}

func newClassicalVectorParty(t *testing.T, role string) (hybridParty, types.Recipient) {
	t.Helper()
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	require.NoError(t, err)
	return hybridParty{
		Role: role, Kind: "classical",
		PrivateKeyHex: hex.EncodeToString(k.Bytes()),
		PublicKeyHex:  hex.EncodeToString(k.PublicKey().Bytes()),
		KeyIDHex:      hex.EncodeToString(types.KeyID(k.PublicKey().Bytes())),
	}, types.Recipient{PublicKey: k.PublicKey().Bytes()}
}

func TestWriteHybridEnvelopeVectors(t *testing.T) {
	if os.Getenv("YAMALE_WRITE_VECTORS") != "1" {
		t.Skip("writes testdata; set YAMALE_WRITE_VECTORS=1 to regenerate on purpose")
	}
	payer, payerR := newHybridVectorParty(t, "payer")
	payee, payeeR := newHybridVectorParty(t, "payee")
	regulator, regulatorR := newClassicalVectorParty(t, "regulator")
	strangerH, _ := newHybridVectorParty(t, "stranger with a hybrid key")
	strangerC, _ := newClassicalVectorParty(t, "stranger with a classical key")

	payload := samplePayload()
	hash, err := payload.Hash()
	require.NoError(t, err)
	const participant, e2e = "yml1bankone", "E2E-HYBRID-VECTOR-1"
	aad := types.PaymentAAD(participant, e2e)
	env, err := types.SealPayload(payload, []types.Recipient{payerR, payeeR, regulatorR}, aad)
	require.NoError(t, err)
	blob, err := env.Marshal()
	require.NoError(t, err)

	out := hybridVectors{
		Note: "Written by TestWriteHybridEnvelopeVectors (x/paymsg/types). Read by x/paymsg/types and clients/sdk; regenerate deliberately or both suites go red.",
		Envelopes: []hybridEnvelopeVector{{
			Name:                   "two hybrid recipients and a classical regulator",
			InstructingParticipant: participant,
			EndToEndID:             e2e,
			AADHex:                 hex.EncodeToString(aad),
			EnvelopeHex:            hex.EncodeToString(blob),
			Version:                env.Version,
			ClassicalBlocks:        env.ClassicalBlocks(),
			SaltHex:                hex.EncodeToString(payload.Salt),
			PurposeCode:            payload.PurposeCode,
			RemittanceInformation:  payload.RemittanceInformation,
			HashHex:                hex.EncodeToString(hash),
			Readers:                []hybridParty{payer, payee, regulator},
			NonReaders:             []hybridParty{strangerH, strangerC},
		}},
	}
	encoded, err := json.MarshalIndent(out, "", "  ")
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Clean(hybridVectorFile), append(encoded, '\n'), 0o644))
}

func TestHybridEnvelopeVectorsOpenForEveryRecordedReader(t *testing.T) {
	blob, err := os.ReadFile(filepath.Clean(hybridVectorFile))
	require.NoError(t, err)
	var v hybridVectors
	require.NoError(t, json.Unmarshal(blob, &v))
	require.NotEmpty(t, v.Envelopes, "no hybrid vectors: every case below would pass vacuously")

	for _, e := range v.Envelopes {
		var env types.PayloadEnvelope
		require.NoError(t, env.Unmarshal(mustHex(t, e.EnvelopeHex)))
		require.Equal(t, e.Version, env.Version)
		require.Equal(t, e.ClassicalBlocks, env.ClassicalBlocks())
		aad := types.PaymentAAD(e.InstructingParticipant, e.EndToEndID)
		require.Equal(t, e.AADHex, hex.EncodeToString(aad))

		open := func(p hybridParty) (types.PaymentMetadata, error) {
			if p.Kind == "hybrid" {
				k, err := xwing.NewPrivateKey(mustHex(t, p.SeedHex))
				require.NoError(t, err)
				require.Equal(t, p.XWingPublicKeyHex, hex.EncodeToString(k.PublicKey()))
				require.Equal(t, p.PublicKeyHex, hex.EncodeToString(xwing.X25519Part(k.PublicKey())))
				require.Equal(t, p.KeyIDHex, hex.EncodeToString(types.KeyID(k.PublicKey())))
				return types.OpenPayloadXWing(env, k, aad)
			}
			k, err := ecdh.X25519().NewPrivateKey(mustHex(t, p.PrivateKeyHex))
			require.NoError(t, err)
			require.Equal(t, p.PublicKeyHex, hex.EncodeToString(k.PublicKey().Bytes()))
			return types.OpenPayload(env, k, aad)
		}

		require.NotEmpty(t, e.Readers)
		for _, r := range e.Readers {
			got, err := open(r)
			require.NoError(t, err, "the %s could not open the recorded envelope", r.Role)
			require.Equal(t, e.RemittanceInformation, got.RemittanceInformation)
			require.NoError(t, types.VerifyMetadata(got, mustHex(t, e.HashHex)))
		}
		require.NotEmpty(t, e.NonReaders)
		for _, r := range e.NonReaders {
			_, err := open(r)
			require.ErrorIs(t, err, types.ErrEnvelopeUnreadable, "the %s must not open this envelope", r.Role)
		}
	}
}
```

- [ ] **Step 2: Run the reader to verify it fails**

Run: `go test ./x/paymsg/types -run TestHybridEnvelopeVectors`
Expected: FAIL, because `confidentiality-hybrid.json` does not exist yet.

- [ ] **Step 3: Write the vector once**

Run: `YAMALE_WRITE_VECTORS=1 go test ./x/paymsg/types -run TestWriteHybridEnvelopeVectors -v`
Expected: PASS, and `testdata/vectors/confidentiality-hybrid.json` exists with `"version": 2` and `"classical_blocks": 1`.

- [ ] **Step 4: Run the reader**

Run: `go test ./x/paymsg/types -run "HybridEnvelopeVectors|EnvelopeVectors" -v`
Expected: PASS. The write test reports SKIP.

- [ ] **Step 5: Commit**

```bash
git add x/paymsg/types/hybrid_vectors_test.go testdata/vectors/confidentiality-hybrid.json
git commit -m "paymsg: a recorded version 2 envelope (two hybrid recipients, a classical regulator, two strangers) for the Go and TypeScript suites to open alike"
```

---

### Task 5: Version 2 in the TypeScript SDK

**Files:**
- Modify: `clients/sdk/package.json` and `clients/package-lock.json` (dependency)
- Create: `clients/sdk/src/xwing.ts`
- Create: `clients/sdk/src/xwing.test.ts`
- Modify: `clients/sdk/src/envelope.ts`
- Modify: `clients/sdk/src/envelope.test.ts`
- Modify: `clients/sdk/src/payloadstore.ts`
- Modify: `clients/sdk/src/signing.ts:607-626`
- Modify: `clients/sdk/src/index.ts:300-330`

**Interfaces:**
- Consumes: `testdata/vectors/xwing-draft.json` (Task 1), `testdata/vectors/confidentiality-hybrid.json` (Task 4), and the generated `RecipientBlock.kemCiphertext` and `MsgRegisterViewingKey.xwingPublicKey` (Tasks 2 and 3).
- Produces:
  - `xwing.ts` exports `XWING_SEED_BYTES` (32), `XWING_PUBLIC_KEY_BYTES` (1216), `XWING_CIPHERTEXT_BYTES` (1120), `newXWingSeed()`, `xwingPublicKey(seed)`, `xwingX25519Private(seed)`, `xwingX25519Part(publicKey)`, `xwingEncapsulate(publicKey)` returning `{ sharedSecret, cipherText }`, and `xwingDecapsulate(cipherText, seed)`.
  - `envelope.ts` exports:
    - `ENVELOPE_VERSION_HYBRID = 2`;
    - `type ViewingSecret = Uint8Array | HybridViewingSecret` and `interface HybridViewingSecret { xwingSeed: Uint8Array }`;
    - `EnvelopeRecipient { publicKey?: Uint8Array; xwingPublicKey?: Uint8Array }`;
    - `openPayload(envelope, secret: ViewingSecret, aad)`;
    - `classicalBlockCount(envelope)`;
    - `resealPayload(envelope, secret, recipients, aad)`;
    - `classicalPrivateKey(secret)`.
  - `payloadstore.ts` exports `newHybridViewingKey()` returning `{ xwingSeed, publicKey, xwingPublicKey }`. `PayloadStoreOptions.viewingKey` becomes a `ViewingSecret`.
  - `signing.ts`: `registerViewingKey(account, publicKey, xwingPublicKey?)`.

- [ ] **Step 1: Add the dependency**

```bash
cd clients
npm install --workspace sdk --save-exact @noble/post-quantum@0.7.1
cd ..
grep -n "post-quantum" clients/sdk/package.json
```

Expected: `"@noble/post-quantum": "0.7.1"`. It brings its own `@noble/*` 2.4.0, nested under its own `node_modules`; the SDK's 1.x copies are untouched.

- [ ] **Step 2: Write the failing tests**

`clients/sdk/src/xwing.test.ts`:

```ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { x25519 } from '@noble/curves/ed25519.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';

import {
  XWING_CIPHERTEXT_BYTES,
  XWING_PUBLIC_KEY_BYTES,
  newXWingSeed,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingPublicKey,
  xwingX25519Part,
  xwingX25519Private,
} from './xwing.ts';

const vectors = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../testdata/vectors/xwing-draft.json', import.meta.url)), 'utf8'),
) as Array<{ seed: string; eseed: string; ss: string; sk: string; pk: string; ct: string }>;

const fromHex = (h: string) => Uint8Array.from(Buffer.from(h, 'hex'));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

// The library under the SDK, held to the draft's own vectors at the pinned
// version, so an upgrade that changed the construction fails here.
test('the X-Wing library matches the draft vectors', () => {
  assert.ok(vectors.length > 0, 'no vectors');
  for (const v of vectors) {
    assert.equal(toHex(xwingPublicKey(fromHex(v.seed))), v.pk);
    const { cipherText, sharedSecret } = ml_kem768_x25519.encapsulate(fromHex(v.pk), fromHex(v.eseed));
    assert.equal(toHex(cipherText), v.ct);
    assert.equal(toHex(sharedSecret), v.ss);
    assert.equal(toHex(xwingDecapsulate(fromHex(v.ct), fromHex(v.seed))), v.ss);
  }
});

// One seed holds both halves: the X25519 private key we derive must be the one
// whose public key is the last 32 bytes of the X-Wing key, as in Go's X25519().
test('the derived X25519 key is the X25519 half of the public key', () => {
  for (const v of vectors) {
    const seed = fromHex(v.seed);
    assert.equal(toHex(x25519.getPublicKey(xwingX25519Private(seed))), toHex(xwingX25519Part(fromHex(v.pk))));
  }
});

test('a fresh seed round-trips', () => {
  const seed = newXWingSeed();
  const pk = xwingPublicKey(seed);
  assert.equal(pk.length, XWING_PUBLIC_KEY_BYTES);
  const { cipherText, sharedSecret } = xwingEncapsulate(pk);
  assert.equal(cipherText.length, XWING_CIPHERTEXT_BYTES);
  assert.equal(toHex(xwingDecapsulate(cipherText, seed)), toHex(sharedSecret));
});
```

Append to `clients/sdk/src/envelope.test.ts`. Extend its import from `./envelope.ts` with `ENVELOPE_VERSION_HYBRID`, `classicalBlockCount` and `resealPayload`, and add `import { newXWingSeed, xwingPublicKey, xwingX25519Part, xwingX25519Private } from './xwing.ts';`:

```ts
const hybridVectors = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../testdata/vectors/confidentiality-hybrid.json', import.meta.url)), 'utf8'),
) as {
  payload_envelope: Array<{
    name: string;
    instructing_participant: string;
    end_to_end_id: string;
    aad_hex: string;
    envelope_hex: string;
    version: number;
    classical_blocks: number;
    salt_hex: string;
    purpose_code: string;
    remittance_information: string;
    hash_hex: string;
    readers: Array<{ role: string; kind: 'hybrid' | 'classical'; seed_hex?: string; private_key_hex?: string; public_key_hex: string; xwing_public_key_hex?: string; key_id_hex: string }>;
    non_readers: Array<{ role: string; kind: 'hybrid' | 'classical'; seed_hex?: string; private_key_hex?: string; public_key_hex: string; xwing_public_key_hex?: string; key_id_hex: string }>;
  }>;
};

function secretOf(p: { kind: 'hybrid' | 'classical'; seed_hex?: string; private_key_hex?: string }) {
  return p.kind === 'hybrid' ? { xwingSeed: fromHex(p.seed_hex!) } : fromHex(p.private_key_hex!);
}

// The version 2 envelope Go wrote opens here for the same readers and no others.
test('the recorded hybrid envelope opens for every recorded reader', async () => {
  assert.ok(hybridVectors.payload_envelope.length > 0, 'no hybrid vectors');
  for (const v of hybridVectors.payload_envelope) {
    const envelope = decodeEnvelope(fromHex(v.envelope_hex));
    assert.equal(envelope.version, v.version);
    assert.equal(classicalBlockCount(envelope), v.classical_blocks);
    const aad = paymentAad(v.instructing_participant, v.end_to_end_id);
    assert.equal(toHex(aad), v.aad_hex);

    for (const r of v.readers) {
      if (r.kind === 'hybrid') {
        const pk = xwingPublicKey(fromHex(r.seed_hex!));
        assert.equal(toHex(pk), r.xwing_public_key_hex);
        assert.equal(toHex(keyId(pk)), r.key_id_hex);
        assert.equal(toHex(xwingX25519Part(pk)), r.public_key_hex);
      }
      const got = openPayload(envelope, secretOf(r), aad);
      assert.equal(got.remittanceInformation, v.remittance_information, r.role);
      assert.equal(await verifyMetadata(got, fromHex(v.hash_hex)), true, r.role);
    }
    for (const r of v.non_readers) {
      assert.throws(() => openPayload(envelope, secretOf(r), aad), EnvelopeUnreadableError, r.role);
    }
  }
});

function hybridRecipient() {
  const xwingSeed = newXWingSeed();
  const xwingPublic = xwingPublicKey(xwingSeed);
  return { secret: { xwingSeed }, recipient: { publicKey: xwingX25519Part(xwingPublic), xwingPublicKey: xwingPublic } };
}

test('a mixed envelope is version 2, opens for both kinds, and counts its classical block', () => {
  const payer = hybridRecipient();
  const regulator = newKey();
  const aad = paymentAad('yml1bankone', 'E2E-H1');
  const envelope = sealPayload(newPaymentMetadata('SALA', 'March salary'), [payer.recipient, { publicKey: regulator.pub }], aad);
  assert.equal(envelope.version, ENVELOPE_VERSION_HYBRID);
  assert.equal(classicalBlockCount(envelope), 1);
  assert.equal(openPayload(envelope, payer.secret, aad).remittanceInformation, 'March salary');
  assert.equal(openPayload(envelope, regulator.priv, aad).remittanceInformation, 'March salary');
});

test('the X25519 half alone cannot open a hybrid block', () => {
  const payer = hybridRecipient();
  const aad = paymentAad('yml1bankone', 'E2E-H2');
  const envelope = sealPayload(newPaymentMetadata('SALA', 'March salary'), [payer.recipient], aad);
  assert.equal(classicalBlockCount(envelope), 0);
  assert.throws(() => openPayload(envelope, xwingX25519Private(payer.secret.xwingSeed), aad), EnvelopeUnreadableError);
});

test('a classical-only envelope stays version 1 and a seed opens a block sealed to its X25519 half', () => {
  const payer = hybridRecipient();
  const aad = paymentAad('yml1bankone', 'E2E-H3');
  const envelope = sealPayload(newPaymentMetadata('SALA', 'March salary'), [{ publicKey: payer.recipient.publicKey }], aad);
  assert.equal(envelope.version, ENVELOPE_VERSION);
  assert.equal(openPayload(envelope, payer.secret, aad).remittanceInformation, 'March salary');
});

test('resealing moves an old envelope to hybrid blocks only', () => {
  const payer = hybridRecipient();
  const payee = hybridRecipient();
  const aad = paymentAad('yml1bankone', 'E2E-H4');
  const old = sealPayload(newPaymentMetadata('SALA', 'March salary'),
    [{ publicKey: payer.recipient.publicKey }, { publicKey: payee.recipient.publicKey }], aad);
  const resealed = resealPayload(old, payer.secret, [payer.recipient, payee.recipient], aad);
  assert.equal(resealed.version, ENVELOPE_VERSION_HYBRID);
  assert.equal(classicalBlockCount(resealed), 0);
  assert.equal(openPayload(resealed, payee.secret, aad).remittanceInformation, 'March salary');
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `cd clients/sdk && npm test 2>&1 | tail -20; cd ../..`
Expected: FAIL, because `./xwing.ts` does not exist and `ENVELOPE_VERSION_HYBRID`, `classicalBlockCount` and `resealPayload` are not exported.

- [ ] **Step 4: Write `xwing.ts`**

`clients/sdk/src/xwing.ts`:

```ts
/**
 * X-Wing, the hybrid KEM combining ML-KEM-768 with X25519, for the browser.
 *
 * The browser half of `xwing/xwing.go`. Both are held to the draft's own
 * vectors (testdata/vectors/xwing-draft.json), and the envelopes they build to
 * testdata/vectors/confidentiality-hybrid.json.
 *
 * The private key is a 32-byte seed. SHAKE256 expands it; its last 32 bytes are
 * an ordinary X25519 private key whose public key is the last 32 bytes of the
 * X-Wing public key, so one seed opens classical and hybrid blocks alike.
 */
import { shake256 } from '@noble/hashes/sha3.js';
import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';

export const XWING_SEED_BYTES = 32;
export const XWING_PUBLIC_KEY_BYTES = 1216;
export const XWING_CIPHERTEXT_BYTES = 1120;
const MLKEM768_PUBLIC_KEY_BYTES = 1184;

export function newXWingSeed(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(XWING_SEED_BYTES));
}

export function xwingPublicKey(seed: Uint8Array): Uint8Array {
  if (seed.length !== XWING_SEED_BYTES) throw new Error(`an X-Wing seed is ${XWING_SEED_BYTES} bytes, got ${seed.length}`);
  return ml_kem768_x25519.getPublicKey(seed);
}

/** The X25519 private key inside a seed (bytes 64..96 of SHAKE256(seed, 96)). */
export function xwingX25519Private(seed: Uint8Array): Uint8Array {
  if (seed.length !== XWING_SEED_BYTES) throw new Error(`an X-Wing seed is ${XWING_SEED_BYTES} bytes, got ${seed.length}`);
  return shake256(seed, { dkLen: 96 }).slice(64, 96);
}

/** The X25519 half of an X-Wing public key. */
export function xwingX25519Part(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  return publicKey.slice(MLKEM768_PUBLIC_KEY_BYTES);
}

export function xwingEncapsulate(publicKey: Uint8Array): { sharedSecret: Uint8Array; cipherText: Uint8Array } {
  if (publicKey.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`an X-Wing public key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  const { sharedSecret, cipherText } = ml_kem768_x25519.encapsulate(publicKey);
  return { sharedSecret, cipherText };
}

export function xwingDecapsulate(cipherText: Uint8Array, seed: Uint8Array): Uint8Array {
  if (cipherText.length !== XWING_CIPHERTEXT_BYTES) {
    throw new Error(`an X-Wing ciphertext is ${XWING_CIPHERTEXT_BYTES} bytes, got ${cipherText.length}`);
  }
  return ml_kem768_x25519.decapsulate(cipherText, seed);
}
```

If `tsc` reports that `getPublicKey` does not exist on `ml_kem768_x25519`, use `ml_kem768_x25519.keygen(seed).publicKey` instead; the test in Step 2 checks the result either way.

- [ ] **Step 5: Implement version 2 in `envelope.ts`**

**(a) Imports and constants.** Add `import { xwingDecapsulate, xwingEncapsulate, xwingPublicKey, xwingX25519Part, xwingX25519Private, XWING_PUBLIC_KEY_BYTES, XWING_SEED_BYTES } from './xwing.ts';`. After `ENVELOPE_VERSION`, add:

```ts
/**
 * Written when at least one recipient has an X-Wing key; those blocks are
 * hybrid. An envelope sealed to classical keys only stays version 1, so
 * readers that predate this keep working for it. Matches Go's
 * EnvelopeVersionHybrid.
 */
export const ENVELOPE_VERSION_HYBRID = 2;

/** Labels the wrapping-key derivation of hybrid blocks (Go: hybridEnvelopeDomain). */
const HYBRID_ENVELOPE_DOMAIN = 'yamale/paymsg/payload-envelope/v2';

/** A viewing secret: a 32-byte X25519 private key, or an X-Wing seed that holds one. */
export interface HybridViewingSecret {
  xwingSeed: Uint8Array;
}
export type ViewingSecret = Uint8Array | HybridViewingSecret;

/** The X25519 private key a secret holds: itself, or the one inside the seed. */
export function classicalPrivateKey(secret: ViewingSecret): Uint8Array {
  if (secret instanceof Uint8Array) {
    if (secret.length !== VIEWING_KEY_BYTES) throw new EnvelopeUnreadableError('that is not an X25519 private key');
    return secret;
  }
  if (secret.xwingSeed.length !== XWING_SEED_BYTES) throw new EnvelopeUnreadableError('that is not an X-Wing seed');
  return xwingX25519Private(secret.xwingSeed);
}
```

**(b) The hybrid wrap.** Add after `unwrap`:

```ts
function deriveHybridWrappingKey(shared: Uint8Array, kemCiphertext: Uint8Array, recipientXWing: Uint8Array): Uint8Array {
  const info = concat(encoder.encode(HYBRID_ENVELOPE_DOMAIN), new Uint8Array([0]), kemCiphertext, recipientXWing);
  return hkdf(sha256, shared, undefined, info, CONTENT_KEY_BYTES);
}

function wrapHybrid(secret: Uint8Array, recipientXWing: Uint8Array): RecipientBlock {
  if (recipientXWing.length !== XWING_PUBLIC_KEY_BYTES) {
    throw new Error(`a hybrid viewing key is ${XWING_PUBLIC_KEY_BYTES} bytes, got ${recipientXWing.length}`);
  }
  const { sharedSecret, cipherText } = xwingEncapsulate(recipientXWing);
  const id = keyId(recipientXWing);
  const aead = chacha20poly1305(deriveHybridWrappingKey(sharedSecret, cipherText, recipientXWing), new Uint8Array(NONCE_BYTES), id);
  return { keyId: id, ephemeralPublicKey: new Uint8Array(0), wrappedKey: aead.encrypt(secret), kemCiphertext: cipherText };
}

function unwrapHybrid(block: RecipientBlock, seed: Uint8Array, self: Uint8Array): Uint8Array {
  const shared = xwingDecapsulate(block.kemCiphertext, seed);
  const aead = chacha20poly1305(deriveHybridWrappingKey(shared, block.kemCiphertext, self), new Uint8Array(NONCE_BYTES), keyId(self));
  const secret = aead.decrypt(block.wrappedKey);
  if (secret.length !== CONTENT_KEY_BYTES) throw new Error('wrapped key is not a content key');
  return secret;
}
```

In the existing `wrap`, change its return to `{ keyId: id, ephemeralPublicKey: ephemeralPublic, wrappedKey: aead.encrypt(secret), kemCiphertext: new Uint8Array(0) }`.

**(c) Recipients and sealing.** Replace `EnvelopeRecipient` and the recipient mapping in `sealPayload`:

```ts
/** One party entitled to read a payload, as published in x/alias. */
export interface EnvelopeRecipient {
  /** 32 bytes of X25519. */
  publicKey?: Uint8Array;
  /** 1,216 bytes of X-Wing; used instead of publicKey when present. */
  xwingPublicKey?: Uint8Array;
}
```

Inside `sealPayload`, replace the returned object with:

```ts
  let version = ENVELOPE_VERSION;
  const blocks = recipients.map((r) => {
    if (r.xwingPublicKey && r.xwingPublicKey.length > 0) {
      if (r.publicKey && r.publicKey.length > 0 && !bytesEqual(xwingX25519Part(r.xwingPublicKey), r.publicKey)) {
        throw new Error("a recipient's hybrid key does not belong to its classical key");
      }
      version = ENVELOPE_VERSION_HYBRID;
      return wrapHybrid(contentKey, r.xwingPublicKey);
    }
    if (!r.publicKey) throw new Error('a recipient has no viewing key');
    return wrap(contentKey, r.publicKey);
  });

  return { version, recipients: blocks, nonce, ciphertext };
```

**(d) Opening.** Replace `openPayload` with:

```ts
export function openPayload(envelope: PayloadEnvelope, secret: ViewingSecret, aad: Uint8Array): PaymentMetadataPayload {
  if (envelope.version !== ENVELOPE_VERSION && envelope.version !== ENVELOPE_VERSION_HYBRID) {
    throw new EnvelopeMalformedError(`envelope version ${envelope.version}`);
  }
  if (envelope.nonce.length !== NONCE_BYTES) {
    throw new EnvelopeMalformedError(`nonce is ${envelope.nonce.length} bytes`);
  }
  const contentKey = recoverContentKey(envelope.recipients, secret);
  if (contentKey === undefined) {
    throw new EnvelopeUnreadableError('no recipient block in this envelope opens with the key provided');
  }

  let padded: Uint8Array;
  try {
    padded = chacha20poly1305(contentKey, envelope.nonce, aad).decrypt(envelope.ciphertext);
  } catch {
    // The content key opened a block, so the reader is entitled; the body still
    // failed. That is a tampered ciphertext or the wrong payment's associated
    // data, never a key problem.
    throw new EnvelopeMalformedError(
      'the content key was recovered but the body did not authenticate, so the ciphertext or the payment it names has been altered',
    );
  }
  const decoded = PaymentMetadata.decode(unpad(padded));
  return {
    salt: Uint8Array.from(decoded.salt),
    purposeCode: decoded.purposeCode,
    remittanceInformation: decoded.remittanceInformation,
  };
}

/**
 * Hybrid blocks first (hint-matching, then all), then classical blocks with the
 * X25519 key the secret holds (hint-matching, then all) — the same order as
 * Go's OpenPayloadXWing. A hybrid block is never offered to X25519 alone.
 */
function recoverContentKey(blocks: RecipientBlock[], secret: ViewingSecret): Uint8Array | undefined {
  const isHybrid = (b: RecipientBlock) => b.kemCiphertext.length > 0;
  const passes: Array<[(b: RecipientBlock) => boolean, (b: RecipientBlock) => Uint8Array]> = [];
  if (!(secret instanceof Uint8Array)) {
    const self = xwingPublicKey(secret.xwingSeed);
    const id = keyId(self);
    const open = (b: RecipientBlock) => unwrapHybrid(b, secret.xwingSeed, self);
    passes.push([(b) => isHybrid(b) && bytesEqual(b.keyId, id), open], [isHybrid, open]);
  }
  const classical = classicalPrivateKey(secret);
  const classicalSelf = x25519.getPublicKey(classical);
  const classicalId = keyId(classicalSelf);
  const openClassical = (b: RecipientBlock) => unwrap(b, classical, classicalSelf);
  passes.push(
    [(b) => !isHybrid(b) && bytesEqual(b.keyId, classicalId), openClassical],
    [(b) => !isHybrid(b), openClassical],
  );
  for (const [eligible, open] of passes) {
    for (const block of blocks) {
      if (!eligible(block)) continue;
      try {
        return open(block);
      } catch {
        // A block that does not open is a block for somebody else.
      }
    }
  }
  return undefined;
}

/** How many blocks X25519 alone protects; non-zero means the envelope is still harvestable. */
export function classicalBlockCount(envelope: PayloadEnvelope): number {
  return envelope.recipients.filter((b) => b.kemCiphertext.length === 0).length;
}

/**
 * Opens an envelope and seals its payload again, under a fresh content key, to
 * the recipients' current keys. The on-chain hash is unchanged. Go: ResealPayload.
 */
export function resealPayload(
  envelope: PayloadEnvelope,
  secret: ViewingSecret,
  recipients: EnvelopeRecipient[],
  aad: Uint8Array,
): PayloadEnvelope {
  return sealPayload(openPayload(envelope, secret, aad), recipients, aad);
}
```

**(e) The challenge primitive.** In `openRecipientBlock`, keep the X25519-only behaviour: the payload store's challenge is sealed to the classical half, which a hybrid holder opens through `classicalPrivateKey`. Change only its parameter type and first lines:

```ts
export function openRecipientBlock(block: RecipientBlock, secret: ViewingSecret): Uint8Array {
  const privateKey = classicalPrivateKey(secret);
  try {
    return unwrap(block, privateKey, x25519.getPublicKey(privateKey));
  } catch {
    throw new EnvelopeUnreadableError('this block does not open with the key provided');
  }
}
```

- [ ] **Step 6: Update the store client, registration and exports**

In `payloadstore.ts`:
- import `type ViewingSecret` from `./envelope.ts`, and `newXWingSeed`, `xwingPublicKey` and `xwingX25519Part` from `./xwing.ts`;
- change `viewingKey: Uint8Array` to `viewingKey: ViewingSecret` in both `PayloadStoreOptions` (with the doc comment "The private viewing secret: an X25519 key, or `{ xwingSeed }` for a hybrid key") and the class field;
- in `authorise`, add `kemCiphertext: new Uint8Array(0),` to the `RecipientBlock` literal;
- append:

```ts
/**
 * Generates a hybrid viewing key: one 32-byte X-Wing seed, and both public
 * halves to publish with MsgRegisterViewingKey. Keep the seed; it opens
 * classical and hybrid blocks alike.
 */
export function newHybridViewingKey(): { xwingSeed: Uint8Array; publicKey: Uint8Array; xwingPublicKey: Uint8Array } {
  const xwingSeed = newXWingSeed();
  const xwingPublic = xwingPublicKey(xwingSeed);
  return { xwingSeed, publicKey: xwingX25519Part(xwingPublic), xwingPublicKey: xwingPublic };
}
```

In `signing.ts`, replace `registerViewingKey` (keep its doc comment, and add a sentence: "Pass the X-Wing key too, from newHybridViewingKey, to have payment detail sealed post-quantum."):

```ts
export function registerViewingKey(account: string, publicKey: Uint8Array, xwingPublicKey?: Uint8Array): EncodeObject {
  if (publicKey.length !== 32) {
    throw new Error(
      `a viewing key is 32 bytes of X25519, got ${publicKey.length}; a shorter value seals envelopes that open for nobody`,
    );
  }
  if (xwingPublicKey !== undefined) {
    if (xwingPublicKey.length !== 1216) {
      throw new Error(`a hybrid viewing key is 1,216 bytes of X-Wing, got ${xwingPublicKey.length}`);
    }
    const tail = xwingPublicKey.slice(1184);
    if (tail.some((b, i) => b !== publicKey[i])) {
      throw new Error('the X25519 half of the hybrid key must be the classical key registered with it');
    }
  }
  return {
    typeUrl: '/blockchain.alias.v1.MsgRegisterViewingKey',
    value: { account, publicKey, xwingPublicKey: xwingPublicKey ?? new Uint8Array(0) },
  };
}
```

In `index.ts`:
- extend the `./envelope.ts` export list with `ENVELOPE_VERSION_HYBRID`, `classicalBlockCount`, `classicalPrivateKey`, `resealPayload`, `type HybridViewingSecret` and `type ViewingSecret`;
- extend the `./payloadstore.ts` list with `newHybridViewingKey`;
- add `export { newXWingSeed, xwingPublicKey, xwingX25519Part } from './xwing.ts';`.

- [ ] **Step 7: Typecheck and run every suite that uses the SDK**

```bash
cd clients/sdk && npm run typecheck && npm test 2>&1 | tail -5; cd ../..
cd clients/explorer && npx tsc --noEmit; cd ../..
cd clients/app && npm run typecheck 2>/dev/null || npx tsc --noEmit; cd ../..
cd clients/wallet && npx tsc --noEmit; cd ../..
```

Expected: typecheck clean, SDK tests all pass (243 before this plan, plus the new ones), the other apps typecheck. A `RecipientBlock` literal anywhere without `kemCiphertext` is a type error; add `kemCiphertext: new Uint8Array(0)` to it.

- [ ] **Step 8: Commit**

```bash
git add clients/sdk clients/package-lock.json
git commit -m "sdk: X-Wing on @noble/post-quantum 0.7.1 and envelope version 2 - a viewing secret may be an X-Wing seed that opens hybrid and classical blocks alike, sealing chooses per recipient, registration carries both halves, and the Go-written hybrid vector opens here for the same readers"
```

---

### Task 6: Explorer wording, documentation and the record

**Files:**
- Modify: `clients/explorer/src/feed.ts:191-197`
- Modify: `docs/scope/confidentiality.md` (after the "Who holds a viewing key" section)
- Modify: `docs/scope/gaps.md` (the table under "Merged, but not yet running")
- Modify: `docs/superpowers/specs/2026-12-03-post-quantum-design.md` (step 2)

- [ ] **Step 1: The explorer says when a key is post-quantum**

Replace the `MsgRegisterViewingKey` entry's `summary` in `feed.ts`:

```ts
    summary: m.xwingPublicKey && m.xwingPublicKey.length > 0
      ? `${who(m.account)} published a post-quantum viewing key, so payment detail addressed to them is sealed against future quantum decryption`
      : `${who(m.account)} published a viewing key, so payment detail addressed to them can be encrypted`,
```

Run: `cd clients/explorer && npx tsc --noEmit && npm test 2>&1 | tail -3; cd ../..`
Expected: clean, and tests pass.

- [ ] **Step 2: Document it**

In `docs/scope/confidentiality.md`, insert before `## What this does not fix`:

```markdown
## Post-quantum viewing keys (built 2026-12, ships with the x/emailpay upgrade)

A payload is kept for years, so a payload sealed with X25519 alone can be
recorded now and read once a quantum computer exists. The fix keeps the
envelope's construction and changes only the per-recipient key agreement:

- **One secret, two halves.** A holder keeps one 32-byte X-Wing seed. It
  registers the seed's X25519 half as before (`public_key`) and the whole X-Wing
  key (ML-KEM-768 then X25519, 1,216 bytes) as `xwing_public_key`. x/alias
  refuses a hybrid key whose X25519 half is not the classical key.
- **Envelope version 2.** A recipient with a hybrid key gets a block wrapped by
  X-Wing encapsulation, so reading it means breaking both ML-KEM-768 and X25519.
  A recipient without one gets the version 1 block. An envelope with no hybrid
  recipient is still written as version 1, so older readers keep working.
- **The weakest block decides.** The content key is in every block, so an
  envelope is post-quantum only when every block is hybrid.
  `ClassicalBlocks()` (`classicalBlockCount` in TypeScript) counts the rest. The
  regulator and the auditors should register hybrid keys first, because they
  are on every envelope.
- **Old envelopes** stay version 1 and readable. `ResealPayload` (Go) or
  `resealPayload` (TypeScript) opens one and seals it again to current keys,
  and the store accepts the result as a replacement under the same payment.
  This is offered, not forced.

Both languages are held to the draft's X-Wing vectors
(`testdata/vectors/xwing-draft.json`) and to one recorded mixed envelope
(`testdata/vectors/confidentiality-hybrid.json`). The design is
`docs/superpowers/specs/2026-12-03-post-quantum-design.md`, step 2.
```

In `docs/scope/gaps.md`, add this row at the end of the table under `## Merged, but not yet running`:

```markdown
| Post-quantum viewing keys and envelope version 2 | `x/alias` `xwing_public_key`, X-Wing (`xwing/`), envelope version 2 in Go and the SDK, store accepts both versions | built and tested 2026-12; **not in any upgrade**: it ships in the same coordinated upgrade as `x/emailpay`, by the owner's decision of 2026-12-04, so validators upgrade once |
```

In the spec, append to the end of `### Step 2: payment details`:

```markdown

**Built 2026-12 (plan `docs/superpowers/plans/2026-12-04-hybrid-viewing-keys.md`).**

- **The two halves come from one seed.** The X-Wing key's X25519 half must equal
  `public_key`, so a holder keeps one 32-byte seed rather than two keys.
- **Chain upgrade.** Not proposed yet: it waits for x/emailpay, so validators
  upgrade once.
- **Envelopes.** They are off chain and are written as version 2 by any build of
  the SDK from now on, but only for recipients that have registered a hybrid
  key, which needs the upgrade.
```

- [ ] **Step 3: Run everything once more**

```bash
go test ./xwing/ ./x/alias/... ./x/paymsg/... ./tools/payloadstore/
cd clients/sdk && npm test 2>&1 | tail -3; cd ../..
```

Expected: PASS everywhere.

- [ ] **Step 4: Commit**

```bash
git add clients/explorer/src/feed.ts docs/scope/confidentiality.md docs/scope/gaps.md docs/superpowers/specs/2026-12-03-post-quantum-design.md
git commit -m "docs: post-quantum viewing keys and envelope version 2 - how one seed serves both halves, why the weakest block decides, and that the chain side waits for the x/emailpay upgrade; the explorer names a post-quantum key"
```

- [ ] **Step 5: Scan, then push**

```bash
git log origin/main..HEAD --oneline
git diff origin/main..HEAD | grep -nE '^\+.*\b([0-9]{1,3}\.){3}[0-9]{1,3}\b' | grep -v '127\.0\.0\.1\|0\.0\.0\.0' || echo "no IP addresses"
git diff --stat origin/main..HEAD | tail -1
git push origin main
```

Expected: six commits, no IP addresses other than loopback, no file over 50 MB. The private keys in `confidentiality-hybrid.json` are test vectors made for the file and are meant to be public, as in the existing `confidentiality.json`.
