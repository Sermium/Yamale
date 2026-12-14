package pqsig_test

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
)

// The request vectors were written by the SDK (clients/sdk/src/pqsign.test.ts):
// a signature made there verifies here under its own context and under no other.
type requestVector struct {
	SeedHex             string `json:"seed_hex"`
	MLDSA65PublicKeyHex string `json:"mldsa65_public_key_hex"`
	Context             string `json:"context"`
	MessageHex          string `json:"message_hex"`
	SignatureHex        string `json:"signature_hex"`
}

func TestTheSDKsRequestSignaturesVerifyUnderTheirContextOnly(t *testing.T) {
	raw, err := os.ReadFile("../testdata/vectors/pq-requests.json")
	require.NoError(t, err)
	var file struct {
		Requests []requestVector `json:"requests"`
	}
	require.NoError(t, json.Unmarshal(raw, &file))
	require.Len(t, file.Requests, 2)
	seen := map[string]bool{}
	for _, v := range file.Requests {
		_, pub, _ := pqsigtest.Keys(unhex(t, v.SeedHex))
		require.Equal(t, v.MLDSA65PublicKeyHex, hex.EncodeToString(pub.Bytes()))
		msg, sig := unhex(t, v.MessageHex), unhex(t, v.SignatureHex)
		other := pqsig.CustodianContext
		if v.Context == pqsig.CustodianContext {
			other = pqsig.RequestContext
		}
		require.Contains(t, []string{pqsig.RequestContext, pqsig.CustodianContext}, v.Context)
		seen[v.Context] = true
		require.NoError(t, pqsig.VerifyMLDSA65(pub.Bytes(), msg, v.Context, sig))
		require.ErrorIs(t, pqsig.VerifyMLDSA65(pub.Bytes(), msg, other, sig), pqsig.ErrBadSignature)
	}
	require.Len(t, seen, 2)
}
