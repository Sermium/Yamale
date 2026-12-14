package main

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	gateway "github.com/cosmos/gogogateway"
	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig"
	"yamale/blockchain/pqsig/pqsigtest"
	aliastypes "yamale/blockchain/x/alias/types"
)

// testBinding binds the keys of a filler seed to k's address, signed with both
// keys exactly as the apps sign.
func testBinding(t *testing.T, k *secp256k1PrivKey, fill byte) pqBinding {
	t.Helper()
	return pqsigtest.SignBinding(k, bytesOf(32, fill))
}

func bytesOf(n int, fill byte) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = fill
	}
	return out
}

// claimPq claims b with the request signed by k, as the apps do.
func claimPq(t *testing.T, s *server, k *secp256k1PrivKey, b pqBinding) int {
	t.Helper()
	body, _ := json.Marshal(b)
	r := sign(t, request(http.MethodPost, "/v1/pq/binding", body), k, "pq-claim", b.Address+"."+b.Digest(), s.now().Unix())
	return serve(s, r).Code
}

func readPq(t *testing.T, s *server, address string) (int, pqView) {
	t.Helper()
	w := serve(s, request(http.MethodGet, "/v1/pq/binding/"+address, nil))
	var v pqView
	if w.Code == http.StatusOK {
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), &v))
	}
	return w.Code, v
}

// readOnChain is the read route's on_chain field for address; it fails the
// test when the field is missing or not a boolean.
func readOnChain(t *testing.T, s *server, address string) bool {
	t.Helper()
	w := serve(s, request(http.MethodGet, "/v1/pq/binding/"+address, nil))
	require.Equal(t, http.StatusOK, w.Code)
	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &raw))
	require.Contains(t, raw, "on_chain")
	var onChain bool
	require.NoError(t, json.Unmarshal(raw["on_chain"], &onChain))
	return onChain
}

// A clock the test moves.
func movingClock(s *server) func(time.Duration) {
	now := testNow
	s.now = func() time.Time { return now }
	return func(d time.Duration) { now = now.Add(d) }
}

func TestAClaimIsPendingUntilItIsBoundOnChain(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k := testKey("pq-owner")
	b := testBinding(t, k, 1)

	code, _ := readPq(t, s, b.Address)
	require.Equal(t, http.StatusNotFound, code)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, b))
	code, v := readPq(t, s, b.Address)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, pqStatePending, v.State)
	require.Equal(t, testNow.Add(7*24*time.Hour).Unix(), v.ExpiresAt)
	require.Equal(t, b, v.Binding)

	// Claimed again, the same keys renew the claim.
	advance(3 * 24 * time.Hour)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, b))
	_, v = readPq(t, s, b.Address)
	require.Equal(t, testNow.Add(10*24*time.Hour).Unix(), v.ExpiresAt)

	// The account binds the keys on chain (MsgBindPQKeys).
	onChain(s).held[b.Address] = b
	_, v = readPq(t, s, b.Address)
	require.Equal(t, pqStateActive, v.State)
	require.Zero(t, v.ExpiresAt)

	// Bound on chain is for good: a year on, long after the claim lapsed, it
	// is still there, and other keys are refused.
	advance(365 * 24 * time.Hour)
	code, _ = readPq(t, s, b.Address)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, http.StatusConflict, claimPq(t, s, k, testBinding(t, k, 9)))
	require.Equal(t, http.StatusOK, claimPq(t, s, k, b), "the same keys are simply answered")
}

func TestADifferentClaimWaitsForTheFirstToLapse(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k := testKey("pq-two-devices")
	first, second := testBinding(t, k, 1), testBinding(t, k, 2)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, first))
	require.Equal(t, http.StatusConflict, claimPq(t, s, k, second))

	advance(7*24*time.Hour + time.Second)
	code, _ := readPq(t, s, first.Address)
	require.Equal(t, http.StatusNotFound, code, "an expired claim is as if nothing were bound")
	require.Equal(t, http.StatusOK, claimPq(t, s, k, second))
	_, v := readPq(t, s, second.Address)
	require.Equal(t, second.Digest(), v.Binding.Digest())
}

