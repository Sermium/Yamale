//go:build settlement

package app

import (
	"testing"

	"github.com/stretchr/testify/require"

	stablecointypes "yamale/blockchain/x/stablecoin/types"
)

// The settlement profile gates which denominations may pay a fee. Without it a
// chain that has no native token accepts a fee in any denom a sender cares to
// invent, and block space is free.
func TestTheFeeDenomGateIsWiredIntoThisProfile(t *testing.T) {
	app := &App{}
	require.Len(t, app.profileAnteFeeDecorators(), 1)
}

// makeFeePayable approves an issuer for the denomination raw offers its fee in,
// which is what makes a fee payable on a chain with no native token. It first
// checks that the whole ante chain refuses raw without one, so the gate is
// tested on a real transaction here and not only counted as above.
func (w *pqWorld) makeFeePayable(raw []byte, denom string) {
	w.t.Helper()
	_, err := w.runBytes(w.ctx, raw, false)
	require.ErrorIs(w.t, err, stablecointypes.ErrFeeDenomNotIssued)
	require.ErrorContains(w.t, err, denom)
	require.NoError(w.t, w.app.StablecoinKeeper.ApprovedIssuer.Set(w.ctx, denom,
		stablecointypes.ApprovedIssuer{Denom: denom, Issuer: w.somebody()}))
}

// And x/builderfee contributes nothing, because it is not in this build. The
// two mechanisms cannot both run: the builder's share is taken from the fee
// collector before the sweep, which would leave the operating treasury short by
// an amount nothing in the treasury records.
func TestTheBuilderFeeSplitIsAbsentFromThisProfile(t *testing.T) {
	app := &App{}
	require.Empty(t, app.builderfeePostDecorators())

	handler, err := newPostHandler(app)
	require.NoError(t, err)
	require.Nil(t, handler, "an empty decorator chain should be no post handler at all")
}
