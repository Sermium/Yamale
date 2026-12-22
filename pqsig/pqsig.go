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
	TxContext        = "yamale/tx/v1"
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
