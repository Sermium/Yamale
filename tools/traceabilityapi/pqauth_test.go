package main

import (
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/pqsig/pqsigtest"
)

// Part 3: every signed request carries the account's ML-DSA-65 signature too,
// by the key in its live binding; pq-claim alone is exempt.

var seedA, seedB = bytesOf(32, 0xA1), bytesOf(32, 0xB2)

func requiredServer(t *testing.T) (*server, *secp256k1PrivKey) {
	t.Helper()
	biz, staff := testKey("pq-biz"), testKey("pq-staff")
	s := testServer(t, activeJeweler("1", biz, staff))
	s.pqOptional = false
	return s, staff
}

func upload(t *testing.T, s *server, k *secp256k1PrivKey, seed []byte) *httptest.ResponseRecorder {
	t.Helper()
	r := sign(t, request("POST", "/v1/files", pngBytes), k, "file", hashHex(pngBytes), testNow.Unix())
	if seed != nil {
		r = signPQ(t, r, seed, "file", hashHex(pngBytes), testNow.Unix())
	}
	return serve(s, r)
}

func TestARequestWithoutABindingIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	w := upload(t, s, staff, seedA)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this account has no post-quantum key yet: open it once in any Yamale app")
}

func TestARequestWhoseClaimLapsedIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStatePending, testNow.Add(-time.Second).Unix())
	w := upload(t, s, staff, seedA)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this account's post-quantum claim has lapsed")
}

func TestASingleSignedRequestIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	w := upload(t, s, staff, nil)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this request is not signed with the account's post-quantum key")
}

func TestASignatureByAnotherKeyIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	w := upload(t, s, staff, seedB)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this request is not signed with the account's post-quantum key")
}

func TestASignatureOverAnotherRequestIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	r := sign(t, request("POST", "/v1/files", pngBytes), staff, "file", hashHex(pngBytes), testNow.Unix())
	r = signPQ(t, r, seedA, "file", hashHex([]byte("another body")), testNow.Unix())
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
}

func TestAMalformedPQHeaderIsRefused(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	r := sign(t, request("POST", "/v1/files", pngBytes), staff, "file", hashHex(pngBytes), testNow.Unix())
	r.Header.Set(headerPQSignature, base64.StdEncoding.EncodeToString(bytesOf(100, 1)))
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
}

func TestBothSignaturesPassWithAPendingOrAnActiveBinding(t *testing.T) {
	for _, state := range []string{pqStatePending, pqStateActive} {
		s, staff := requiredServer(t)
		var expires int64
		if state == pqStatePending {
			expires = testNow.Add(time.Hour).Unix()
		}
		bindPq(t, s, staff, seedA, state, expires)
		w := upload(t, s, staff, seedA)
		require.Equal(t, http.StatusCreated, w.Code, state+": "+w.Body.String())
	}
}

func TestTheRuleCoversRequestsCheckedBySigner(t *testing.T) {
	// person-read goes through signer(), not straight to verify().
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedA, pqStateActive, 0)
	r := sign(t, request("GET", "/v1/people/me", nil), staff, "person-read", addrOf(staff), testNow.Unix())
	require.Equal(t, http.StatusUnauthorized, serve(s, r).Code)
	r = sign(t, request("GET", "/v1/people/me", nil), staff, "person-read", addrOf(staff), testNow.Unix())
	r = signPQ(t, r, seedA, "person-read", addrOf(staff), testNow.Unix())
	require.NotEqual(t, http.StatusUnauthorized, serve(s, r).Code)
}

func TestAClaimNeedsNoPQHeaderButItsBindingMustVerify(t *testing.T) {
	s, staff := requiredServer(t)
	b := pqsigtest.SignBinding(staff, seedA)
	require.Equal(t, http.StatusOK, claimPq(t, s, staff, b))

	s2, staff2 := requiredServer(t)
	bad := pqsigtest.SignBinding(staff2, seedB)
	bad.MLDSA65Sig[0] ^= 1
	require.Equal(t, http.StatusUnauthorized, claimPq(t, s2, staff2, bad))
}

func TestOptionalToleratesAMissingSignatureButNotAWrongOne(t *testing.T) {
	s, staff := requiredServer(t)
	s.pqOptional = true
	require.Equal(t, http.StatusCreated, upload(t, s, staff, nil).Code)

	s2, staff2 := requiredServer(t)
	s2.pqOptional = true
	bindPq(t, s2, staff2, seedA, pqStateActive, 0)
	require.Equal(t, http.StatusUnauthorized, upload(t, s2, staff2, seedB).Code)
	require.Equal(t, http.StatusCreated, upload(t, s2, staff2, nil).Code)
}

