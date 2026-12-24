package app

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"

	storetypes "cosmossdk.io/store/types"
	cmtproto "github.com/cometbft/cometbft/proto/tendermint/types"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	txtypes "github.com/cosmos/cosmos-sdk/types/tx"
	"github.com/cosmos/cosmos-sdk/types/tx/signing"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/cosmos/cosmos-sdk/x/authz"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/encoding/protowire"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
	aliasante "yamale/blockchain/x/alias/ante"
	aliaskeeper "yamale/blockchain/x/alias/keeper"
	aliastypes "yamale/blockchain/x/alias/types"
	selfcustodytypes "yamale/blockchain/x/selfcustody/types"
)

// These run the whole ante chain the node runs, over transactions built and
// decoded as bytes. The decorator's subject is raw bytes, so a test that handed
// it a mocked transaction would be testing the mock.

const pqChainID = "yamale-pq-test"

// pqPerson is an account with both keys.
type pqPerson struct {
	key     *secp256k1.PrivKey
	seed    []byte
	address string
	number  uint64
}

type pqWorld struct {
	t    *testing.T
	app  *App
	ctx  sdk.Context
	ante sdk.AnteHandler
}

func newPQWorld(t *testing.T, required bool) *pqWorld {
	t.Helper()
	app := newUpgradeTestApp(t)
	ctx := app.NewUncachedContext(false, cmtproto.Header{Height: 10, ChainID: pqChainID})
	require.NoError(t, app.AuthKeeper.Params.Set(ctx, authtypes.DefaultParams()))
	params := aliastypes.DefaultParams()
	params.PqSignaturesRequired = required
	require.NoError(t, app.AliasKeeper.Params.Set(ctx, params))
	ante, err := newAnteHandler(app)
	require.NoError(t, err)
	// The account at number 0 is somebody else's, so that a signature made
	// for the wrong account number cannot pass by both being zero.
	other := app.AuthKeeper.NewAccountWithAddress(ctx, sdk.AccAddress(bytes.Repeat([]byte{9}, 20)))
	app.AuthKeeper.SetAccount(ctx, other)
	return &pqWorld{t: t, app: app, ctx: ctx, ante: ante}
}

func (w *pqWorld) person(name string, seed byte, bound bool) pqPerson {
	w.t.Helper()
	key := secp256k1.GenPrivKeyFromSecret([]byte(name))
	account := w.app.AuthKeeper.NewAccountWithAddress(w.ctx, sdk.AccAddress(key.PubKey().Address()))
	w.app.AuthKeeper.SetAccount(w.ctx, account)
	p := pqPerson{key: key, seed: bytes.Repeat([]byte{seed}, 32), address: account.GetAddress().String(), number: account.GetAccountNumber()}
	if bound {
		rec := pqBindingRecord(name, seed)
		require.Equal(w.t, p.address, rec.Address)
		require.NoError(w.t, w.app.AliasKeeper.PQBindings.Set(w.ctx, rec.Address, rec))
	}
	return p
}

func (w *pqWorld) disclose(p pqPerson) {
	w.t.Helper()
	require.NoError(w.t, w.app.SelfCustodyKeeper.Disclosure.Set(w.ctx, p.address, selfcustodytypes.Disclosure{Account: p.address}))
}

// pqTx is a transaction under construction. The zero value of each field is the
// honest one; a test changes what it is about.
type pqTx struct {
	signers  []pqPerson // each sends a coin, and signs with secp256k1
	messages []sdk.Msg  // instead of sending coins
	keyless  bool       // the signers' public keys are left out
	pq       []pqPerson // each signs with ML-DSA-65
	chainID  string     // what the ML-DSA signatures name, if not the chain's
	sequence uint64     // of every signer
	gas      uint64
	// entries edits the list of signatures before it is attached.
	entries func([]aliastypes.PQTxSignature) []aliastypes.PQTxSignature
	// body edits the finished body before the secp256k1 signatures.
	body func(signed, extension []byte) []byte
	// after edits the finished body after the secp256k1 signatures: what
	// somebody in the middle could do.
	after func(signed []byte) []byte
}

