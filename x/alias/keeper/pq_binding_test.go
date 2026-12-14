package keeper_test

import (
	"bytes"
	"strings"
	"testing"

	"cosmossdk.io/core/address"
	"cosmossdk.io/log"
	storetypes "cosmossdk.io/store/types"
	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	"github.com/cosmos/cosmos-sdk/types/query"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
	"yamale/blockchain/testutil/integration"
	"yamale/blockchain/x/alias/keeper"
	module "yamale/blockchain/x/alias/module"
	"yamale/blockchain/x/alias/types"
)

// pqFixture is the alias keeper with the chain's own address prefix.
//
// The other fixtures in this package use whatever prefix the SDK config holds
// in a test binary, which is cosmos. A binding cannot: pqsig checks that the
// secp256k1 key hashes to the address in the chain's prefix, yml, so a binding
// made for a cosmos1 address does not verify anywhere — which is the right
// answer, and not one these tests could get past.
type pqFixture struct {
	env       *integration.Env
	k         keeper.Keeper
	ms        types.MsgServer
	qs        types.QueryServer
	cdc       address.Codec
	authority string
}

func setupPQ(t *testing.T) pqFixture {
	t.Helper()
	env := integration.New(t, types.ModuleName, module.AppModule{})
	cdc := addresscodec.NewBech32Codec("yml")
	authority, err := cdc.BytesToString(env.Authority)
	require.NoError(t, err)
	k := keeper.NewKeeper(env.Codec, cdc, env.StoreService, log.NewNopLogger(), authority, nil, nil, nil)
	require.NoError(t, k.InitGenesis(env.Ctx, *types.DefaultGenesis()))
	return pqFixture{env: env, k: k, ms: keeper.NewMsgServerImpl(k), qs: keeper.NewQueryServerImpl(k), cdc: cdc, authority: authority}
}

// account is a deterministic secp256k1 key, so a failing test names the same
// address every run.
func account(name string) *secp256k1.PrivKey {
	return secp256k1.GenPrivKeyFromSecret([]byte(name))
}

// seed is a 32-byte post-quantum seed, distinct per byte value.
func seed(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

// bindMsg is the transaction an app sends for b.
func bindMsg(b pqsig.Binding) *types.MsgBindPQKeys {
	return &types.MsgBindPQKeys{
		Signer:             b.Address,
		Secp256k1PublicKey: b.Secp256k1Key,
		XwingPublicKey:     b.XWingKey,
		Mldsa65PublicKey:   b.MLDSA65Key,
		Secp256k1Signature: b.Secp256k1Sig,
		Mldsa65Signature:   b.MLDSA65Sig,
	}
}

// fresh gives a context with its own event manager and an unlimited gas meter
// at the given height, so a test sees only the events and gas of its own call.
func (f pqFixture) fresh(height int64) sdk.Context {
	return f.env.WithHeight(height).
		WithEventManager(sdk.NewEventManager()).
		WithGasMeter(storetypes.NewInfiniteGasMeter())
}

// eventAttrs returns the attributes of the only event of the given type, and
// fails if there is not exactly one.
func eventAttrs(t *testing.T, ctx sdk.Context, kind string) map[string]string {
	t.Helper()
	var found []sdk.Event
	for _, e := range ctx.EventManager().Events() {
		if e.Type == kind {
			found = append(found, e)
		}
	}
	require.Len(t, found, 1, "expected exactly one %s event", kind)
	attrs := map[string]string{}
	for _, a := range found[0].Attributes {
		attrs[a.Key] = a.Value
	}
	return attrs
}

func countEvents(ctx sdk.Context, kind string) int {
	n := 0
	for _, e := range ctx.EventManager().Events() {
		if e.Type == kind {
			n++
		}
	}
	return n
}

func TestBindPQKeysStoresTheBindingAtTheBlockHeight(t *testing.T) {
	f := setupPQ(t)
	b := pqsigtest.SignBinding(account("alice"), seed(1))
	ctx := f.fresh(42)

	res, err := f.ms.BindPQKeys(ctx, bindMsg(b))
	require.NoError(t, err)
	require.False(t, res.AlreadyBound, "a first bind wrote nothing")

	got, err := f.k.PQBindings.Get(ctx, b.Address)
	require.NoError(t, err)
	require.Equal(t, types.PQBinding{
		Address:            b.Address,
		Secp256k1PublicKey: b.Secp256k1Key,
		XwingPublicKey:     b.XWingKey,
		Mldsa65PublicKey:   b.MLDSA65Key,
		Secp256k1Signature: b.Secp256k1Sig,
		Mldsa65Signature:   b.MLDSA65Sig,
		BoundHeight:        42,
	}, got)

	attrs := eventAttrs(t, ctx, "pq_binding_bound")
	require.Equal(t, b.Address, attrs["address"])
	require.Equal(t, b.Digest(), attrs["digest"])
}

// An app that lost the answer to its first bind sends it again, and that must
// succeed without writing: the record, its height and the event log are the
// first call's.
func TestBindingTheSameKeysAgainChangesNothing(t *testing.T) {
	f := setupPQ(t)
	b := pqsigtest.SignBinding(account("alice"), seed(1))

	_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(b))
	require.NoError(t, err)

	again := f.fresh(20)
	res, err := f.ms.BindPQKeys(again, bindMsg(b))
	require.NoError(t, err)
	require.True(t, res.AlreadyBound)
	require.Zero(t, countEvents(again, "pq_binding_bound"), "a retry announced a new binding")

	got, err := f.k.PQBindings.Get(again, b.Address)
	require.NoError(t, err)
	require.Equal(t, int64(10), got.BoundHeight, "a retry moved the bound height")
}

