package types

import "yamale/blockchain/pqsig"

const (
	// PQBindGas is charged by MsgBindPQKeys before anything is verified.
	//
	// A fixed constant rather than a parameter, because what it prices is fixed:
	// one ML-DSA-65 verification over a message of known size, plus a secp256k1
	// one. It is charged first so that a message whose signatures fail still pays
	// for the work of finding that out — otherwise the cheapest transaction on the
	// chain would be a binding built to fail at the most expensive step.
	PQBindGas uint64 = 400000

	// MaxPQClearReasonLength bounds the reason a governance clear records in its
	// event. The reason is evidence for whoever reads the chain later, not a
	// document store.
	MaxPQClearReasonLength = 512
)

// Binding is the message's binding as pqsig checks it. The address is the
// signer's: the message has no separate address field, so a binding can only
// ever be offered for the account that signed the transaction carrying it.
func (m MsgBindPQKeys) Binding() pqsig.Binding {
	return pqsig.Binding{
		Address:      m.Signer,
		Secp256k1Key: m.Secp256k1PublicKey,
		XWingKey:     m.XwingPublicKey,
		MLDSA65Key:   m.Mldsa65PublicKey,
		Secp256k1Sig: m.Secp256k1Signature,
		MLDSA65Sig:   m.Mldsa65Signature,
	}
}

// Binding is the stored record as pqsig checks it, so genesis validation and a
// comparison by digest read the same bytes the handler verified.
func (b PQBinding) Binding() pqsig.Binding {
	return pqsig.Binding{
		Address:      b.Address,
		Secp256k1Key: b.Secp256k1PublicKey,
		XWingKey:     b.XwingPublicKey,
		MLDSA65Key:   b.Mldsa65PublicKey,
		Secp256k1Sig: b.Secp256k1Signature,
		MLDSA65Sig:   b.Mldsa65Signature,
	}
}
