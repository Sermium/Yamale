package types_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/x/alias/types"
)

func TestSplitPQTxSignaturesOnBytesNobodyBuilt(t *testing.T) {
	body, sigs, err := types.SplitPQTxSignatures(nil)
	require.NoError(t, err)
	require.Empty(t, body)
	require.Nil(t, sigs)

	for name, raw := range map[string][]byte{
		"a tag cut short":          {0x80},
		"a length past the end":    {0x0a, 0x7f, 0x01},
		"an extension not an Any":  {0xfa, 0x3f, 0x02, 0x0a, 0x7f},
		"a group that never closes": {0x0b, 0x08, 0x01},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := types.SplitPQTxSignatures(raw)
			require.Error(t, err)
		})
	}
}

func FuzzSplitPQTxSignatures(f *testing.F) {
	f.Add([]byte{0x0a, 0x01, 0x00, 0xfa, 0x3f, 0x00})
	f.Fuzz(func(t *testing.T, raw []byte) {
		body, sigs, err := types.SplitPQTxSignatures(raw)
		if err != nil {
			return
		}
		require.Equal(t, raw[:len(body)], body, "the signed body is always the start of what was sent")
		if sigs == nil {
			require.Len(t, body, len(raw))
		}
	})
}