func (w *pqWorld) bytes(x pqTx) []byte {
	t := w.t
	t.Helper()
	if x.gas == 0 {
		x.gas = 1_000_000
	}
	var messages []*codectypes.Any
	var infos []*txtypes.SignerInfo
	for _, p := range x.signers {
		msg, err := codectypes.NewAnyWithValue(&banktypes.MsgSend{FromAddress: p.address, ToAddress: w.somebody(), Amount: sdk.NewCoins(sdk.NewInt64Coin("uyml", 1))})
		require.NoError(t, err)
		messages = append(messages, msg)
		pub, err := codectypes.NewAnyWithValue(p.key.PubKey())
		require.NoError(t, err)
		infos = append(infos, &txtypes.SignerInfo{PublicKey: pub, Sequence: x.sequence,
			ModeInfo: &txtypes.ModeInfo{Sum: &txtypes.ModeInfo_Single_{Single: &txtypes.ModeInfo_Single{Mode: signing.SignMode_SIGN_MODE_DIRECT}}}})
	}
	if x.messages != nil {
		messages = nil
		for _, m := range x.messages {
			msg, err := codectypes.NewAnyWithValue(m)
			require.NoError(t, err)
			messages = append(messages, msg)
		}
	}
	if x.keyless {
		for _, info := range infos {
			info.PublicKey = nil
		}
	}
	core, err := (&txtypes.TxBody{Messages: messages, Memo: "rent"}).Marshal()
	require.NoError(t, err)
	authInfo, err := (&txtypes.AuthInfo{SignerInfos: infos, Fee: &txtypes.Fee{GasLimit: x.gas}}).Marshal()
	require.NoError(t, err)

	var entries []aliastypes.PQTxSignature
	for _, p := range x.pq {
		chain := x.chainID
		if chain == "" {
			chain = pqChainID
		}
		doc, err := aliastypes.PQTxSignBytes(core, authInfo, chain, p.number)
		require.NoError(t, err)
		_, _, priv := pqsigtest.Keys(p.seed)
		entries = append(entries, aliastypes.PQTxSignature{Signer: p.address, Mldsa65Signature: pqsigtest.Sign(priv, doc, pqsig.TxContext)})
	}
	if x.entries != nil {
		entries = x.entries(entries)
	}
	body := core
	if len(entries) > 0 {
		ext := pqExtension(t, entries)
		body = append(bytes.Clone(core), ext...)
		if x.body != nil {
			body = x.body(core, ext)
		}
	}
	var sigs [][]byte
	for _, p := range x.signers {
		doc, err := aliastypes.PQTxSignBytes(body, authInfo, pqChainID, p.number)
		require.NoError(t, err)
		sig, err := p.key.Sign(doc)
		require.NoError(t, err)
		sigs = append(sigs, sig)
	}
	if x.after != nil {
		body = x.after(body)
	}
	raw, err := (&txtypes.TxRaw{BodyBytes: body, AuthInfoBytes: authInfo, Signatures: sigs}).Marshal()
	require.NoError(t, err)
	return raw
}

func (w *pqWorld) somebody() string { return sdk.AccAddress(bytes.Repeat([]byte{7}, 20)).String() }

func pqExtension(t *testing.T, entries []aliastypes.PQTxSignature) []byte {
	t.Helper()
	option, err := codectypes.NewAnyWithValue(&aliastypes.PQTxSignatures{Signatures: entries})
	require.NoError(t, err)
	require.Equal(t, aliastypes.PQTxSignaturesTypeURL, option.TypeUrl)
	value, err := option.Marshal()
	require.NoError(t, err)
	return protowire.AppendBytes(protowire.AppendTag(nil, 1023, protowire.BytesType), value)
}

// run puts the transaction through the ante chain on a branch of the state, so
// one test can offer several.
func (w *pqWorld) run(x pqTx) (sdk.Context, error) {
	return w.runBytes(w.ctx, w.bytes(x), false)
}

func (w *pqWorld) runBytes(ctx sdk.Context, raw []byte, simulate bool) (sdk.Context, error) {
	w.t.Helper()
	tx, err := w.app.TxConfig().TxDecoder()(raw)
	require.NoError(w.t, err, "the node must decode the transaction")
	branch, _ := ctx.CacheContext()
	return w.ante(branch.WithTxBytes(raw).WithEventManager(sdk.NewEventManager()), tx, simulate)
}

func signedEvents(ctx sdk.Context) (out []string) {
	for _, e := range ctx.EventManager().Events() {
		if e.Type == "pq_tx_signature" {
			out = append(out, e.Attributes[0].Value)
		}
	}
	return out
}

