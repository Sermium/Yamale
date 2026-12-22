package keeper

import (
	"context"
	"errors"

	"cosmossdk.io/collections"

	"yamale/blockchain/x/alias/types"
)

// PQBindingOf returns the post-quantum keys an account has bound. The address
// is in its canonical form, which is how bindings are keyed.
func (k Keeper) PQBindingOf(ctx context.Context, address string) (types.PQBinding, bool, error) {
	binding, err := k.PQBindings.Get(ctx, address)
	if errors.Is(err, collections.ErrNotFound) {
		return types.PQBinding{}, false, nil
	}
	if err != nil {
		return types.PQBinding{}, false, err
	}
	return binding, true, nil
}

// PQSignaturesRequired reports whether a bound account must sign its
// transactions with its post-quantum key too.
func (k Keeper) PQSignaturesRequired(ctx context.Context) (bool, error) {
	params, err := k.Params.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		return false, nil
	}
	return params.PqSignaturesRequired, err
}
