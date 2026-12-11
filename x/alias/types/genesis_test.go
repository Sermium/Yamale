package types_test

import (
	"bytes"
	"testing"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	"yamale/blockchain/x/alias/types"
	"yamale/blockchain/xwing"
)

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
