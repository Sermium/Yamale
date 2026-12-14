package keeper

import (
	"context"
	"errors"

	"cosmossdk.io/collections"
	"github.com/cosmos/cosmos-sdk/types/query"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"yamale/blockchain/x/alias/types"
)

// PQBinding returns the post-quantum keys bound to one account, or NotFound.
//
// NotFound is a real answer, and the services reading it treat it as one: the
// account has not bound keys on chain, so whatever they hold for it is at most
// a pending claim. A store failure is Internal, never NotFound, because a
// reader that took a failed lookup for "unbound" would accept a claim the chain
// may already contradict.
func (q queryServer) PQBinding(ctx context.Context, req *types.QueryPQBindingRequest) (*types.QueryPQBindingResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	if _, err := q.addressCodec.StringToBytes(req.Address); err != nil {
		return nil, status.Error(codes.InvalidArgument, "invalid address")
	}
	// q.Keeper, because the PQBindings method below shadows the field.
	binding, err := q.Keeper.PQBindings.Get(ctx, req.Address)
	switch {
	case errors.Is(err, collections.ErrNotFound):
		return nil, status.Error(codes.NotFound, types.ErrPQBindingNotFound.Error())
	case err != nil:
		return nil, status.Error(codes.Internal, err.Error())
	}
	return &types.QueryPQBindingResponse{Binding: binding}, nil
}

// PQBindings lists every binding, paginated, in address order. The public
// record that lets a third party check an account's keys without asking us.
func (q queryServer) PQBindings(ctx context.Context, req *types.QueryPQBindingsRequest) (*types.QueryPQBindingsResponse, error) {
	if req == nil {
		return nil, status.Error(codes.InvalidArgument, "empty request")
	}
	bindings, page, err := query.CollectionPaginate(
		ctx,
		q.Keeper.PQBindings,
		req.Pagination,
		func(_ string, b types.PQBinding) (types.PQBinding, error) { return b, nil },
	)
	if err != nil {
		return nil, status.Error(codes.Internal, err.Error())
	}
	return &types.QueryPQBindingsResponse{Bindings: bindings, Pagination: page}, nil
}
