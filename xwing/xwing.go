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
const label = `\.//^\`

// probe is a fixed private key used only by ValidatePublicKey: X25519 against
// it fails exactly when the shared point is all zero, which is every low-order
// point. Its value matters to nothing else.
var probe = func() *ecdh.PrivateKey {
	k, err := ecdh.X25519().NewPrivateKey(bytes.Repeat([]byte{0x2a}, 32))
	if err != nil {
		panic(err)
	}
	return k
}()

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
// The one exception is an X25519 ephemeral ct_X that is a low-order point,
// which is an error; that depends only on the public ct_X, never on the key.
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
// to read what was sealed. It is a consensus check, so it must refuse every key
// Encapsulate would later fail on: a wrong length, an ML-KEM half with an
// out-of-range coefficient, and an X25519 half that is a low-order point.
func ValidatePublicKey(publicKey []byte) error {
	if len(publicKey) != PublicKeySize {
		return fmt.Errorf("an X-Wing public key is %d bytes, got %d", PublicKeySize, len(publicKey))
	}
	// FIPS 203's encapsulation key check: every coefficient below q.
	if _, err := mlkem.NewEncapsulationKey768(publicKey[:mlkem.EncapsulationKeySize768]); err != nil {
		return fmt.Errorf("the ML-KEM-768 half is not a valid encapsulation key: %w", err)
	}
	pkX, err := ecdh.X25519().NewPublicKey(publicKey[mlkem.EncapsulationKeySize768:])
	if err != nil {
		return fmt.Errorf("the X25519 half is not a public key: %w", err)
	}
	// X25519 against any low-order point (zero, u=1, u=p-1, the order-8 points,
	// and their non-canonical encodings) yields an all-zero secret, which
	// crypto/ecdh refuses. A key like that parses but nobody can ever seal to it.
	if _, err := probe.ECDH(pkX); err != nil {
		return fmt.Errorf("the X25519 half is a low-order point, which nobody can seal to: %w", err)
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
	h.Write([]byte(label))
	return h.Sum(nil)
}
