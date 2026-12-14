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
