// Package ante holds x/alias's part of the ante chain: the post-quantum half of
// a transaction's signatures
// (docs/superpowers/specs/2026-12-22-pq-step4-part5-transaction-signatures-design.md).
package ante

import (
	"context"
	"slices"

	errorsmod "cosmossdk.io/errors"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	authante "github.com/cosmos/cosmos-sdk/x/auth/ante"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"
	"github.com/cosmos/cosmos-sdk/x/authz"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/x/alias/types"
	selfcustodytypes "yamale/blockchain/x/selfcustody/types"
)

// BindingKeeper is what the decorator asks of x/alias.
type BindingKeeper interface {
	// PQBindingOf returns the post-quantum keys an account has bound, if any.
	PQBindingOf(ctx context.Context, address string) (types.PQBinding, bool, error)
	// PQSignaturesRequired reports whether governance has turned the rule on.
	PQSignaturesRequired(ctx context.Context) (bool, error)
}

// DisclosureKeeper is what the decorator asks of x/selfcustody.
type DisclosureKeeper interface {
	IsDisclosed(ctx context.Context, account string) (bool, error)
}

// AcceptsExtension is the transaction extension this chain knows. Every other
// critical extension is refused, as the SDK does by default.
func AcceptsExtension(option *codectypes.Any) bool {
	return option != nil && option.TypeUrl == types.PQTxSignaturesTypeURL
}

// PQSignatureDecorator verifies the ML-DSA-65 signatures a transaction carries
// and, once governance requires them, refuses a bound account's transaction
// that lacks one.
//
// The steps out of the rule need the signature whether or not it is on: an
// account disclosed in x/selfcustody is exempt for good, so if its classic key
// alone could disclose it while the rule is off, whoever stole that key would
// be exempt on the day the rule starts.
//
// It must run after the SDK's signature verification. By then the classic
// signatures hold and the sequence is right, so only somebody holding a bound
// account's classic key can make a node verify a post-quantum signature, and
// this decorator need not check the sequence again: it is inside the signed
// bytes.
type PQSignatureDecorator struct {
	accounts    authante.AccountKeeper
	bindings    BindingKeeper
	disclosures DisclosureKeeper
}

// NewPQSignatureDecorator builds the decorator.
func NewPQSignatureDecorator(accounts authante.AccountKeeper, bindings BindingKeeper, disclosures DisclosureKeeper) PQSignatureDecorator {
	return PQSignatureDecorator{accounts: accounts, bindings: bindings, disclosures: disclosures}
}

