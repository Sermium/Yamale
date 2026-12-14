package keeper

import (
	"context"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"

	"yamale/blockchain/x/alias/types"
)

// BindPQKeys is a placeholder until the keeper logic lands.
func (m msgServer) BindPQKeys(_ context.Context, _ *types.MsgBindPQKeys) (*types.MsgBindPQKeysResponse, error) {
	return nil, status.Error(codes.Unimplemented, "BindPQKeys is not implemented yet")
}

// ClearPQBinding is a placeholder until the keeper logic lands.
func (m msgServer) ClearPQBinding(_ context.Context, _ *types.MsgClearPQBinding) (*types.MsgClearPQBindingResponse, error) {
	return nil, status.Error(codes.Unimplemented, "ClearPQBinding is not implemented yet")
}
