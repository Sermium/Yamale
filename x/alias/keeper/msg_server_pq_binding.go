package keeper

import (
	"context"
	"errors"

	"cosmossdk.io/collections"
	errorsmod "cosmossdk.io/errors"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/x/alias/types"
)

// BindPQKeys records the signer's post-quantum keys against its address.
//
// The checks are pqsig's, not a second implementation of them: the API, the
// custodian and the apps verify a binding with the same function, so the chain
// cannot come to accept a binding they refuse or the reverse. The address is
// the signer — the message has no other — so nobody binds keys to an account
// but the account.
//
// The fixed charge comes first. ML-DSA-65 verification is the expensive step,
// and a message that fails it must still have paid for it.
//
// First write wins. The same keys again (the same digest, whatever the
// signatures' bytes) succeed without writing, so an app that lost the answer
// to its first bind can send it again; other keys are refused, and changing
// them is governance's act (ClearPQBinding), never the owner's.
func (k msgServer) BindPQKeys(ctx context.Context, msg *types.MsgBindPQKeys) (*types.MsgBindPQKeysResponse, error) {
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	sdkCtx.GasMeter().ConsumeGas(types.PQBindGas, "ml-dsa-65 binding verification")

	if _, err := k.addressCodec.StringToBytes(msg.Signer); err != nil {
		return nil, errorsmod.Wrapf(types.ErrPQBindingInvalid, "signer %q is not an address", msg.Signer)
	}
	binding := msg.Binding()
	if err := pqsig.VerifyBinding(binding, msg.Signer); err != nil {
		return nil, errorsmod.Wrap(types.ErrPQBindingInvalid, err.Error())
	}
	digest := binding.Digest()

	existing, err := k.PQBindings.Get(ctx, msg.Signer)
	switch {
	case err == nil:
		if existing.Binding().Digest() == digest {
			return &types.MsgBindPQKeysResponse{AlreadyBound: true}, nil
		}
		return nil, types.ErrPQBindingExists
	case !errors.Is(err, collections.ErrNotFound):
		return nil, err
	}

	if err := k.PQBindings.Set(ctx, msg.Signer, types.PQBinding{
		Address:            msg.Signer,
		Secp256k1PublicKey: msg.Secp256k1PublicKey,
		XwingPublicKey:     msg.XwingPublicKey,
		Mldsa65PublicKey:   msg.Mldsa65PublicKey,
		Secp256k1Signature: msg.Secp256k1Signature,
		Mldsa65Signature:   msg.Mldsa65Signature,
		BoundHeight:        sdkCtx.BlockHeight(),
	}); err != nil {
		return nil, err
	}

	sdkCtx.EventManager().EmitEvent(sdk.NewEvent(
		"pq_binding_bound",
		sdk.NewAttribute("address", msg.Signer),
		sdk.NewAttribute("digest", digest),
	))
	return &types.MsgBindPQKeysResponse{}, nil
}

// ClearPQBinding removes an account's binding. Governance only.
//
// Governance and nobody else — not a foundation administrator, as
// assertChainAuthority would allow, and not the owner. A clear is the one way
// an account's post-quantum identity changes, and it is for keys that are lost
// or compromised: a decision taken in the open with the owner's evidence, which
// is what a governance proposal is. The reason goes into the event so that the
// chain itself records why.
//
// A missing binding is an error rather than a no-op, so a proposal naming the
// wrong address fails visibly instead of passing having done nothing.
//
// The address is looked up in its canonical form: bindings are keyed by the
// signer's address as the chain encodes it, and a proposal may spell the same
// account another way (bech32 in capitals), which must not read as "no
// binding".
func (k msgServer) ClearPQBinding(ctx context.Context, msg *types.MsgClearPQBinding) (*types.MsgClearPQBindingResponse, error) {
	if err := k.assertAuthority(msg.Authority); err != nil {
		return nil, err
	}
	if len(msg.Reason) > types.MaxPQClearReasonLength {
		return nil, errorsmod.Wrapf(sdkerrors.ErrInvalidRequest,
			"the reason is %d bytes; at most %d are recorded", len(msg.Reason), types.MaxPQClearReasonLength)
	}
	raw, err := k.addressCodec.StringToBytes(msg.Address)
	if err != nil {
		return nil, errorsmod.Wrapf(sdkerrors.ErrInvalidAddress, "address %q: %s", msg.Address, err)
	}
	address, err := k.addressCodec.BytesToString(raw)
	if err != nil {
		return nil, errorsmod.Wrapf(sdkerrors.ErrInvalidAddress, "address %q: %s", msg.Address, err)
	}

	existing, err := k.PQBindings.Get(ctx, address)
	switch {
	case errors.Is(err, collections.ErrNotFound):
		return nil, errorsmod.Wrapf(types.ErrPQBindingNotFound, "%s", address)
	case err != nil:
		return nil, err
	}
	if err := k.PQBindings.Remove(ctx, address); err != nil {
		return nil, err
	}

	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent(
		"pq_binding_cleared",
		sdk.NewAttribute("address", address),
		sdk.NewAttribute("digest", existing.Binding().Digest()),
		sdk.NewAttribute("reason", msg.Reason),
	))
	return &types.MsgClearPQBindingResponse{}, nil
}
