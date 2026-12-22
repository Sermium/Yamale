package types

import (
	"errors"

	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	txtypes "github.com/cosmos/cosmos-sdk/types/tx"
	"google.golang.org/protobuf/encoding/protowire"
)

const (
	// PQTxSigGas is charged for each post-quantum signature of a transaction,
	// before it is verified.
	//
	// ML-DSA-65 verification measured 0.23 ms against 0.38 ms for secp256k1,
	// which the SDK prices at 1,000, so this is generous. The signature's real
	// price is its size: 3.3 KB at the ordinary cost per byte.
	PQTxSigGas uint64 = 10000

	// PQTxSignaturesTypeURL names the extension in a transaction body.
	PQTxSignaturesTypeURL = "/blockchain.alias.v1.PQTxSignatures"

	// txBodyExtensionOptions is TxBody.extension_options' field number.
	txBodyExtensionOptions protowire.Number = 1023
)

var (
	errPQTxSigsNotLast   = errors.New("the post-quantum signatures must appear once, as the last field of the transaction body")
	errPQTxSigsMalformed = errors.New("the transaction body does not parse")
)

// SplitPQTxSignatures separates a transaction body from the post-quantum
// signatures at its end. It returns the body the signatures were made over and
// the signatures, or the whole body and nil when it carries none.
//
// It works on the bytes as they were broadcast and never re-encodes them. A
// signature over a re-encoding would depend on two encoders agreeing, and on a
// chain a disagreement between two nodes is a halt. That is also why the
// extension has to be last: the signed body is then simply what comes before.
func SplitPQTxSignatures(body []byte) ([]byte, *PQTxSignatures, error) {
	for at := 0; at < len(body); {
		num, typ, n := protowire.ConsumeTag(body[at:])
		if n < 0 {
			return nil, nil, errPQTxSigsMalformed
		}
		size := protowire.ConsumeFieldValue(num, typ, body[at+n:])
		if size < 0 {
			return nil, nil, errPQTxSigsMalformed
		}
		end := at + n + size
		if num == txBodyExtensionOptions && typ == protowire.BytesType {
			value, _ := protowire.ConsumeBytes(body[at+n:])
			var option codectypes.Any
			if err := option.Unmarshal(value); err != nil {
				return nil, nil, errPQTxSigsMalformed
			}
			if option.TypeUrl == PQTxSignaturesTypeURL {
				if end != len(body) {
					return nil, nil, errPQTxSigsNotLast
				}
				var sigs PQTxSignatures
				if err := sigs.Unmarshal(option.Value); err != nil {
					return nil, nil, errPQTxSigsMalformed
				}
				return body[:at], &sigs, nil
			}
		}
		at = end
	}
	return body, nil, nil
}

// PQTxSignBytes is what a post-quantum transaction signature signs: the
// protobuf SignDoc, exactly as SIGN_MODE_DIRECT builds it, of the transaction
// before the signatures were attached.
func PQTxSignBytes(body, authInfo []byte, chainID string, accountNumber uint64) ([]byte, error) {
	return (&txtypes.SignDoc{
		BodyBytes:     body,
		AuthInfoBytes: authInfo,
		ChainId:       chainID,
		AccountNumber: accountNumber,
	}).Marshal()
}