func TestPQTransactionSignaturesAreOptionalUntilRequired(t *testing.T) {
	w := newPQWorld(t, false)
	alice := w.person("alice", 1, true)
	mallory := w.person("mallory", 2, false)

	_, err := w.run(pqTx{signers: []pqPerson{alice}})
	require.NoError(t, err, "the rule is off: one signature is enough")

	ctx, err := w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}})
	require.NoError(t, err)
	require.Equal(t, []string{alice.address}, signedEvents(ctx))

	forged := alice
	forged.seed = mallory.seed
	_, err = w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{forged}})
	require.ErrorIs(t, err, aliastypes.ErrPQSignatureInvalid, "a wrong signature is refused even while optional")
}

func TestPQTransactionSignaturesOnceRequired(t *testing.T) {
	w := newPQWorld(t, true)
	alice := w.person("alice", 1, true)
	unbound := w.person("bob", 2, false)
	gone := w.person("carol", 3, true)
	w.disclose(gone)

	_, err := w.run(pqTx{signers: []pqPerson{alice}})
	require.ErrorIs(t, err, aliastypes.ErrPQSignatureRequired, "the classic key alone must not move a bound account")
	require.ErrorContains(t, err, alice.address)

	_, err = w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}})
	require.NoError(t, err)

	_, err = w.run(pqTx{signers: []pqPerson{unbound}})
	require.NoError(t, err, "an account with nothing bound is never asked")

	_, err = w.run(pqTx{signers: []pqPerson{gone}})
	require.NoError(t, err, "a key handed over through x/selfcustody signs alone")

	_, err = w.run(pqTx{signers: []pqPerson{gone}, pq: []pqPerson{gone}})
	require.NoError(t, err, "and may still sign twice")
}

// Every signer is asked, not only the first: two people signing one transaction
// must not let the second one's account go with the classic key alone.
func TestPQTransactionSignaturesAreAskedOfEverySigner(t *testing.T) {
	w := newPQWorld(t, true)
	alice := w.person("alice", 1, true)
	carol := w.person("carol", 3, true)
	bob := w.person("bob", 2, false)

	_, err := w.run(pqTx{signers: []pqPerson{alice, carol}, pq: []pqPerson{alice}})
	require.ErrorIs(t, err, aliastypes.ErrPQSignatureRequired)
	require.ErrorContains(t, err, carol.address)

	ctx, err := w.run(pqTx{signers: []pqPerson{alice, bob, carol}, pq: []pqPerson{carol, alice}})
	require.NoError(t, err, "the order of the entries does not matter")
	require.Equal(t, []string{alice.address, carol.address}, signedEvents(ctx))

	swapped := func(e []aliastypes.PQTxSignature) []aliastypes.PQTxSignature {
		e[0].Mldsa65Signature, e[1].Mldsa65Signature = e[1].Mldsa65Signature, e[0].Mldsa65Signature
		return e
	}
	_, err = w.run(pqTx{signers: []pqPerson{alice, carol}, pq: []pqPerson{alice, carol}, entries: swapped})
	require.ErrorIs(t, err, aliastypes.ErrPQSignatureInvalid)
}