// A copy that can never finish its back-up (its password was changed
// elsewhere) must not hold the address for ever: a binding is pending for at
// most 30 days from its first claim, renewals included, and after that the
// same binding is refused while any other can be claimed.
func TestAPendingClaimEndsThirtyDaysAfterItWasFirstMade(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k := testKey("pq-stale-copy")
	stale, other := testBinding(t, k, 1), testBinding(t, k, 2)
	limit := testNow.Add(30 * 24 * time.Hour).Unix()

	require.Equal(t, http.StatusOK, claimPq(t, s, k, stale))
	for range 3 { // renewed every six days
		advance(6 * 24 * time.Hour)
		require.Equal(t, http.StatusOK, claimPq(t, s, k, stale))
	}
	// Lapsed for a while, then claimed again: the first claim still counts.
	advance(10 * 24 * time.Hour) // day 28
	code, _ := readPq(t, s, stale.Address)
	require.Equal(t, http.StatusNotFound, code)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, stale))
	_, v := readPq(t, s, stale.Address)
	require.Equal(t, limit, v.ExpiresAt, "a renewal never reaches past day 30")

	advance(2*24*time.Hour + time.Second) // day 30
	code, _ = readPq(t, s, stale.Address)
	require.Equal(t, http.StatusNotFound, code)
	require.Equal(t, http.StatusConflict, claimPq(t, s, k, stale), "the same keys cannot start again")

	require.Equal(t, http.StatusOK, claimPq(t, s, k, other))
	_, v = readPq(t, s, other.Address)
	require.Equal(t, other.Digest(), v.Binding.Digest())
	require.Equal(t, s.now().Add(7*24*time.Hour).Unix(), v.ExpiresAt)

	// Bound on chain in time, a binding is active for good.
	onChain(s).held[other.Address] = other
	advance(60 * 24 * time.Hour)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, other))
	_, v = readPq(t, s, other.Address)
	require.Equal(t, pqStateActive, v.State)
}

func TestOnlyTheAddressClaims(t *testing.T) {
	s := testServer(t)
	k, other := testKey("pq-owner"), testKey("pq-stranger")
	b := testBinding(t, k, 1)

	// Another key, presented for this address.
	forged := testBinding(t, other, 1)
	forged.Address = b.Address
	require.Equal(t, http.StatusUnauthorized, claimPq(t, s, other, forged))
	// The right key, but its signature over other keys.
	swapped := b
	swapped.XWingKey = bytesOf(pqsig.XWingPublicKeySize, 7)
	require.Equal(t, http.StatusUnauthorized, claimPq(t, s, k, swapped))

	require.Equal(t, http.StatusOK, claimPq(t, s, k, b))
}

func TestAMalformedBindingIsRefused(t *testing.T) {
	s := testServer(t)
	k := testKey("pq-owner")
	good := testBinding(t, k, 1)
	for name, change := range map[string]func(*pqBinding){
		"short X-Wing key":          func(b *pqBinding) { b.XWingKey = b.XWingKey[:1215] },
		"short ML-DSA key":          func(b *pqBinding) { b.MLDSA65Key = b.MLDSA65Key[:1951] },
		"short ML-DSA signature":    func(b *pqBinding) { b.MLDSA65Sig = b.MLDSA65Sig[:3308] },
		"short secp256k1 signature": func(b *pqBinding) { b.Secp256k1Sig = b.Secp256k1Sig[:63] },
		"not an address":            func(b *pqBinding) { b.Address = "cosmos1xyz" },
	} {
		b := good
		change(&b)
		require.Equal(t, http.StatusBadRequest, claimPq(t, s, k, b), name)
	}
	require.Equal(t, http.StatusBadRequest, serve(s, request(http.MethodPost, "/v1/pq/binding", []byte(`{"address":"x","extra":1}`))).Code)
	code, _ := readPq(t, s, "not-an-address")
	require.Equal(t, http.StatusBadRequest, code)
}

