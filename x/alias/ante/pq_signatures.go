// Package ante holds x/alias's part of the ante chain: the post-quantum half of
// a transaction's signatures
// (docs/superpowers/specs/2026-12-22-pq-step4-part5-transaction-signatures-design.md).
package ante

import (
	"context"

	errorsmod "cosmossdk.io/errors"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"
	authante "github.com/cosmos/cosmos-sdk/x/auth/ante"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/x/alias/types"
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
// It must run after the SDK's signature verification. By then the transaction
// has paid its fee, its classic signatures hold and its sequence is right, so
// nobody can make a node verify post-quantum signatures for free, and this
// decorator need not check the sequence again: it is inside the signed bytes.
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

	verified := 0
	for _, signer := range signers {
		account, err := authante.GetSignerAcc(ctx, d.accounts, signer)
		if err != nil {
			return ctx, err
		}
		address := account.GetAddress().String()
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
			asked, err := d.asked(ctx, address)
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
	return next(ctx, tx, simulate)
}

// asked reports whether a bound account must sign twice.
func (d PQSignatureDecorator) asked(ctx sdk.Context, address string) (bool, error) {
	required, err := d.bindings.PQSignaturesRequired(ctx)
	if err != nil || !required {
		return false, err
	}
	disclosed, err := d.disclosures.IsDisclosed(ctx, address)
	return !disclosed, err
}