func TestPQTransactionSignaturesRefused(t *testing.T) {
	w := newPQWorld(t, false)
	alice := w.person("alice", 1, true)
	carol := w.person("carol", 3, true)
	bob := w.person("bob", 2, false)

	both := pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}}
	with := func(change func(*pqTx)) pqTx { x := both; change(&x); return x }
	wrongNumber := alice
	wrongNumber.number += 1

	for name, x := range map[string]pqTx{
		"made for another chain":                                      with(func(x *pqTx) { x.chainID = "another-chain" }),
		"made for another account number":                             with(func(x *pqTx) { x.pq = []pqPerson{wrongNumber} }),
		"by an account with no keys":                                  {signers: []pqPerson{bob}, pq: []pqPerson{bob}},
		"by an account that does not sign, in place of one that does": with(func(x *pqTx) { x.pq = []pqPerson{carol} }),
		"more of them than signers":                                   with(func(x *pqTx) { x.pq = []pqPerson{alice, carol} }),
		"the same signer twice":                                       {signers: []pqPerson{alice, bob}, pq: []pqPerson{alice, alice}},
		"cut short": with(func(x *pqTx) {
			x.entries = func(e []aliastypes.PQTxSignature) []aliastypes.PQTxSignature {
				e[0].Mldsa65Signature = e[0].Mldsa65Signature[:3308]
				return e
			}
		}),
		"empty": with(func(x *pqTx) {
			x.entries = func(e []aliastypes.PQTxSignature) []aliastypes.PQTxSignature {
				e[0].Mldsa65Signature = nil
				return e
			}
		}),
		"not at the end of the body": with(func(x *pqTx) {
			x.body = func(core, ext []byte) []byte { return append(bytes.Clone(ext), core...) }
		}),
		"attached twice": with(func(x *pqTx) {
			x.body = func(core, ext []byte) []byte { return append(append(bytes.Clone(core), ext...), ext...) }
		}),
		"followed by a changed memo": with(func(x *pqTx) {
			x.body = func(core, ext []byte) []byte {
				memo := protowire.AppendString(protowire.AppendTag(nil, 2, protowire.BytesType), "other")
				return append(append(bytes.Clone(core), ext...), memo...)
			}
		}),
		"over a body changed before the classic signature": with(func(x *pqTx) {
			x.body = func(core, ext []byte) []byte {
				memo := protowire.AppendString(protowire.AppendTag(nil, 2, protowire.BytesType), "other")
				return append(append(bytes.Clone(core), memo...), ext...)
			}
		}),
	} {
		t.Run(name, func(t *testing.T) {
			_, err := w.run(x)
			require.ErrorIs(t, err, aliastypes.ErrPQSignatureInvalid)
		})
	}
	_, err := w.run(both)
	require.NoError(t, err, "the case each of those changes one thing about")
}

// The secp256k1 signature covers the extension, so nobody in the middle can
// take it off, even while it is optional.
func TestPQTransactionSignatureCannotBeStripped(t *testing.T) {
	w := newPQWorld(t, false)
	alice := w.person("alice", 1, true)
	_, err := w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}, after: func(signed []byte) []byte {
		core, sigs, err := aliastypes.SplitPQTxSignatures(signed)
		require.NoError(t, err)
		require.NotNil(t, sigs)
		return core
	}})
	require.ErrorIs(t, err, sdkerrors.ErrUnauthorized)
}

// A signature is good for one transaction: the sequence is inside what it signs.
func TestPQTransactionSignatureCannotBeReplayed(t *testing.T) {
	w := newPQWorld(t, true)
	alice := w.person("alice", 1, true)
	var first []aliastypes.PQTxSignature
	_, err := w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}, entries: func(e []aliastypes.PQTxSignature) []aliastypes.PQTxSignature {
		first = e
		return e
	}})
	require.NoError(t, err)

	account := w.app.AuthKeeper.GetAccount(w.ctx, sdk.MustAccAddressFromBech32(alice.address))
	require.NoError(t, account.SetSequence(1))
	w.app.AuthKeeper.SetAccount(w.ctx, account)
	next := pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}, sequence: 1}
	_, err = w.run(next)
	require.NoError(t, err)
	next.entries = func([]aliastypes.PQTxSignature) []aliastypes.PQTxSignature { return first }
	_, err = w.run(next)
	require.ErrorIs(t, err, aliastypes.ErrPQSignatureInvalid)
}

// Any other critical extension is still refused, ours in the non-critical list
// does not count, and a transaction that never heard of any of this is as before.
func TestOnlyThePQExtensionIsAccepted(t *testing.T) {
	w := newPQWorld(t, true)
	alice := w.person("alice", 1, true)

	stranger := func(core, _ []byte) []byte {
		option, err := codectypes.NewAnyWithValue(&banktypes.MsgSend{})
		require.NoError(t, err)
		value, err := option.Marshal()
		require.NoError(t, err)
		return append(bytes.Clone(core), protowire.AppendBytes(protowire.AppendTag(nil, 1023, protowire.BytesType), value)...)
	}
	// A type that is not a transaction extension at all does not even decode.
	_, err := w.app.TxConfig().TxDecoder()(w.bytes(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}, body: stranger}))
	require.Error(t, err)
	require.False(t, aliasante.AcceptsExtension(&codectypes.Any{TypeUrl: "/cosmos.bank.v1beta1.MsgSend"}))
	require.False(t, aliasante.AcceptsExtension(nil))

	nonCritical := func(core, ext []byte) []byte {
		value, n := protowire.ConsumeBytes(ext[protowire.SizeTag(1023):])
		require.Positive(t, n)
		return append(bytes.Clone(core), protowire.AppendBytes(protowire.AppendTag(nil, 2047, protowire.BytesType), value)...)
	}
	_, err = w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}, body: nonCritical})
	require.ErrorIs(t, err, aliastypes.ErrPQSignatureRequired)
}