// A copy of a public binding, re-posted without the owner's signed request,
// can neither renew a pending claim nor bring a lapsed one back.
func TestACopyOfABindingCannotRenewIt(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k, other := testKey("pq-owner"), testKey("pq-stranger")
	b := testBinding(t, k, 1)
	body, _ := json.Marshal(b)
	post := func() int { return serve(s, request(http.MethodPost, "/v1/pq/binding", body)).Code }

	require.Equal(t, http.StatusUnauthorized, post(), "no headers, nothing stored")
	code, _ := readPq(t, s, b.Address)
	require.Equal(t, http.StatusNotFound, code)

	require.Equal(t, http.StatusOK, claimPq(t, s, k, b))
	advance(3 * 24 * time.Hour)
	require.Equal(t, http.StatusUnauthorized, post())
	_, v := readPq(t, s, b.Address)
	require.Equal(t, testNow.Add(7*24*time.Hour).Unix(), v.ExpiresAt, "not renewed")

	// Another account's signed request for this binding.
	require.Equal(t, http.StatusForbidden, claimPq(t, s, other, b))
	// A request signed for another binding's digest.
	r := sign(t, request(http.MethodPost, "/v1/pq/binding", body), k, "pq-claim", b.Address+"."+testBinding(t, k, 2).Digest(), s.now().Unix())
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)

	// Lapsed: the copy does not bring it back.
	advance(5 * 24 * time.Hour)
	require.Equal(t, http.StatusUnauthorized, post())
	code, _ = readPq(t, s, b.Address)
	require.Equal(t, http.StatusNotFound, code)
}

// The binding the TypeScript SDK signs (clients/sdk/src/pqaccount.test.ts
// writes testdata/vectors/pq-account.json) is the binding this server reads.
func TestTheSDKBindingVectorsVerifyHere(t *testing.T) {
	raw, err := os.ReadFile("../../testdata/vectors/pq-account.json")
	require.NoError(t, err)
	var file struct {
		Binding []struct {
			Address    string    `json:"address"`
			MessageHex string    `json:"message_hex"`
			DigestHex  string    `json:"digest_hex"`
			Binding    pqBinding `json:"binding"`
		} `json:"binding"`
	}
	require.NoError(t, json.Unmarshal(raw, &file))
	require.NotEmpty(t, file.Binding)
	for _, v := range file.Binding {
		require.Equal(t, v.Address, v.Binding.Address)
		require.Equal(t, v.MessageHex, hex.EncodeToString(v.Binding.Message()))
		require.Equal(t, v.DigestHex, v.Binding.Digest())
		require.NoError(t, pqsig.VerifyBinding(v.Binding, v.Address))
	}
}

// Part 4: the chain holds the active bindings (x/alias, MsgBindPQKeys); the
// file store keeps only the pending claims.

func TestAClaimOfOtherKeysThanTheChainsIsRefused(t *testing.T) {
	s := testServer(t)
	k := testKey("pq-bound")
	bound, other := testBinding(t, k, 1), testBinding(t, k, 2)
	onChain(s).held[bound.Address] = bound

	body, _ := json.Marshal(other)
	r := sign(t, request(http.MethodPost, "/v1/pq/binding", body), k, "pq-claim", other.Address+"."+other.Digest(), s.now().Unix())
	w := serve(s, r)
	require.Equal(t, http.StatusConflict, w.Code)
	require.Equal(t, `{"error":"this address's post-quantum keys are bound on chain"}`+"\n", w.Body.String())

	require.Equal(t, http.StatusOK, claimPq(t, s, k, bound), "the chain's own keys are answered")
	_, v := readPq(t, s, bound.Address)
	require.Equal(t, pqStateActive, v.State)
	require.Equal(t, bound, v.Binding)
	_, err := os.Stat(s.pqPath(bound.Address))
	require.ErrorIs(t, err, os.ErrNotExist, "nothing is claimed in the file store for keys the chain holds")
}

func TestTheReadRouteAnswersTheChainFirst(t *testing.T) {
	s := testServer(t)
	k, waiting, nobody := testKey("pq-bound"), testKey("pq-pending"), testKey("pq-nobody")
	bound := testBinding(t, k, 1)
	// A pending claim of other keys for the bound address too: the chain wins.
	bindPq(t, s, k, bytesOf(32, 2), pqStatePending, testNow.Add(time.Hour).Unix())
	onChain(s).held[bound.Address] = bound
	bindPq(t, s, waiting, bytesOf(32, 3), pqStatePending, testNow.Add(time.Hour).Unix())

	w := serve(s, request(http.MethodGet, "/v1/pq/binding/"+bound.Address, nil))
	require.Equal(t, http.StatusOK, w.Code)
	var raw map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &raw))
	require.JSONEq(t, `"active"`, string(raw["state"]))
	require.NotContains(t, raw, "expires_at")
	// Read as the custodian reads it (tools/custodian/pqbinding.go).
	var view struct {
		Binding pqsig.Binding `json:"binding"`
	}
	require.NoError(t, json.Unmarshal(w.Body.Bytes(), &view))
	require.Equal(t, bound, view.Binding)
	require.NoError(t, pqsig.VerifyBinding(view.Binding, bound.Address))
	require.True(t, readOnChain(t, s, bound.Address))

	code, v := readPq(t, s, addrOf(waiting))
	require.Equal(t, http.StatusOK, code)
	require.False(t, readOnChain(t, s, addrOf(waiting)))
	require.Equal(t, pqStatePending, v.State)
	require.Equal(t, testNow.Add(time.Hour).Unix(), v.ExpiresAt)

	code, _ = readPq(t, s, addrOf(nobody))
	require.Equal(t, http.StatusNotFound, code)
}

