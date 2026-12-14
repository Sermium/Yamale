package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/cosmos/cosmos-sdk/crypto/keys/secp256k1"
	"github.com/cosmos/cosmos-sdk/types/bech32"
	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
)

type secp256k1PrivKey = secp256k1.PrivKey

const testChain = "yamale-test-1"

var testNow = time.Unix(1_790_000_000, 0)

type fakeChain struct {
	js  []Jeweler
	err error
}

func (f fakeChain) Jewelers(context.Context) ([]Jeweler, error) { return f.js, f.err }

// fakeBindings is the chain's x/alias bindings: what it holds, a failure to
// answer, and how many times it was asked.
type fakeBindings struct {
	held  map[string]pqsig.Binding
	err   error
	calls int
}

func (f *fakeBindings) Lookup(_ context.Context, address string) (pqsig.Binding, bool, error) {
	f.calls++
	if f.err != nil {
		return pqsig.Binding{}, false, f.err
	}
	b, ok := f.held[address]
	return b, ok, nil
}

func testServer(t *testing.T, js ...Jeweler) *server {
	t.Helper()
	return &server{dir: t.TempDir(), chainID: testChain, chain: fakeChain{js: js}, fetch: newFetcher(""), now: func() time.Time { return testNow }, pqOptional: true,
		pqChain: &fakeBindings{held: map[string]pqsig.Binding{}}}
}

// onChain is the test server's fake chain of bindings.
func onChain(s *server) *fakeBindings { return s.pqChain.(*fakeBindings) }

func testKey(label string) *secp256k1.PrivKey {
	sum := sha256.Sum256([]byte("traceabilityapi-test:" + label))
	return &secp256k1.PrivKey{Key: sum[:]}
}

func addrOf(k *secp256k1.PrivKey) string {
	s, err := bech32.ConvertAndEncode("yml", k.PubKey().Address())
	if err != nil {
		panic(err)
	}
	return s
}

func hashHex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func sign(t *testing.T, r *http.Request, k *secp256k1.PrivKey, purpose, subject string, issued int64) *http.Request {
	t.Helper()
	sig, err := k.Sign(signBytes(purpose, testChain, subject, issued))
	require.NoError(t, err)
	r.Header.Set(headerKey, base64.StdEncoding.EncodeToString(k.PubKey().Bytes()))
	r.Header.Set(headerSignature, base64.StdEncoding.EncodeToString(sig))
	r.Header.Set(headerIssued, strconv.FormatInt(issued, 10))
	return r
}

func request(method, path string, body []byte) *http.Request {
	return httptest.NewRequest(method, path, bytes.NewReader(body))
}

func serve(s *server, r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, r)
	return w
}

func activeJeweler(id string, business *secp256k1.PrivKey, staff ...*secp256k1.PrivKey) Jeweler {
	j := Jeweler{ID: id, Name: "Maison " + id, Business: addrOf(business), Status: "JEWELER_ACTIVE"}
	for _, k := range staff {
		j.Staff = append(j.Staff, addrOf(k))
	}
	return j
}

// signPQ adds the ML-DSA-65 signature of seed's key to a request sign() signed.
func signPQ(t *testing.T, r *http.Request, seed []byte, purpose, subject string, issued int64) *http.Request {
	t.Helper()
	_, _, priv := pqsigtest.Keys(seed)
	sig := pqsigtest.Sign(priv, signBytes(purpose, testChain, subject, issued), pqsig.RequestContext)
	r.Header.Set(headerPQSignature, base64.StdEncoding.EncodeToString(sig))
	return r
}

// bindPq stores k's binding to seed's keys in the file store, in the given
// state: pending, or active as part 3's activation left it.
func bindPq(t *testing.T, s *server, k *secp256k1PrivKey, seed []byte, state string, expiresAt int64) {
	t.Helper()
	rec := pqRecord{Binding: pqsigtest.SignBinding(k, seed), State: state, ClaimedAt: s.now().Unix(), ExpiresAt: expiresAt}
	if state == pqStateActive {
		rec.ActivatedAt = s.now().Unix()
	}
	require.NoError(t, s.savePq(rec))
}

// bindOnChain binds k to seed's keys on the (fake) chain, as MsgBindPQKeys does.
func bindOnChain(s *server, k *secp256k1PrivKey, seed []byte) pqsig.Binding {
	b := pqsigtest.SignBinding(k, seed)
	onChain(s).held[b.Address] = b
	return b
}
