package types_test

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/x/alias/types"
)

// The vector was written by the SDK (clients/sdk/src/pqchain.test.ts): the
// MsgBindPQKeys it encodes decodes here and its binding passes the same
// verification the handler runs.
func TestTheSDKsBindMessageDecodesAndVerifies(t *testing.T) {
	raw, err := os.ReadFile("../../../testdata/vectors/pq-bind-message.json")
	require.NoError(t, err)
	var v struct {
		Address  string `json:"address"`
		TypeURL  string `json:"type_url"`
		ValueHex string `json:"value_hex"`
	}
	require.NoError(t, json.Unmarshal(raw, &v))
	require.Equal(t, "/blockchain.alias.v1.MsgBindPQKeys", v.TypeURL)
	bz, err := hex.DecodeString(v.ValueHex)
	require.NoError(t, err)
	var msg types.MsgBindPQKeys
	require.NoError(t, msg.Unmarshal(bz))
	require.Equal(t, v.Address, msg.Signer)
	require.NoError(t, pqsig.VerifyBinding(msg.Binding(), msg.Signer))
}