func TestOtherKeysForABoundAddressAreRefused(t *testing.T) {
	f := setupPQ(t)
	alice := account("alice")
	first := pqsigtest.SignBinding(alice, seed(1))
	_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(first))
	require.NoError(t, err)

	second := pqsigtest.SignBinding(alice, seed(2))
	require.NotEqual(t, first.Digest(), second.Digest())
	ctx := f.fresh(11)
	_, err = f.ms.BindPQKeys(ctx, bindMsg(second))
	require.ErrorIs(t, err, types.ErrPQBindingExists)
	require.ErrorContains(t, err,
		"this address already has post-quantum keys bound; only governance can clear them")
	require.Zero(t, countEvents(ctx, "pq_binding_bound"))

	got, err := f.k.PQBindings.Get(ctx, first.Address)
	require.NoError(t, err)
	require.Equal(t, first.MLDSA65Key, got.Mldsa65PublicKey, "the refused bind replaced the stored keys")
}

func TestInvalidBindingsAreRefused(t *testing.T) {
	alice := account("alice")
	bobAddr, err := addresscodec.NewBech32Codec("yml").BytesToString(account("bob").PubKey().Address())
	require.NoError(t, err)
	other := pqsigtest.SignBinding(account("carol"), seed(9))

	flip := func(b []byte) []byte {
		c := bytes.Clone(b)
		c[len(c)/2] ^= 0x01
		return c
	}
	cases := map[string]func(m *types.MsgBindPQKeys){
		// Alice's whole binding, sent by Bob. The secp256k1 key does not hash to
		// Bob, and the message both signatures cover names Alice.
		"signer is not the binding's address": func(m *types.MsgBindPQKeys) { m.Signer = bobAddr },
		"bad ML-DSA-65 signature":             func(m *types.MsgBindPQKeys) { m.Mldsa65Signature = flip(m.Mldsa65Signature) },
		"bad secp256k1 signature":             func(m *types.MsgBindPQKeys) { m.Secp256k1Signature = flip(m.Secp256k1Signature) },
		// A real ML-DSA-65 key that did not make the signature: whoever holds the
		// secp256k1 key cannot bind a post-quantum key it does not hold.
		"ML-DSA-65 key of somebody else": func(m *types.MsgBindPQKeys) { m.Mldsa65PublicKey = other.MLDSA65Key },
		"short X-Wing key":               func(m *types.MsgBindPQKeys) { m.XwingPublicKey = m.XwingPublicKey[:1215] },
		"short ML-DSA-65 key":            func(m *types.MsgBindPQKeys) { m.Mldsa65PublicKey = m.Mldsa65PublicKey[:100] },
		"long ML-DSA-65 signature":       func(m *types.MsgBindPQKeys) { m.Mldsa65Signature = append(bytes.Clone(m.Mldsa65Signature), 0) },
		"no secp256k1 key":               func(m *types.MsgBindPQKeys) { m.Secp256k1PublicKey = nil },
		"short secp256k1 signature":      func(m *types.MsgBindPQKeys) { m.Secp256k1Signature = m.Secp256k1Signature[:63] },
		"malformed signer":               func(m *types.MsgBindPQKeys) { m.Signer = "not-an-address" },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			f := setupPQ(t)
			msg := bindMsg(pqsigtest.SignBinding(alice, seed(1)))
			mutate(msg)
			ctx := f.fresh(5)
			_, err := f.ms.BindPQKeys(ctx, msg)
			require.ErrorIs(t, err, types.ErrPQBindingInvalid)
			require.Zero(t, countEvents(ctx, "pq_binding_bound"))

			n := 0
			require.NoError(t, f.k.PQBindings.Walk(ctx, nil, func(string, types.PQBinding) (bool, error) {
				n++
				return false, nil
			}))
			require.Zero(t, n, "a refused binding was stored")
		})
	}
}