func TestActivationIsRetired(t *testing.T) {
	s := testServer(t)
	k := testKey("pq-owner")
	b := testBinding(t, k, 1)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, b))

	body, _ := json.Marshal(map[string]string{"digest": b.Digest()})
	path := "/v1/pq/binding/" + b.Address + "/activate"
	for name, r := range map[string]*http.Request{
		"signed":   sign(t, request(http.MethodPost, path, body), k, "pq-activate", b.Address+"."+b.Digest(), testNow.Unix()),
		"unsigned": request(http.MethodPost, path, body),
		"empty":    request(http.MethodPost, path, nil),
	} {
		w := serve(s, r)
		require.Equal(t, http.StatusGone, w.Code, name)
		require.Equal(t, `{"error":"activation is now the transaction MsgBindPQKeys"}`+"\n", w.Body.String(), name)
	}
	_, v := readPq(t, s, b.Address)
	require.Equal(t, pqStatePending, v.State, "the claim is left as it was")
}

// A chain that cannot be asked is the server's fault, like an unreadable
// file: a 500 that names neither the node nor the address, and nothing is
// claimed meanwhile.
func TestAChainThatCannotBeReadIsAServerFault(t *testing.T) {
	s := testServer(t)
	k := testKey("pq-owner")
	b := testBinding(t, k, 1)
	onChain(s).err = errors.New(`Get "http://127.0.0.1:1317/yamale/blockchain/alias/v1/pq_binding/` + b.Address + `": connection refused`)

	body, _ := json.Marshal(b)
	claim := serve(s, sign(t, request(http.MethodPost, "/v1/pq/binding", body), k, "pq-claim", b.Address+"."+b.Digest(), testNow.Unix()))
	read := serve(s, request(http.MethodGet, "/v1/pq/binding/"+b.Address, nil))
	for name, w := range map[string]*httptest.ResponseRecorder{"claim": claim, "read": read} {
		require.Equal(t, http.StatusInternalServerError, w.Code, name+": "+w.Body.String())
		for _, leak := range []string{"127.0.0.1", "1317", "pq_binding", b.Address} {
			require.NotContains(t, w.Body.String(), leak, name)
		}
	}
	_, err := os.Stat(s.pqPath(b.Address))
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestTheChainsAnswerIsCachedFiveMinutesAndNotFoundIsNot(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k, later := testKey("pq-bound"), testKey("pq-later")
	b := testBinding(t, k, 1)
	chain := onChain(s)
	chain.held[b.Address] = b
	read := func(address string) int {
		code, _ := readPq(t, s, address)
		return code
	}

	require.Equal(t, http.StatusOK, read(b.Address))
	require.Equal(t, http.StatusOK, read(b.Address))
	require.Equal(t, 1, chain.calls, "the second read is the cache's")
	advance(5*time.Minute - time.Second)
	require.Equal(t, http.StatusOK, read(b.Address))
	require.Equal(t, 1, chain.calls)

	// Cleared by governance: seen once the five minutes are over.
	delete(chain.held, b.Address)
	require.Equal(t, http.StatusOK, read(b.Address))
	advance(time.Second)
	require.Equal(t, http.StatusNotFound, read(b.Address))
	require.Equal(t, 2, chain.calls)

	// NotFound is asked again every time, so a fresh binding is seen at once.
	require.Equal(t, http.StatusNotFound, read(addrOf(later)))
	require.Equal(t, http.StatusNotFound, read(addrOf(later)))
	require.Equal(t, 4, chain.calls)
	chain.held[addrOf(later)] = testBinding(t, later, 3)
	require.Equal(t, http.StatusOK, read(addrOf(later)))
	require.Equal(t, 5, chain.calls)
}

// The chain verified the binding before writing it, but the API re-verifies
// what its node tells it: a node, or whoever answers on its port, cannot
// introduce a key the account never signed.
func TestABindingFromTheChainIsVerifiedBeforeItIsTrusted(t *testing.T) {
	for name, tamper := range map[string]func(b *pqsig.Binding){
		"ML-DSA-65 signature": func(b *pqsig.Binding) { b.MLDSA65Sig[0] ^= 1 },
		"ML-DSA-65 key":       func(b *pqsig.Binding) { b.MLDSA65Key = testBinding(t, testKey("pq-owner"), 9).MLDSA65Key },
		"another address's":   func(b *pqsig.Binding) { *b = testBinding(t, testKey("pq-someone-else"), 1) },
		"malformed":           func(b *pqsig.Binding) { b.XWingKey = b.XWingKey[:10] },
	} {
		s := testServer(t)
		k := testKey("pq-owner")
		b := testBinding(t, k, 1)
		tamper(&b)
		onChain(s).held[addrOf(k)] = b

		for range 2 {
			w := serve(s, request(http.MethodGet, "/v1/pq/binding/"+addrOf(k), nil))
			require.Equal(t, http.StatusInternalServerError, w.Code, name)
			require.NotContains(t, w.Body.String(), addrOf(k), name)
		}
		require.Equal(t, 2, onChain(s).calls, name+": a binding that does not verify is not cached")
		good := testBinding(t, k, 1)
		body, _ := json.Marshal(good)
		r := sign(t, request(http.MethodPost, "/v1/pq/binding", body), k, "pq-claim", good.Address+"."+good.Digest(), testNow.Unix())
		require.Equal(t, http.StatusInternalServerError, serve(s, r).Code, name)
	}
}

// restBindings reads the JSON the node's gateway writes: the SDK's API server
// marshals with gogogateway's JSONPb, original field names, defaults emitted.
func TestRESTBindingsReadTheGatewaysJSON(t *testing.T) {
	k := testKey("pq-rest")
	b := testBinding(t, k, 1)
	raw, err := (&gateway.JSONPb{EmitDefaults: true, OrigName: true}).Marshal(&aliastypes.QueryPQBindingResponse{Binding: aliastypes.PQBinding{
		Address: b.Address, Secp256k1PublicKey: b.Secp256k1Key, XwingPublicKey: b.XWingKey, Mldsa65PublicKey: b.MLDSA65Key,
		Secp256k1Signature: b.Secp256k1Sig, Mldsa65Signature: b.MLDSA65Sig, BoundHeight: 1_844_600,
	}})
	require.NoError(t, err)
	require.Contains(t, string(raw), `"bound_height":"1844600"`)
	require.Contains(t, string(raw), `"mldsa65_public_key":"`)

	type answer struct {
		status int
		body   string
	}
	var next, asked atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Store(r.URL.Path)
		a := next.Load().(answer)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(a.status)
		_, _ = w.Write([]byte(a.body))
	}))
	t.Cleanup(srv.Close)
	c := newRESTBindings(srv.URL + "/")
	require.Equal(t, 5*time.Second, c.client.Timeout)
	ctx := context.Background()

	next.Store(answer{http.StatusOK, string(raw)})
	got, found, err := c.Lookup(ctx, b.Address)
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, b, got)
	require.Equal(t, "/yamale/blockchain/alias/v1/pq_binding/"+b.Address, asked.Load())

	// As devnet-2 answers an alias query with nothing to return.
	next.Store(answer{http.StatusNotFound, `{"code":5,"message":"no post-quantum keys are bound to this account: not found","details":[]}`})
	_, found, err = c.Lookup(ctx, b.Address)
	require.NoError(t, err)
	require.False(t, found)

	for name, a := range map[string]answer{
		"internal":    {http.StatusInternalServerError, `{"code":13,"message":"store","details":[]}`},
		"bad gateway": {http.StatusBadGateway, ``},
		"unreadable":  {http.StatusOK, `{"binding":`},
		"empty":       {http.StatusOK, `{}`},
	} {
		next.Store(a)
		_, found, err = c.Lookup(ctx, b.Address)
		require.Error(t, err, name)
		require.False(t, found, name)
	}

	srv.Close()
	_, _, err = c.Lookup(ctx, b.Address)
	require.Error(t, err)
	require.True(t, strings.Contains(err.Error(), "did not answer"), err.Error())
}
