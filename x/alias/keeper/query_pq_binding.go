package keeper

import (
	"context"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"yamale/blockchain/x/alias/types"
)

// PQBinding is a placeholder until the keeper logic lands.
func (q queryServer) PQBinding(_ context.Context, _ *types.QueryPQBindingRequest) (*types.QueryPQBindingResponse, error) {
	return nil, status.Error(codes.Unimplemented, "PQBinding is not implemented yet")
}

// PQBindings is a placeholder until the keeper logic lands.
func (q queryServer) PQBindings(_ context.Context, _ *types.QueryPQBindingsRequest) (*types.QueryPQBindingsResponse, error) {
	return nil, status.Error(codes.Unimplemented, "PQBindings is not implemented yet")
}