// A binding that cannot be read is the server's fault: a 500 that names no
// file, through verify(), signer() and catalogueSigner() alike, never a 401.
func TestAnUnreadableBindingIsAServerFaultNotARefusal(t *testing.T) {
	s, staff := requiredServer(t)
	path := s.pqPath(addrOf(staff))
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
	require.NoError(t, os.WriteFile(path, []byte("{not json"), 0o600))

	file := upload(t, s, staff, seedA)
	r := sign(t, request("GET", "/v1/people/me", nil), staff, "person-read", addrOf(staff), testNow.Unix())
	person := serve(s, signPQ(t, r, seedA, "person-read", addrOf(staff), testNow.Unix()))
	r = sign(t, request("GET", "/v1/catalogue", nil), staff, "catalogue-read", "1", testNow.Unix())
	catalogue := serve(s, signPQ(t, r, seedA, "catalogue-read", "1", testNow.Unix()))

	for name, w := range map[string]*httptest.ResponseRecorder{"verify": file, "signer": person, "catalogueSigner": catalogue} {
		require.Equal(t, http.StatusInternalServerError, w.Code, name+": "+w.Body.String())
		require.NotContains(t, w.Body.String(), "pqbinding", name)
		require.NotContains(t, w.Body.String(), addrOf(staff), name)
		require.NotContains(t, w.Body.String(), s.dir, name)
	}
}

// Part 4: an active binding is the chain's (x/alias, MsgBindPQKeys).

func TestAChainBindingSignsRequestsWithNothingOnFile(t *testing.T) {
	s, staff := requiredServer(t)
	onChain(s).held[addrOf(staff)] = pqsigtest.SignBinding(staff, seedA)
	require.Equal(t, http.StatusCreated, upload(t, s, staff, seedA).Code)
	require.Equal(t, http.StatusUnauthorized, upload(t, s, staff, seedB).Code)
	_, err := os.Stat(s.pqPath(addrOf(staff)))
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestTheChainsKeyGovernsOverAPendingClaim(t *testing.T) {
	s, staff := requiredServer(t)
	bindPq(t, s, staff, seedB, pqStatePending, testNow.Add(time.Hour).Unix())
	require.Equal(t, http.StatusCreated, upload(t, s, staff, seedB).Code, "the claim signs while nothing is on chain")

	onChain(s).held[addrOf(staff)] = pqsigtest.SignBinding(staff, seedA)
	w := upload(t, s, staff, seedB)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this request is not signed with the account's post-quantum key")
	require.Equal(t, http.StatusCreated, upload(t, s, staff, seedA).Code)
}

// A record on file that says active (part 3's activation) is not trusted:
// only the chain makes a binding active now.
func TestAnActiveRecordOnFileIsNotTrusted(t *testing.T) {
	s, staff := requiredServer(t)
	require.NoError(t, s.savePq(pqRecord{Binding: pqsigtest.SignBinding(staff, seedA), State: pqStateActive, ClaimedAt: testNow.Unix(), ActivatedAt: testNow.Unix()}))
	w := upload(t, s, staff, seedA)
	require.Equal(t, http.StatusUnauthorized, w.Code)
	require.Contains(t, w.Body.String(), "this account's post-quantum claim has lapsed")
	code, _ := readPq(t, s, addrOf(staff))
	require.Equal(t, http.StatusNotFound, code)
}

// A chain that cannot be asked, or that answers a binding which does not
// verify, is the server's fault through verify() too: a 500, never a 401.
func TestAChainFaultIsAServerFaultForSignedRequests(t *testing.T) {
	s, staff := requiredServer(t)
	onChain(s).err = errors.New(`Get "http://127.0.0.1:1317/yamale/blockchain/alias/v1/pq_binding/` + addrOf(staff) + `": timeout`)
	w := upload(t, s, staff, seedA)
	require.Equal(t, http.StatusInternalServerError, w.Code, w.Body.String())
	for _, leak := range []string{"127.0.0.1", "1317", "pq_binding", addrOf(staff)} {
		require.NotContains(t, w.Body.String(), leak)
	}

	s2, staff2 := requiredServer(t)
	tampered := pqsigtest.SignBinding(staff2, seedA)
	tampered.MLDSA65Sig[7] ^= 1
	onChain(s2).held[addrOf(staff2)] = tampered
	w = upload(t, s2, staff2, seedA)
	require.Equal(t, http.StatusInternalServerError, w.Code, w.Body.String())
	require.NotContains(t, w.Body.String(), addrOf(staff2))
}