// Recheck verifies nothing, as in the SDK, but the rule holds: a transaction
// waiting in the mempool when governance turns it on is dropped there.
func TestPQSignaturesOnRecheckAndSimulation(t *testing.T) {
	w := newPQWorld(t, true)
	alice := w.person("alice", 1, true)
	forged := alice
	forged.seed = bytes.Repeat([]byte{8}, 32)
	recheck := w.ctx.WithIsCheckTx(true).WithIsReCheckTx(true)

	_, err := w.runBytes(recheck, w.bytes(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{forged}}), false)
	require.NoError(t, err)
	_, err = w.runBytes(recheck, w.bytes(pqTx{signers: []pqPerson{alice}}), false)
	require.ErrorIs(t, err, aliastypes.ErrPQSignatureRequired)

	plain, err := w.runBytes(w.ctx, w.bytes(pqTx{signers: []pqPerson{alice}}), true)
	require.NoError(t, err, "an estimate is asked for before signing")
	w.setRequired(false)
	before, err := w.runBytes(w.ctx, w.bytes(pqTx{signers: []pqPerson{alice}}), true)
	require.NoError(t, err)
	require.GreaterOrEqual(t, plain.GasMeter().GasConsumed(), before.GasMeter().GasConsumed()+aliastypes.PQTxSigGas)
}

func (w *pqWorld) setRequired(on bool) {
	params := aliastypes.DefaultParams()
	params.PqSignaturesRequired = on
	require.NoError(w.t, w.app.AliasKeeper.Params.Set(w.ctx, params))
}

// What it costs, pinned loosely: the clients add a fixed margin to their gas
// limits (PQ_TX_GAS, 100,000, in clients/sdk/src/pqtx.ts), which has to hold.
func TestPQSignatureGas(t *testing.T) {
	w := newPQWorld(t, true)
	alice := w.person("alice", 1, true)
	bob := w.person("bob", 2, false)
	gas := func(x pqTx) storetypes.Gas {
		ctx, err := w.run(x)
		require.NoError(t, err)
		return ctx.GasMeter().GasConsumed()
	}
	unbound := gas(pqTx{signers: []pqPerson{bob}})
	twice := gas(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}})
	t.Logf("one signature %d gas, both %d, difference %d", unbound, twice, twice-unbound)
	require.Greater(t, twice-unbound, storetypes.Gas(40_000))
	require.Less(t, twice-unbound, storetypes.Gas(90_000))

	_, err := w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}, gas: 50_000})
	require.ErrorIs(t, err, sdkerrors.ErrOutOfGas)
}

// The node prints transactions as JSON on its REST port, and the explorer reads
// them there.
func TestATransactionWithPQSignaturesPrints(t *testing.T) {
	w := newPQWorld(t, false)
	alice := w.person("alice", 1, true)
	tx, err := w.app.TxConfig().TxDecoder()(w.bytes(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}}))
	require.NoError(t, err)
	out, err := w.app.TxConfig().TxJSONEncoder()(tx)
	require.NoError(t, err)
	require.Contains(t, string(out), `"@type":"/blockchain.alias.v1.PQTxSignatures"`)
	require.Contains(t, string(out), `"signer":"`+alice.address+`"`)
}

