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
