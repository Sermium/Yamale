package main

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// testBinding binds filler keys of the right sizes to k's address, signed by
// k as the apps sign. The ML-DSA-65 signature is filler: this server does not
// check it.
func testBinding(t *testing.T, k *secp256k1PrivKey, fill byte) pqBinding {
	t.Helper()
	b := pqBinding{
		Address:      addrOf(k),
		Secp256k1Key: k.PubKey().Bytes(),
		XWingKey:     bytesOf(pqXWingKeyBytes, fill),
		MLDSA65Key:   bytesOf(pqMLDSAKeyBytes, fill+1),
		MLDSA65Sig:   bytesOf(pqMLDSASignatureBytes, fill+2),
	}
	sig, err := k.Sign(b.message())
	require.NoError(t, err)
	b.Secp256k1Sig = sig
	return b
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
	r := sign(t, request(http.MethodPost, "/v1/pq/binding", body), k, "pq-claim", b.Address+"."+b.digest(), s.now().Unix())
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

func activatePq(t *testing.T, s *server, k *secp256k1PrivKey, address, digest string) int {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"digest": digest})
	r := sign(t, request(http.MethodPost, "/v1/pq/binding/"+address+"/activate", body), k, "pq-activate", address+"."+digest, s.now().Unix())
	return serve(s, r).Code
}

// A clock the test moves.
func movingClock(s *server) func(time.Duration) {
	now := testNow
	s.now = func() time.Time { return now }
	return func(d time.Duration) { now = now.Add(d) }
}

func TestAClaimIsPendingThenActiveForGood(t *testing.T) {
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

	require.Equal(t, http.StatusOK, activatePq(t, s, k, b.Address, b.digest()))
	_, v = readPq(t, s, b.Address)
	require.Equal(t, pqStateActive, v.State)
	require.Zero(t, v.ExpiresAt)

	// Active is permanent: a year on it is still there, and other keys are refused.
	advance(365 * 24 * time.Hour)
	code, _ = readPq(t, s, b.Address)
	require.Equal(t, http.StatusOK, code)
	require.Equal(t, http.StatusConflict, claimPq(t, s, k, testBinding(t, k, 9)))
	require.Equal(t, http.StatusOK, claimPq(t, s, k, b), "the same keys are simply answered")
	require.Equal(t, http.StatusOK, activatePq(t, s, k, b.Address, b.digest()))
}

func TestADifferentClaimWaitsForTheFirstToLapse(t *testing.T) {
	s := testServer(t)
	advance := movingClock(s)
	k := testKey("pq-two-devices")
	first, second := testBinding(t, k, 1), testBinding(t, k, 2)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, first))
	require.Equal(t, http.StatusConflict, claimPq(t, s, k, second))
	require.Equal(t, http.StatusConflict, activatePq(t, s, k, first.Address, second.digest()))

	advance(7*24*time.Hour + time.Second)
	code, _ := readPq(t, s, first.Address)
	require.Equal(t, http.StatusNotFound, code, "an expired claim is as if nothing were bound")
	require.Equal(t, http.StatusNotFound, activatePq(t, s, k, first.Address, first.digest()))
	require.Equal(t, http.StatusOK, claimPq(t, s, k, second))
	_, v := readPq(t, s, second.Address)
	require.Equal(t, second.digest(), v.Binding.digest())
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
	require.Equal(t, http.StatusNotFound, activatePq(t, s, k, stale.Address, stale.digest()))

	require.Equal(t, http.StatusOK, claimPq(t, s, k, other))
	_, v = readPq(t, s, other.Address)
	require.Equal(t, other.digest(), v.Binding.digest())
	require.Equal(t, s.now().Add(7*24*time.Hour).Unix(), v.ExpiresAt)

	// Activated in time, a binding is active for good as before.
	require.Equal(t, http.StatusOK, activatePq(t, s, k, other.Address, other.digest()))
	advance(60 * 24 * time.Hour)
	require.Equal(t, http.StatusOK, claimPq(t, s, k, other))
}

func TestOnlyTheAddressClaimsAndActivates(t *testing.T) {
	s := testServer(t)
	k, other := testKey("pq-owner"), testKey("pq-stranger")
	b := testBinding(t, k, 1)

	// Another key, presented for this address.
	forged := testBinding(t, other, 1)
	forged.Address = b.Address
	require.Equal(t, http.StatusUnauthorized, claimPq(t, s, other, forged))
	// The right key, but its signature over other keys.
	swapped := b
	swapped.XWingKey = bytesOf(pqXWingKeyBytes, 7)
	require.Equal(t, http.StatusUnauthorized, claimPq(t, s, k, swapped))

	require.Equal(t, http.StatusOK, claimPq(t, s, k, b))
	require.Equal(t, http.StatusForbidden, activatePq(t, s, other, b.Address, b.digest()))
	// A signature over another digest does not activate this one.
	body, _ := json.Marshal(map[string]string{"digest": b.digest()})
	r := sign(t, request(http.MethodPost, "/v1/pq/binding/"+b.Address+"/activate", body), k, "pq-activate", b.Address+"."+hashHex([]byte("x")), testNow.Unix())
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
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
	require.Equal(t, http.StatusBadRequest, activatePq(t, s, k, good.Address, "ABC"))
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
	r := sign(t, request(http.MethodPost, "/v1/pq/binding", body), k, "pq-claim", b.Address+"."+testBinding(t, k, 2).digest(), s.now().Unix())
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
		require.Equal(t, v.MessageHex, hex.EncodeToString(v.Binding.message()))
		require.Equal(t, v.DigestHex, v.Binding.digest())
		require.NoError(t, v.Binding.check())
	}
}