// The transaction the SDK builds and signs (clients/sdk/src/pqtx.test.ts), as
// bytes, through the node's ante chain: the two languages agree on what is
// signed, where it goes and what it costs.
func TestTheSDKsTransactionPassesTheAnteChain(t *testing.T) {
	file, err := os.ReadFile("../testdata/vectors/pq-tx.json")
	require.NoError(t, err)
	var v struct {
		ChainID       string `json:"chain_id"`
		Address       string `json:"address"`
		AccountNumber uint64 `json:"account_number"`
		Sequence      uint64 `json:"sequence"`
		Bind          string `json:"bind_message_hex"`
		Tx            string `json:"tx_hex"`
	}
	require.NoError(t, json.Unmarshal(file, &v))
	require.Equal(t, pqChainID, v.ChainID)

	w := newPQWorld(t, true)
	account := w.app.AuthKeeper.NewAccountWithAddress(w.ctx, sdk.MustAccAddressFromBech32(v.Address))
	require.NoError(t, account.SetAccountNumber(v.AccountNumber))
	require.NoError(t, account.SetSequence(v.Sequence))
	w.app.AuthKeeper.SetAccount(w.ctx, account)
	bz, err := hex.DecodeString(v.Bind)
	require.NoError(t, err)
	var bind aliastypes.MsgBindPQKeys
	require.NoError(t, bind.Unmarshal(bz))
	_, err = aliaskeeper.NewMsgServerImpl(w.app.AliasKeeper).BindPQKeys(w.ctx, &bind)
	require.NoError(t, err)

	raw, err := hex.DecodeString(v.Tx)
	require.NoError(t, err)
	// The only transaction in this file that names a fee: the SDK writes one
	// even when it is zero, and the settlement profile asks who issues it.
	w.makeFeePayable(raw, "uyml")
	ctx, err := w.runBytes(w.ctx, raw, false)
	require.NoError(t, err)
	require.Equal(t, []string{v.Address}, signedEvents(ctx))
}

// Self-custody ends the rule for an account for good, so its two steps need
// both signatures even while the rule is off. Otherwise a stolen classic key
// could walk the account out before governance turns the rule on.
func TestLeavingForSelfCustodyAlwaysNeedsBothSignatures(t *testing.T) {
	w := newPQWorld(t, false)
	alice, bob := w.person("alice", 1, true), w.person("bob", 2, false)
	gone := w.person("gone", 3, true)
	w.disclose(gone)
	request := func(p pqPerson) sdk.Msg { return &selfcustodytypes.MsgRequestDisclosure{Account: p.address} }
	confirm := func(p pqPerson) sdk.Msg { return &selfcustodytypes.MsgConfirmDisclosure{Account: p.address} }
	exec := func(by pqPerson, msgs ...sdk.Msg) sdk.Msg {
		m := authz.NewMsgExec(sdk.MustAccAddressFromBech32(by.address), msgs)
		return &m
	}

	for name, msg := range map[string]sdk.Msg{"request": request(alice), "confirm": confirm(alice)} {
		t.Run(name, func(t *testing.T) {
			_, err := w.run(pqTx{signers: []pqPerson{alice}, messages: []sdk.Msg{msg}})
			require.ErrorIs(t, err, aliastypes.ErrPQSignatureRequired)
			_, err = w.run(pqTx{signers: []pqPerson{alice}, pq: []pqPerson{alice}, messages: []sdk.Msg{msg}})
			require.NoError(t, err)

			// Through somebody the classic key authorised, however deep.
			_, err = w.run(pqTx{signers: []pqPerson{bob}, messages: []sdk.Msg{exec(bob, msg)}})
			require.ErrorIs(t, err, aliastypes.ErrPQSignatureRequired)
			_, err = w.run(pqTx{signers: []pqPerson{bob}, messages: []sdk.Msg{exec(bob, exec(alice, msg))}})
			require.ErrorIs(t, err, aliastypes.ErrPQSignatureRequired)
		})
	}

	// Cancelling protects the account, so either key may do it; and nobody
	// else is asked.
	for name, x := range map[string]pqTx{
		"cancelling":          {signers: []pqPerson{alice}, messages: []sdk.Msg{&selfcustodytypes.MsgCancelDisclosure{Account: alice.address}}},
		"an unbound account":  {signers: []pqPerson{bob}, messages: []sdk.Msg{request(bob)}},
		"one that left":       {signers: []pqPerson{gone}, messages: []sdk.Msg{request(gone)}},
		"an ordinary payment": {signers: []pqPerson{alice}},
	} {
		_, err := w.run(x)
		require.NoError(t, err, name)
	}
}

// An estimate may leave the public key out, as the SDK allows. The transaction
// data panics on it, so the decorator has to look first.
func TestAnEstimateWithoutAPublicKeyDoesNotPanic(t *testing.T) {
	w := newPQWorld(t, true)
	bob := w.person("bob", 2, false)
	require.NotPanics(t, func() {
		_, err := w.runBytes(w.ctx, w.bytes(pqTx{signers: []pqPerson{bob}, keyless: true}), true)
		require.NoError(t, err)
	})
}