// The fixed charge is paid before verification, so a binding built to fail at
// the expensive step pays for the step.
func TestBindPQKeysChargesTheFixedGasBeforeVerifying(t *testing.T) {
	f := setupPQ(t)
	good := pqsigtest.SignBinding(account("alice"), seed(1))

	ctx := f.fresh(5)
	_, err := f.ms.BindPQKeys(ctx, bindMsg(good))
	require.NoError(t, err)
	require.GreaterOrEqual(t, ctx.GasMeter().GasConsumed(), types.PQBindGas)

	bad := bindMsg(pqsigtest.SignBinding(account("bob"), seed(2)))
	bad.Mldsa65Signature[0] ^= 0x01
	ctx = f.fresh(6)
	_, err = f.ms.BindPQKeys(ctx, bad)
	require.ErrorIs(t, err, types.ErrPQBindingInvalid)
	require.GreaterOrEqual(t, ctx.GasMeter().GasConsumed(), types.PQBindGas,
		"a binding that failed verification did not pay for it")

	// A meter that cannot cover the charge runs out at the charge, not after
	// the verification it was meant to pay for.
	short := f.fresh(7).WithGasMeter(storetypes.NewGasMeter(types.PQBindGas - 1))
	require.PanicsWithValue(t, storetypes.ErrorOutOfGas{Descriptor: "ml-dsa-65 binding verification"}, func() {
		_, _ = f.ms.BindPQKeys(short, bindMsg(pqsigtest.SignBinding(account("carol"), seed(3))))
	})
}

func TestGovernanceClearsABindingAndTheAccountBindsAgain(t *testing.T) {
	f := setupPQ(t)
	alice := account("alice")
	b := pqsigtest.SignBinding(alice, seed(1))
	_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(b))
	require.NoError(t, err)

	ctx := f.fresh(11)
	_, err = f.ms.ClearPQBinding(ctx, &types.MsgClearPQBinding{
		Authority: f.authority, Address: b.Address, Reason: "seed lost, proposal 7",
	})
	require.NoError(t, err)
	attrs := eventAttrs(t, ctx, "pq_binding_cleared")
	require.Equal(t, b.Address, attrs["address"])
	require.Equal(t, b.Digest(), attrs["digest"])
	require.Equal(t, "seed lost, proposal 7", attrs["reason"])

	has, err := f.k.PQBindings.Has(ctx, b.Address)
	require.NoError(t, err)
	require.False(t, has, "the cleared binding is still stored")

	// After a clear the account binds new keys at its next open.
	replacement := pqsigtest.SignBinding(alice, seed(2))
	res, err := f.ms.BindPQKeys(f.fresh(12), bindMsg(replacement))
	require.NoError(t, err)
	require.False(t, res.AlreadyBound)
	got, err := f.k.PQBindings.Get(ctx, b.Address)
	require.NoError(t, err)
	require.Equal(t, replacement.MLDSA65Key, got.Mldsa65PublicKey)
	require.Equal(t, int64(12), got.BoundHeight)
}

