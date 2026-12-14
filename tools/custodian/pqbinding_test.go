package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cloudflare/circl/sign/mldsa/mldsa65"
	cosmossecp "github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
	"yamale/blockchain/recovery"
)

const (
	msgUnsigned  = "this request is not signed with the account's post-quantum key"
	msgNoBinding = "this account has no post-quantum key yet"
	msgDown      = "the post-quantum key registry did not answer; try again"
)

type fakeBindings struct {
	keys map[string][]byte
	down bool
}

func (f *fakeBindings) MLDSAKey(_ context.Context, address string) ([]byte, error) {
	if f.down {
		return nil, errRegistryDown
	}
	k, ok := f.keys[address]
	if !ok {
		return nil, errNoBinding
	}
	return k, nil
}

func bytesOf32(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

// pqPair is a reset pair whose services both require the second signature.
type pqPair struct {
	*resetPair
	fake *fakeBindings
	priv *mldsa65.PrivateKey
}

func newPQPair(t *testing.T) *pqPair {
	t.Helper()
	p := newResetPair(t)
	_, pub, priv := pqsigtest.Keys(bytesOf32(0xC3))
	f := &fakeBindings{keys: map[string][]byte{p.address: pub.Bytes()}}
	for _, sv := range []*service{p.custodian, p.recovery} {
		sv.server.pqRequired = true
		sv.server.pqBindings = f
	}
	return &pqPair{resetPair: p, fake: f, priv: priv}
}

// depositReq builds the custodian's reset deposit; priv, when set, adds the
// ML-DSA-65 signature over the same digest.
func (p *pqPair) depositReq(t *testing.T, priv *mldsa65.PrivateKey) resetDepositRequest {
	t.Helper()
	ct, nonce, half := make([]byte, 48), make([]byte, 12), make([]byte, 32)
	issued := p.custodian.clock.Unix()
	payload := append(append(append([]byte(recovery.RoleCustodian), ct...), nonce...), half...)
	pub := p.key.PubKey().SerializeCompressed()
	req := resetDepositRequest{Email: resetMail, Ciphertext: ct, Nonce: nonce, Half: half,
		keySigned: keySigned{PubKey: pub, Issued: issued, Signature: signKey(t, p.key, "deposit", resetMail, "", issued, payload)}}
	if priv != nil {
		d := keySignedDigest("deposit", resetMail, "", pub, issued, payload)
		req.MLDSA65Signature = pqsigtest.Sign(priv, d[:], pqsig.CustodianContext)
	}
	return req
}

func errorOf(body map[string]any) string { s, _ := body["error"].(string); return s }

func TestADepositWithBothSignaturesIsStored(t *testing.T) {
	p := newPQPair(t)
	status, body := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", p.depositReq(t, p.priv), nil)
	require.Equal(t, http.StatusOK, status, body)
}

func TestADepositWithoutTheSecondSignatureIsRefused(t *testing.T) {
	p := newPQPair(t)
	status, body := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", p.depositReq(t, nil), nil)
	require.Equal(t, http.StatusUnauthorized, status)
	require.Equal(t, msgUnsigned, errorOf(body))
}

func TestADepositSignedByAnotherMLDSAKeyIsRefused(t *testing.T) {
	p := newPQPair(t)
	_, _, other := pqsigtest.Keys(bytesOf32(0xD4))
	status, body := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", p.depositReq(t, other), nil)
	require.Equal(t, http.StatusUnauthorized, status)
	require.Equal(t, msgUnsigned, errorOf(body))
}

func TestAnAccountWithNoBindingIsRefused(t *testing.T) {
	p := newPQPair(t)
	p.fake.keys = map[string][]byte{}
	status, body := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", p.depositReq(t, p.priv), nil)
	require.Equal(t, http.StatusUnauthorized, status)
	require.Contains(t, errorOf(body), msgNoBinding)
}

func TestARegistryThatDoesNotAnswerIs503(t *testing.T) {
	p := newPQPair(t)
	p.fake.down = true
	status, body := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", p.depositReq(t, p.priv), nil)
	require.Equal(t, http.StatusServiceUnavailable, status)
	require.Equal(t, msgDown, errorOf(body))
}

func TestStatusAndCancelNeedTheSecondSignature(t *testing.T) {
	p := newPQPair(t)
	p.deposit2(t)
	p.start(t, resetID, p.code(t))
	issued := p.custodian.clock.Unix()
	pub := p.key.PubKey().SerializeCompressed()
	pq := func(purpose, id string) []byte {
		d := keySignedDigest(purpose, resetMail, id, pub, issued, nil)
		return pqsigtest.Sign(p.priv, d[:], pqsig.CustodianContext)
	}
	status := keySigned{PubKey: pub, Issued: issued, Signature: signKey(t, p.key, "status", resetMail, "", issued, nil)}
	st, body := call(t, p.custodian.server.handleResetStatus, "/v1/reset/status", resetStatusRequest{Email: resetMail, keySigned: status}, nil)
	require.Equal(t, http.StatusUnauthorized, st)
	require.Equal(t, msgUnsigned, errorOf(body))
	status.MLDSA65Signature = pq("status", "")
	st, body = call(t, p.custodian.server.handleResetStatus, "/v1/reset/status", resetStatusRequest{Email: resetMail, keySigned: status}, nil)
	require.Equal(t, http.StatusOK, st, body)

	cancel := keySigned{PubKey: pub, Issued: issued, Signature: signKey(t, p.key, "cancel", resetMail, resetID, issued, nil)}
	st, body = call(t, p.custodian.server.handleResetCancel, "/v1/reset/cancel", resetCancelRequest{Email: resetMail, ID: resetID, keySigned: cancel}, nil)
	require.Equal(t, http.StatusUnauthorized, st)
	require.Equal(t, msgUnsigned, errorOf(body))
	cancel.MLDSA65Signature = pq("cancel", resetID)
	var out map[string]bool
	st, body = call(t, p.custodian.server.handleResetCancel, "/v1/reset/cancel", resetCancelRequest{Email: resetMail, ID: resetID, keySigned: cancel}, &out)
	require.Equal(t, http.StatusOK, st, body)
	require.True(t, out["cancelled"])
}

// deposit2 stores the reset copy at both services with both signatures.
func (p *pqPair) deposit2(t *testing.T) {
	t.Helper()
	for _, sv := range []*service{p.custodian, p.recovery} {
		ct, nonce, half := make([]byte, 48), make([]byte, 12), make([]byte, 32)
		issued := sv.clock.Unix()
		payload := append(append(append([]byte(sv.server.role), ct...), nonce...), half...)
		pub := p.key.PubKey().SerializeCompressed()
		d := keySignedDigest("deposit", resetMail, "", pub, issued, payload)
		status, body := call(t, sv.server.handleResetDeposit, "/v1/reset/deposit", resetDepositRequest{
			Email: resetMail, Ciphertext: ct, Nonce: nonce, Half: half,
			keySigned: keySigned{PubKey: pub, Issued: issued, Signature: signKey(t, p.key, "deposit", resetMail, "", issued, payload),
				MLDSA65Signature: pqsigtest.Sign(p.priv, d[:], pqsig.CustodianContext)},
		}, nil)
		require.Equal(t, http.StatusOK, status, body)
	}
}

func TestASignedInPasswordChangeNeedsTheSecondSignature(t *testing.T) {
	p := newPQPair(t)
	holdings, err := recovery.Protect(p.key.Serialize(), resetNewPassword)
	require.NoError(t, err)
	var h recovery.Holding
	for _, x := range holdings {
		if x.Role == recovery.RoleCustodian {
			h = x
		}
	}
	sig, err := recovery.SignDeposit(p.key, resetMail, h.Role, h)
	require.NoError(t, err)
	deposit := Deposit{Email: resetMail, Password: resetNewPassword, PubKey: p.key.PubKey().SerializeCompressed(), Holding: h, Signature: sig}
	nonce := strings.Repeat("n", 24)
	issued := p.custodian.clock.Unix()
	proof := &factorProof{Factor: "email", Nonce: nonce, Issued: issued, Answer: p.custodian.server.codes.code(resetMail, nonce, issued)}

	status, body := call(t, p.custodian.server.handlePassword, "/v1/password", passwordRequest{Deposit: deposit, Current: resetOldPassword, Proof: proof}, nil)
	require.Equal(t, http.StatusUnauthorized, status, body)
	require.Equal(t, msgUnsigned, errorOf(body))

	d := recovery.DepositDigest(resetMail, recovery.RoleCustodian, deposit.PubKey, h)
	deposit.MLDSA65Signature = pqsigtest.Sign(p.priv, d[:], pqsig.CustodianContext)
	// The same code still works: the refused attempt did not spend it.
	status, body = call(t, p.custodian.server.handlePassword, "/v1/password", passwordRequest{Deposit: deposit, Current: resetOldPassword, Proof: proof}, nil)
	require.Equal(t, http.StatusOK, status, body)
}

func TestRegistrationNeedsNoSecondSignature(t *testing.T) {
	sv := newService(t, recovery.RoleCustodian)
	sv.server.pqRequired = true
	sv.server.pqBindings = &fakeBindings{}
	p := newResetPair(t) // for a key; enrol on sv with a different email
	holdings, err := recovery.Protect(p.key.Serialize(), resetOldPassword)
	require.NoError(t, err)
	for _, h := range holdings {
		if h.Role != recovery.RoleCustodian {
			continue
		}
		sig, err := recovery.SignDeposit(p.key, "new@example.org", h.Role, h)
		require.NoError(t, err)
		_, err = sv.server.Enrol(Deposit{Email: "new@example.org", Password: resetOldPassword,
			PubKey: p.key.PubKey().SerializeCompressed(), Holding: h, Signature: sig})
		require.NoError(t, err)
	}
}

func TestWhenOptionalAnUnsignedRequestPassesAndAWrongOneDoesNot(t *testing.T) {
	p := newPQPair(t)
	for _, sv := range []*service{p.custodian, p.recovery} {
		sv.server.pqRequired = false
	}
	status, body := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", p.depositReq(t, nil), nil)
	require.Equal(t, http.StatusOK, status, body)
	_, _, other := pqsigtest.Keys(bytesOf32(0xD4))
	status, body = call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", p.depositReq(t, other), nil)
	require.Equal(t, http.StatusUnauthorized, status)
	require.Equal(t, msgUnsigned, errorOf(body))
}

func TestAPIBindings(t *testing.T) {
	key := &cosmossecp.PrivKey{Key: bytesOf32(0x11)}
	binding := pqsigtest.SignBinding(key, bytesOf32(0xC3))
	_, pub, _ := pqsigtest.Keys(bytesOf32(0xC3))
	other := pqsigtest.SignBinding(&cosmossecp.PrivKey{Key: bytesOf32(0x22)}, bytesOf32(0xC3))

	serve := func(h http.HandlerFunc) *apiBindings {
		srv := httptest.NewServer(h)
		t.Cleanup(srv.Close)
		return newAPIBindings(srv.URL + "/")
	}
	// The handler runs on the server's goroutine: it records the path, and the
	// test asserts on it after the request, where require may stop the test.
	var asked atomic.Value
	answer := func(b pqsig.Binding) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			asked.Store(r.URL.Path)
			_ = json.NewEncoder(w).Encode(map[string]any{"binding": b, "state": "active"})
		}
	}
	ctx := context.Background()

	got, err := serve(answer(binding)).MLDSAKey(ctx, binding.Address)
	require.NoError(t, err)
	require.Equal(t, pub.Bytes(), got)
	require.Equal(t, "/v1/pq/binding/"+binding.Address, asked.Load())

	_, err = serve(func(w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) }).MLDSAKey(ctx, binding.Address)
	require.ErrorIs(t, err, errNoBinding)

	_, err = serve(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) }).MLDSAKey(ctx, binding.Address)
	require.ErrorIs(t, err, errRegistryDown)

	asked.Store("")
	_, err = serve(answer(other)).MLDSAKey(ctx, binding.Address)
	require.Equal(t, "/v1/pq/binding/"+binding.Address, asked.Load())
	require.Equal(t, errRegistryDown, err, "the client sees the plain message, not the verification detail")
	require.Equal(t, msgDown, err.Error())

	slow := serve(func(w http.ResponseWriter, r *http.Request) { time.Sleep(500 * time.Millisecond) })
	slow.client.Timeout = 50 * time.Millisecond
	_, err = slow.MLDSAKey(ctx, binding.Address)
	require.ErrorIs(t, err, errRegistryDown)
}