// AnteHandle implements sdk.AnteDecorator.
func (d PQSignatureDecorator) AnteHandle(ctx sdk.Context, tx sdk.Tx, simulate bool, next sdk.AnteHandler) (sdk.Context, error) {
	sigTx, ok := tx.(authsigning.Tx)
	if !ok {
		return ctx, errorsmod.Wrap(sdkerrors.ErrTxDecode, "invalid transaction type")
	}
	adaptable, ok := tx.(authsigning.V2AdaptableTx)
	if !ok {
		return ctx, errorsmod.Wrapf(sdkerrors.ErrTxDecode, "expected a transaction with its raw bytes, got %T", tx)
	}
	keys, err := sigTx.GetPubKeys()
	if err != nil {
		return ctx, err
	}
	for _, key := range keys {
		if key != nil {
			continue
		}
		// GetSigningTxData panics on a signer without its public key, which an
		// estimate may leave out. The SDK does not reach it when simulating.
		if simulate {
			return next(ctx, tx, simulate)
		}
		return ctx, errorsmod.Wrap(sdkerrors.ErrInvalidPubKey, "a signer has no public key")
	}
	raw := adaptable.GetSigningTxData()
	body, carried, err := types.SplitPQTxSignatures(raw.BodyBytes)
	if err != nil {
		return ctx, errorsmod.Wrap(types.ErrPQSignatureInvalid, err.Error())
	}

	signers, err := sigTx.GetSigners()
	if err != nil {
		return ctx, err
	}
	var entries []types.PQTxSignature
	if carried != nil {
		entries = carried.Signatures
	}
	// Before the map is built, so its size is bounded by the signer count, which
	// the SDK has already bounded.
	if len(entries) > len(signers) {
		return ctx, errorsmod.Wrapf(types.ErrPQSignatureInvalid,
			"%d post-quantum signatures for %d signers", len(entries), len(signers))
	}
	signatures := make(map[string][]byte, len(entries))
	for _, entry := range entries {
		if _, twice := signatures[entry.Signer]; twice {
			return ctx, errorsmod.Wrapf(types.ErrPQSignatureInvalid, "%s is named twice", entry.Signer)
		}
		signatures[entry.Signer] = entry.Mldsa65Signature
	}

	leaving, err := disclosing(sigTx.GetMsgs())
	if err != nil {
		return ctx, err
	}

	verified := 0
	signs := make(map[string]bool, len(signers))
	for _, signer := range signers {
		address := sdk.AccAddress(signer).String()
		signs[address] = true
		binding, bound, err := d.bindings.PQBindingOf(ctx, address)
		if err != nil {
			return ctx, err
		}
		signature, signed := signatures[address]
		switch {
		case signed && !bound:
			return ctx, errorsmod.Wrapf(types.ErrPQSignatureInvalid, "%s has no post-quantum keys bound", address)
		case !bound:
			continue
		case !signed:
			asked, err := d.asked(ctx, address, slices.Contains(leaving, address))
			if err != nil {
				return ctx, err
			}
			if !asked {
				continue
			}
			if !simulate {
				return ctx, errorsmod.Wrap(types.ErrPQSignatureRequired, address)
			}
			// An estimate of a transaction not signed yet prices the
			// signature it will need.
			ctx.GasMeter().ConsumeGas(types.PQTxSigGas, "ml-dsa-65 transaction signature")
			continue
		}
		verified++

		account, err := authante.GetSignerAcc(ctx, d.accounts, signer)
		if err != nil {
			return ctx, err
		}
		ctx.GasMeter().ConsumeGas(types.PQTxSigGas, "ml-dsa-65 transaction signature")
		// The same conditions under which the SDK verifies the first signature.
		if !simulate && !ctx.IsReCheckTx() && ctx.IsSigverifyTx() {
			// Account number 0 at genesis, as the SDK signs there.
			var number uint64
			if ctx.BlockHeight() != 0 {
				number = account.GetAccountNumber()
			}
			signBytes, err := types.PQTxSignBytes(body, raw.AuthInfoBytes, ctx.ChainID(), number)
			if err != nil {
				return ctx, err
			}
			if err := pqsig.VerifyMLDSA65(binding.Mldsa65PublicKey, signBytes, pqsig.TxContext, signature); err != nil {
				return ctx, errorsmod.Wrapf(types.ErrPQSignatureInvalid, "%s: %s", address, err)
			}
		}
		ctx.EventManager().EmitEvent(sdk.NewEvent(
			"pq_tx_signature",
			sdk.NewAttribute("signer", address),
		))
	}
	// Every entry has to have been somebody's: one naming a stranger would
	// otherwise be carried, stored and displayed without having been checked.
	if verified != len(entries) {
		return ctx, errorsmod.Wrap(types.ErrPQSignatureInvalid, "a post-quantum signature names an account that does not sign this transaction")
	}
	// An account can also be disclosed by somebody it authorised through
	// x/authz, in a transaction it does not sign. Bound, it has to sign.
	for _, address := range leaving {
		if signs[address] {
			continue
		}
		_, bound, err := d.bindings.PQBindingOf(ctx, address)
		if err != nil {
			return ctx, err
		}
		if !bound {
			continue
		}
		asked, err := d.asked(ctx, address, true)
		if err != nil {
			return ctx, err
		}
		if asked {
			return ctx, errorsmod.Wrap(types.ErrPQSignatureRequired, address)
		}
	}
	return next(ctx, tx, simulate)
}

// disclosing lists the accounts whose self-custody the messages ask for or
// confirm, including inside x/authz. The other wrappers need no look: x/group,
// x/gov and interchain accounts act only for accounts that have no key, and an
// account binds with its key.
func disclosing(msgs []sdk.Msg) ([]string, error) {
	var out []string
	for _, msg := range msgs {
		switch m := msg.(type) {
		case *selfcustodytypes.MsgRequestDisclosure:
			out = append(out, m.Account)
		case *selfcustodytypes.MsgConfirmDisclosure:
			out = append(out, m.Account)
		case *authz.MsgExec:
			inner, err := m.GetMessages()
			if err != nil {
				return nil, errorsmod.Wrap(err, "cannot inspect the messages inside MsgExec")
			}
			nested, err := disclosing(inner)
			if err != nil {
				return nil, err
			}
			out = append(out, nested...)
		}
	}
	return out, nil
}

// asked reports whether a bound account must sign twice. always is for the
// steps out of the rule, which need both signatures even while it is off.
func (d PQSignatureDecorator) asked(ctx sdk.Context, address string, always bool) (bool, error) {
	if !always {
		required, err := d.bindings.PQSignaturesRequired(ctx)
		if err != nil || !required {
			return false, err
		}
	}
	disclosed, err := d.disclosures.IsDisclosed(ctx, address)
	return !disclosed, err
}