func TestOnlyGovernanceClearsABinding(t *testing.T) {
	f := setupPQ(t)
	b := pqsigtest.SignBinding(account("alice"), seed(1))
	_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(b))
	require.NoError(t, err)

	// The owner first: a key that could clear its own binding could clear it
	// and bind an attacker's keys in its place.
	for _, signer := range []string{b.Address, "not-an-address"} {
		ctx := f.fresh(11)
		_, err = f.ms.ClearPQBinding(ctx, &types.MsgClearPQBinding{
			Authority: signer, Address: b.Address, Reason: "mine",
		})
		require.ErrorIs(t, err, types.ErrInvalidSigner, "signer %q", signer)
		require.Zero(t, countEvents(ctx, "pq_binding_cleared"))
	}
	has, err := f.k.PQBindings.Has(f.env.Ctx, b.Address)
	require.NoError(t, err)
	require.True(t, has, "a refused clear removed the binding")
}

func TestClearingAMissingBindingIsAnError(t *testing.T) {
	f := setupPQ(t)
	addr, err := f.cdc.BytesToString(account("nobody").PubKey().Address())
	require.NoError(t, err)
	_, err = f.ms.ClearPQBinding(f.fresh(3), &types.MsgClearPQBinding{
		Authority: f.authority, Address: addr, Reason: "none",
	})
	require.ErrorIs(t, err, types.ErrPQBindingNotFound)
}

// A proposal may spell the address in capitals, which bech32 allows; the
// binding is keyed by the canonical form and must still be found and cleared.
func TestAClearFindsTheBindingWhateverTheAddressCase(t *testing.T) {
	f := setupPQ(t)
	b := pqsigtest.SignBinding(account("alice"), seed(1))
	_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(b))
	require.NoError(t, err)

	ctx := f.fresh(11)
	_, err = f.ms.ClearPQBinding(ctx, &types.MsgClearPQBinding{
		Authority: f.authority, Address: strings.ToUpper(b.Address), Reason: "seed lost",
	})
	require.NoError(t, err)
	require.Equal(t, b.Address, eventAttrs(t, ctx, "pq_binding_cleared")["address"], "the event names the canonical address")
	has, err := f.k.PQBindings.Has(ctx, b.Address)
	require.NoError(t, err)
	require.False(t, has, "the binding is still stored")
}

func TestAClearOfAMalformedAddressIsAnInvalidAddress(t *testing.T) {
	f := setupPQ(t)
	for _, address := range []string{"not-an-address", "", "yml1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"} {
		ctx := f.fresh(3)
		_, err := f.ms.ClearPQBinding(ctx, &types.MsgClearPQBinding{
			Authority: f.authority, Address: address, Reason: "none",
		})
		require.ErrorIs(t, err, sdkerrors.ErrInvalidAddress, "address %q", address)
		require.Zero(t, countEvents(ctx, "pq_binding_cleared"))
	}
}

func TestAClearReasonIsAtMost512Bytes(t *testing.T) {
	f := setupPQ(t)
	b := pqsigtest.SignBinding(account("alice"), seed(1))
	_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(b))
	require.NoError(t, err)

	_, err = f.ms.ClearPQBinding(f.fresh(11), &types.MsgClearPQBinding{
		Authority: f.authority, Address: b.Address, Reason: strings.Repeat("x", types.MaxPQClearReasonLength+1),
	})
	require.ErrorContains(t, err, "512")
	has, err := f.k.PQBindings.Has(f.env.Ctx, b.Address)
	require.NoError(t, err)
	require.True(t, has, "a clear with an over-long reason removed the binding")

	_, err = f.ms.ClearPQBinding(f.fresh(12), &types.MsgClearPQBinding{
		Authority: f.authority, Address: b.Address, Reason: strings.Repeat("x", types.MaxPQClearReasonLength),
	})
	require.NoError(t, err, "a reason of exactly 512 bytes was refused")
}