// A refused or unanswered request must not burn the reset ticket.
func TestARefusedPasswordChangeDoesNotSpendTheTicket(t *testing.T) {
	p := newPQPair(t)
	p.deposit2(t)
	p.start(t, resetID, p.code(t))
	*p.custodian.clock = p.custodian.clock.Add(ResetDelay + time.Minute)
	var c resetClaimResponse
	status, body := call(t, p.custodian.server.handleResetClaim, "/v1/reset/claim", resetClaimRequest{Email: resetMail, ID: resetID, resetProof: p.code(t)}, &c)
	require.Equal(t, http.StatusOK, status, body)

	holdings, err := recovery.Protect(p.key.Serialize(), resetNewPassword)
	require.NoError(t, err)
	var h recovery.Holding
	for _, x := range holdings {
		if x.Role == recovery.RoleCustodian {
			h = x
		}
	}
	sig, err := recovery.SignDeposit(p.key, resetMail, h.Role, h)
	require.NoError(t, err)
	deposit := Deposit{Email: resetMail, Password: resetNewPassword, PubKey: p.key.PubKey().SerializeCompressed(), Holding: h, Signature: sig}
	d := recovery.DepositDigest(resetMail, recovery.RoleCustodian, deposit.PubKey, h)
	deposit.MLDSA65Signature = pqsigtest.Sign(p.priv, d[:], pqsig.CustodianContext)
	req := passwordRequest{Deposit: deposit, ID: resetID, Ticket: c.Ticket}

	p.fake.down = true
	status, body = call(t, p.custodian.server.handlePassword, "/v1/password", req, nil)
	require.Equal(t, http.StatusServiceUnavailable, status)
	require.Equal(t, msgDown, errorOf(body))

	unsigned := req
	unsigned.MLDSA65Signature = nil
	p.fake.down = false
	status, body = call(t, p.custodian.server.handlePassword, "/v1/password", unsigned, nil)
	require.Equal(t, http.StatusUnauthorized, status)
	require.Equal(t, msgUnsigned, errorOf(body))

	status, body = call(t, p.custodian.server.handlePassword, "/v1/password", req, nil)
	require.Equal(t, http.StatusOK, status, body)
}
