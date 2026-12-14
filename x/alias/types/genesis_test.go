package types_test

import (
	"bytes"
	"testing"

	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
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

// pqRecord is a stored binding of seed's keys to name's address.
func pqRecord(name string, seed byte, height int64) types.PQBinding {
	b := pqsigtest.SignBinding(secp256k1.GenPrivKeyFromSecret([]byte(name)), bytes.Repeat([]byte{seed}, 32))
	return types.PQBinding{
		Address:            b.Address,
		Secp256k1PublicKey: b.Secp256k1Key,
		XwingPublicKey:     b.XWingKey,
		Mldsa65PublicKey:   b.MLDSA65Key,
		Secp256k1Signature: b.Secp256k1Sig,
		Mldsa65Signature:   b.MLDSA65Sig,
		BoundHeight:        height,
	}
}

func TestGenesisAcceptsVerifiedPQBindings(t *testing.T) {
	gs := types.DefaultGenesis()
	require.NotNil(t, gs.PqBindings, "the default genesis has no binding list, so an export of nothing would not match it")
	gs.PqBindings = []types.PQBinding{pqRecord("alice", 1, 10), pqRecord("bob", 2, 11)}
	require.NoError(t, gs.Validate())
}

// Nothing re-examines a record seeded at height zero, so a binding the handler
// would have refused must be refused here too.
func TestGenesisRefusesAPQBindingThatDoesNotVerify(t *testing.T) {
	cases := map[string]func(b *types.PQBinding){
		"tampered ML-DSA-65 signature": func(b *types.PQBinding) { b.Mldsa65Signature[10] ^= 0x01 },
		"tampered secp256k1 signature": func(b *types.PQBinding) { b.Secp256k1Signature[10] ^= 0x01 },
		"tampered X-Wing key":          func(b *types.PQBinding) { b.XwingPublicKey[10] ^= 0x01 },
		"address of another account":   func(b *types.PQBinding) { b.Address = pqRecord("bob", 2, 0).Address },
		"short ML-DSA-65 key":          func(b *types.PQBinding) { b.Mldsa65PublicKey = b.Mldsa65PublicKey[:pqsig.MLDSA65PublicKeySize-1] },
	}
	for name, tamper := range cases {
		t.Run(name, func(t *testing.T) {
			b := pqRecord("alice", 1, 10)
			tamper(&b)
			gs := types.DefaultGenesis()
			gs.PqBindings = []types.PQBinding{b}
			require.ErrorContains(t, gs.Validate(), "post-quantum binding")
		})
	}
}

func TestGenesisRefusesTwoPQBindingsForOneAddress(t *testing.T) {
	gs := types.DefaultGenesis()
	// Two valid bindings of the same address, to different keys: each verifies
	// alone, and only one of them can be the address's.
	gs.PqBindings = []types.PQBinding{pqRecord("alice", 1, 10), pqRecord("alice", 2, 11)}
	require.ErrorContains(t, gs.Validate(), "two post-quantum bindings")

	// The same record twice is refused as well.
	gs.PqBindings = []types.PQBinding{pqRecord("alice", 1, 10), pqRecord("alice", 1, 10)}
	require.ErrorContains(t, gs.Validate(), "two post-quantum bindings")
}