func TestPQBindingQuery(t *testing.T) {
	f := setupPQ(t)
	b := pqsigtest.SignBinding(account("alice"), seed(1))
	_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(b))
	require.NoError(t, err)

	got, err := f.qs.PQBinding(f.env.Ctx, &types.QueryPQBindingRequest{Address: b.Address})
	require.NoError(t, err)
	require.Equal(t, b.Address, got.Binding.Address)
	require.Equal(t, b.MLDSA65Key, got.Binding.Mldsa65PublicKey)
	require.Equal(t, b.Digest(), got.Binding.Binding().Digest())
	require.Equal(t, int64(10), got.Binding.BoundHeight)

	unbound, err := f.cdc.BytesToString(account("bob").PubKey().Address())
	require.NoError(t, err)
	_, err = f.qs.PQBinding(f.env.Ctx, &types.QueryPQBindingRequest{Address: unbound})
	require.Equal(t, codes.NotFound, status.Code(err), "got %v", err)

	_, err = f.qs.PQBinding(f.env.Ctx, &types.QueryPQBindingRequest{Address: "not-an-address"})
	require.Equal(t, codes.InvalidArgument, status.Code(err), "got %v", err)

	_, err = f.qs.PQBinding(f.env.Ctx, nil)
	require.Equal(t, codes.InvalidArgument, status.Code(err), "got %v", err)
}

func TestPQBindingsQueryPages(t *testing.T) {
	f := setupPQ(t)
	want := map[string]bool{}
	for i, name := range []string{"alice", "bob", "carol"} {
		b := pqsigtest.SignBinding(account(name), seed(byte(i+1)))
		_, err := f.ms.BindPQKeys(f.fresh(10), bindMsg(b))
		require.NoError(t, err)
		want[b.Address] = true
	}

	first, err := f.qs.PQBindings(f.env.Ctx, &types.QueryPQBindingsRequest{
		Pagination: &query.PageRequest{Limit: 2, CountTotal: true},
	})
	require.NoError(t, err)
	require.Len(t, first.Bindings, 2)
	require.Equal(t, uint64(3), first.Pagination.Total)
	require.NotEmpty(t, first.Pagination.NextKey)

	second, err := f.qs.PQBindings(f.env.Ctx, &types.QueryPQBindingsRequest{
		Pagination: &query.PageRequest{Key: first.Pagination.NextKey, Limit: 2},
	})
	require.NoError(t, err)
	require.Len(t, second.Bindings, 1)
	require.Empty(t, second.Pagination.NextKey)

	got := map[string]bool{}
	for _, b := range append(first.Bindings, second.Bindings...) {
		got[b.Address] = true
	}
	require.Equal(t, want, got)
	require.Less(t, first.Bindings[0].Address, first.Bindings[1].Address, "not in address order")

	_, err = f.qs.PQBindings(f.env.Ctx, nil)
	require.Equal(t, codes.InvalidArgument, status.Code(err), "got %v", err)
}

func TestPQBindingsRoundTripThroughGenesis(t *testing.T) {
	f := setupPQ(t)

	// Nothing bound exports an empty list, the same one DefaultGenesis holds, so
	// a chain that never used the message exports what it was started with.
	empty, err := f.k.ExportGenesis(f.env.Ctx)
	require.NoError(t, err)
	require.NotNil(t, empty.PqBindings)
	require.Empty(t, empty.PqBindings)
	require.Equal(t, types.DefaultGenesis().PqBindings, empty.PqBindings)

	for i, name := range []string{"alice", "bob"} {
		_, err := f.ms.BindPQKeys(f.fresh(int64(10+i)),
			bindMsg(pqsigtest.SignBinding(account(name), seed(byte(i+1)))))
		require.NoError(t, err)
	}

	exported, err := f.k.ExportGenesis(f.env.Ctx)
	require.NoError(t, err)
	require.NoError(t, exported.Validate())
	require.Len(t, exported.PqBindings, 2)

	other := integration.New(t, types.ModuleName, module.AppModule{})
	fresh := keeper.NewKeeper(other.Codec, f.cdc, other.StoreService,
		log.NewNopLogger(), f.authority, nil, nil, nil)
	require.NoError(t, fresh.InitGenesis(other.Ctx, *exported))

	again, err := fresh.ExportGenesis(other.Ctx)
	require.NoError(t, err)
	require.Equal(t, exported, again)

	// And the imported records are live: the same keys again are a no-op, other
	// keys are refused.
	ms := keeper.NewMsgServerImpl(fresh)
	res, err := ms.BindPQKeys(other.Ctx, bindMsg(pqsigtest.SignBinding(account("alice"), seed(1))))
	require.NoError(t, err)
	require.True(t, res.AlreadyBound)
	_, err = ms.BindPQKeys(other.Ctx, bindMsg(pqsigtest.SignBinding(account("alice"), seed(7))))
	require.ErrorIs(t, err, types.ErrPQBindingExists)
}
