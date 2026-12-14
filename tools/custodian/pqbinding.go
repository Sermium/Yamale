package main

// Post-quantum step 4 part 3: a request signed by the account key carries an
// ML-DSA-65 signature too, by the key the account bound at the traceability
// API (docs/superpowers/specs/2026-12-14-pq-step4-part3-dual-signatures-design.md).
// The custodian keeps no copy of the bindings: it asks the API, re-verifies
// what it is told, and refuses when the API does not answer.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"yamale/blockchain/pqsig"
)

var (
	errNoBinding    = errors.New("this account has no post-quantum key yet: open it once in any Yamale app")
	errRegistryDown = errors.New("the post-quantum key registry did not answer; try again")
	errPqUnsigned   = errors.New("this request is not signed with the account's post-quantum key")
)

// bindingSource gives the ML-DSA-65 key of an address's live binding,
// errNoBinding when it has none, and errRegistryDown when it cannot tell.
type bindingSource interface {
	MLDSAKey(ctx context.Context, address string) ([]byte, error)
}

// apiBindings asks the traceability API: GET <base>/v1/pq/binding/<address>.
type apiBindings struct {
	base   string
	client *http.Client
}

func newAPIBindings(base string) *apiBindings {
	return &apiBindings{base: strings.TrimRight(base, "/"), client: &http.Client{Timeout: 5 * time.Second}}
}

func (a *apiBindings) MLDSAKey(ctx context.Context, address string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.base+"/v1/pq/binding/"+address, nil)
	if err != nil {
		return nil, errRegistryDown
	}
	res, err := a.client.Do(req)
	if err != nil {
		return nil, errRegistryDown
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return nil, errNoBinding
	default:
		return nil, errRegistryDown
	}
	var view struct {
		Binding pqsig.Binding `json:"binding"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&view); err != nil {
		return nil, errRegistryDown
	}
	// Re-verified: an answer that is not the account's own signed binding
	// cannot introduce a key the account never signed.
	if err := pqsig.VerifyBinding(view.Binding, address); err != nil {
		log.Printf("pq binding for %s refused: %v", address, err)
		return nil, errRegistryDown
	}
	return view.Binding.MLDSA65Key, nil
}

// checkPQ applies the rule to one signed request. digest is what the
// secp256k1 signature signed; sig is the request's mldsa65_signature.
func (s *server) checkPQ(ctx context.Context, address string, digest []byte, sig []byte) error {
	if len(sig) == 0 && !s.pqRequired {
		return nil
	}
	if s.pqBindings == nil {
		if s.pqRequired {
			return errRegistryDown
		}
		return nil
	}
	key, err := s.pqBindings.MLDSAKey(ctx, address)
	switch {
	case errors.Is(err, errNoBinding) && !s.pqRequired:
		return nil
	case err != nil:
		return err
	case len(sig) == 0:
		return errPqUnsigned
	}
	if pqsig.VerifyMLDSA65(key, digest, pqsig.CustodianContext, sig) != nil {
		return errPqUnsigned
	}
	return nil
}

// pqStatus is the HTTP status for an error from checkPQ.
func pqStatus(err error) int {
	if errors.Is(err, errRegistryDown) {
		return http.StatusServiceUnavailable
	}
	return http.StatusUnauthorized
}
