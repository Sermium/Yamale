package main

// Requests that change anything are signed by an account key.
//
// The API keeps no accounts and no passwords. A person is whoever holds the
// key, and what they may do is whatever the chain says that key is: staff of
// an active jeweler, its business, or simply an account. One format, shared
// with clients/sdk/src/traceabilityauth.ts and pinned by testdata/vectors.json:
//
//	yamale-traceability/v1:<purpose>:<chain id>:<subject>:<issued, unix seconds>
//
// signed as Cosmos signs (SHA-256, low-S, 64 bytes r‖s), and sent as three
// headers. The subject binds the signature to this request's content, so a
// captured signature cannot be replayed onto another body; the five-minute
// window bounds how long a replay of the same body works, and every signed
// request here is idempotent.
//
// The request also carries X-Yamale-PQ-Signature: an ML-DSA-65 signature
// (context yamale-traceability/v1) over the same bytes, by the key in the
// address's live binding (pqbinding.go). It is required for every purpose but
// pq-claim.

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/cosmos/cosmos-sdk/types/bech32"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/x/jewel/types"
)

const (
	headerKey       = "X-Yamale-Key"
	headerSignature = "X-Yamale-Signature"
	headerIssued    = "X-Yamale-Issued"

	headerPQSignature = "X-Yamale-PQ-Signature"
	maxClockSkew    = 5 * time.Minute
)

func signBytes(purpose, chainID, subject string, issued int64) []byte {
	return []byte(fmt.Sprintf("yamale-traceability/v1:%s:%s:%s:%d", purpose, chainID, subject, issued))
}

// claim is what a request's headers say about who signed it, before the
// signature is checked against the body. It is cheap, so callers use it to
// refuse strangers before reading anything large.
type claim struct {
	pub, sig []byte
	pqSig    []byte // nil when the header is absent
	issued   int64
	address  string
}

// claimed parses the three headers and the clock window, and derives the
// address the key belongs to. It does not verify the signature.
func (s *server) claimed(r *http.Request) (claim, error) {
	pub, err := base64.StdEncoding.DecodeString(r.Header.Get(headerKey))
	if err != nil || len(pub) != secp256k1.PubKeySize {
		return claim{}, errors.New("the request is not signed: " + headerKey + " must be a 33-byte public key in base64")
	}
	sig, err := base64.StdEncoding.DecodeString(r.Header.Get(headerSignature))
	if err != nil || len(sig) != 64 {
		return claim{}, errors.New("the request is not signed: " + headerSignature + " must be 64 bytes in base64")
	}
	issued, err := strconv.ParseInt(r.Header.Get(headerIssued), 10, 64)
	if err != nil {
		return claim{}, errors.New(headerIssued + " must be unix seconds")
	}
	if d := s.now().Sub(time.Unix(issued, 0)); d > maxClockSkew || d < -maxClockSkew {
		return claim{}, errors.New("the signature is more than five minutes from this server's clock; check the device's time and sign again")
	}
	var pqSig []byte
	if h := r.Header.Get(headerPQSignature); h != "" {
		pqSig, err = base64.StdEncoding.DecodeString(h)
		if err != nil || len(pqSig) != pqsig.MLDSA65SignatureSize {
			return claim{}, errors.New("the request is not signed: " + headerPQSignature + " must be a 3309-byte ML-DSA-65 signature in base64")
		}
	}
	address, err := bech32.ConvertAndEncode("yml", (&secp256k1.PubKey{Key: pub}).Address())
	if err != nil {
		return claim{}, err
	}
	return claim{pub: pub, sig: sig, pqSig: pqSig, issued: issued, address: address}, nil
}

var (
	errPqNoKey     = errors.New("this account has no post-quantum key yet: open it once in any Yamale app")
	errPqLapsed    = errors.New("this account's post-quantum claim has lapsed: open it once in any Yamale app to claim again")
	errPqUnsignedR = errors.New("this request is not signed with the account's post-quantum key")
)

// pqStoreError is a binding that could not be read (a storage or JSON fault):
// the server's failure, not the request's. refuseUnsigned answers it with a
// 500 that names nothing, the detail (a file path) going only to the log.
type pqStoreError struct{ err error }

func (e pqStoreError) Error() string { return "the post-quantum key could not be read: " + e.err.Error() }
func (e pqStoreError) Unwrap() error { return e.err }

// refuseUnsigned answers a request whose signer() or verify() failed: 401 with
// the reason, or serverFault's 500 when the binding could not be read.
func refuseUnsigned(w http.ResponseWriter, err error) {
	var store pqStoreError
	if errors.As(err, &store) {
		serverFault(w, err)
		return
	}
	refuse(w, http.StatusUnauthorized, err.Error())
}

// verify checks the claimed signatures for purpose and subject: the secp256k1
// one, and the ML-DSA-65 one by the key in the address's live binding
// (pqbinding.go). pq-claim is exempt from the second: no binding can exist
// before it, and its handler checks the binding's own ML-DSA signature. With
// --pq-signatures=optional a missing second signature is tolerated, a wrong
// one is not.
func (s *server) verify(c claim, purpose, subject string) error {
	msg := signBytes(purpose, s.chainID, subject, c.issued)
	if _, ok := types.VerifySecp256k1(c.pub, msg, c.sig); !ok {
		return errors.New("the signature does not match this request")
	}
	if purpose == "pq-claim" || (c.pqSig == nil && s.pqOptional) {
		return nil
	}
	rec, live, err := s.loadPq(c.address)
	if err != nil {
		return pqStoreError{err}
	}
	switch {
	case !live && s.pqOptional:
		return nil
	case !live && rec.State != "":
		return errPqLapsed
	case !live:
		return errPqNoKey
	case c.pqSig == nil:
		return errPqUnsignedR
	}
	if pqsig.VerifyMLDSA65(rec.Binding.MLDSA65Key, msg, pqsig.RequestContext, c.pqSig) != nil {
		return errPqUnsignedR
	}
	return nil
}

// signer returns the account that signed r for purpose. subject is a function
// of that account because one purpose, sponsorship, is about the signer's own
// address.
func (s *server) signer(r *http.Request, purpose string, subject func(address string) string) (string, error) {
	c, err := s.claimed(r)
	if err != nil {
		return "", err
	}
	if err := s.verify(c, purpose, subject(c.address)); err != nil {
		return "", err
	}
	return c.address, nil
}
