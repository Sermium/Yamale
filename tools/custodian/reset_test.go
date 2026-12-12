package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/chacha20poly1305"

	"yamale/blockchain/recovery"
)

// A forgotten password is reset through both services: a reset copy of the
// key, locked by a secret split between them, released only after a 72-hour
// notice the owner can stop, and only to somebody with the emailed code and
// the account's second step.

const resetMail = "efua@example.org"
const resetOldPassword = "seven horses eating apples slowly"
const resetNewPassword = "a brand new password nobody guessed"

type resetPair struct {
	custodian, recovery *service
	mailer              *fakeMailer
	key                 *secp256k1.PrivateKey
	address             string
}

func newResetPair(t *testing.T) *resetPair {
	t.Helper()
	p := &resetPair{custodian: newService(t, recovery.RoleCustodian), recovery: newService(t, recovery.RoleRecovery), mailer: &fakeMailer{}}
	// One clock for both, as in life.
	p.recovery.clock = p.custodian.clock
	p.recovery.server.now = func() time.Time { return *p.custodian.clock }
	p.recovery.server.recoveries.now = p.recovery.server.now
	for _, sv := range []*service{p.custodian, p.recovery} {
		sv.server.codes = newSigninCodes(codeKey())
		rs, err := NewResets(t.TempDir())
		require.NoError(t, err)
		sv.server.resets = rs
	}
	p.custodian.server.mailer = p.mailer

	key, err := secp256k1.GeneratePrivateKey()
	require.NoError(t, err)
	p.key = key
	holdings, err := recovery.Protect(key.Serialize(), resetOldPassword)
	require.NoError(t, err)
	for _, sv := range []*service{p.custodian, p.recovery} {
		for _, h := range holdings {
			if h.Role != sv.server.role {
				continue
			}
			sig, err := recovery.SignDeposit(key, resetMail, h.Role, h)
			require.NoError(t, err)
			addr, err := sv.server.Enrol(Deposit{Email: resetMail, Password: resetOldPassword,
				PubKey: key.PubKey().SerializeCompressed(), Holding: h, Signature: sig})
			require.NoError(t, err)
			p.address = addr
		}
	}
	return p
}

// call runs one handler on a recorder and decodes a 200 into into.
func call(t *testing.T, h http.HandlerFunc, path string, body, into any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	require.NoError(t, err)
	w := httptest.NewRecorder()
	h(w, httptest.NewRequest("POST", path, bytes.NewReader(raw)))
	var generic map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &generic)
	if into != nil && w.Code == http.StatusOK {
		require.NoError(t, json.Unmarshal(w.Body.Bytes(), into))
	}
	return w.Code, generic
}

func signKey(t *testing.T, key *secp256k1.PrivateKey, purpose, email, id string, issued int64, payload []byte) []byte {
	t.Helper()
	digest := keySignedDigest(purpose, email, id, key.PubKey().SerializeCompressed(), issued, payload)
	sig := ecdsa.Sign(key, digest[:])
	r, s := sig.R(), sig.S()
	rb, sb := r.Bytes(), s.Bytes()
	return append(rb[:], sb[:]...)
}

// deposit makes the reset copy as the device does and stores it at both.
func (p *resetPair) deposit(t *testing.T, key *secp256k1.PrivateKey) {
	t.Helper()
	R := make([]byte, 32)
	_, _ = rand.Read(R)
	half := make([]byte, 32)
	_, _ = rand.Read(half)
	other := make([]byte, 32)
	for i := range R {
		other[i] = R[i] ^ half[i]
	}
	aead, err := chacha20poly1305.New(R)
	require.NoError(t, err)
	nonce := make([]byte, 12)
	_, _ = rand.Read(nonce)
	ct := aead.Seal(nil, nonce, key.Serialize(), []byte("yamale/reset/copy/v1:"+p.address))
	for _, x := range []struct {
		sv   *service
		half []byte
	}{{p.custodian, half}, {p.recovery, other}} {
		issued := x.sv.clock.Unix()
		payload := append(append(append([]byte(x.sv.server.role), ct...), nonce...), x.half...)
		status, body := call(t, x.sv.server.handleResetDeposit, "/v1/reset/deposit", resetDepositRequest{
			Email: resetMail, Ciphertext: ct, Nonce: nonce, Half: x.half,
			keySigned: keySigned{PubKey: key.PubKey().SerializeCompressed(), Issued: issued,
				Signature: signKey(t, key, "deposit", resetMail, "", issued, payload)},
		}, nil)
		require.Equal(t, http.StatusOK, status, body)
	}
}

// code asks the custodian for a reset code and reads it from the mail. A
// minute passes first: the service sends one code a minute per account.
func (p *resetPair) code(t *testing.T) resetProof {
	t.Helper()
	*p.custodian.clock = p.custodian.clock.Add(61 * time.Second)
	var got enrolCodeResponse
	status, body := call(t, p.custodian.server.handleResetCode, "/v1/reset/code", resetCodeRequest{Email: resetMail}, &got)
	require.Equal(t, http.StatusOK, status, body)
	return resetProof{Nonce: got.Nonce, Issued: got.Issued,
		Code: p.custodian.server.codes.code(resetCodeSubject(resetMail), got.Nonce, got.Issued)}
}

func (p *resetPair) start(t *testing.T, id string, proof resetProof) {
	t.Helper()
	for _, sv := range []*service{p.custodian, p.recovery} {
		var v resetView
		status, body := call(t, sv.server.handleResetStart, "/v1/reset/start", resetStartRequest{Email: resetMail, ID: id, resetProof: proof}, &v)
		require.Equal(t, http.StatusOK, status, body)
		require.Equal(t, id, v.ID)
	}
}

const resetID = "0123456789abcdef0123456789abcdef"

// The browser signs the same digest (clients/shared/account/reset.test.ts pins
// the same value): a change on one side alone breaks every reset.
func TestTheKeySignedDigestIsPinned(t *testing.T) {
	pub := make([]byte, 33)
	for i := range pub {
		pub[i] = byte(i + 1)
	}
	d := keySignedDigest("deposit", " Efua@Example.org ", resetID, pub, 1796300000, []byte("custodian-payload"))
	require.Equal(t, "984baa1a2b679f91e1c94a7b16dd089399be7ddf7736541697db759df3e66832", hex.EncodeToString(d[:]))
}

func TestAForgottenPasswordIsResetAfterTheNotice(t *testing.T) {
	p := newResetPair(t)
	p.deposit(t, p.key)

	p.start(t, resetID, p.code(t))
	notice := p.mailer.last(t)
	require.Contains(t, notice.subject, "Password reset")
	require.Contains(t, notice.body, resetCancelPage)

	// Not before the notice period is over.
	status, _ := call(t, p.custodian.server.handleResetClaim, "/v1/reset/claim",
		resetClaimRequest{Email: resetMail, ID: resetID, resetProof: p.code(t)}, nil)
	require.Equal(t, http.StatusConflict, status)

	*p.custodian.clock = p.custodian.clock.Add(ResetDelay + time.Minute)
	proof := p.code(t)
	var c, r resetClaimResponse
	status, body := call(t, p.custodian.server.handleResetClaim, "/v1/reset/claim", resetClaimRequest{Email: resetMail, ID: resetID, resetProof: proof}, &c)
	require.Equal(t, http.StatusOK, status, body)
	status, body = call(t, p.recovery.server.handleResetClaim, "/v1/reset/claim", resetClaimRequest{Email: resetMail, ID: resetID, resetProof: proof}, &r)
	require.Equal(t, http.StatusOK, status, body)

	// The device: both halves open the key, and nothing less does.
	R := make([]byte, 32)
	for i := range R {
		R[i] = c.Half[i] ^ r.Half[i]
	}
	aead, err := chacha20poly1305.New(R)
	require.NoError(t, err)
	opened, err := aead.Open(nil, c.Nonce, c.Ciphertext, []byte("yamale/reset/copy/v1:"+p.address))
	require.NoError(t, err)
	require.Equal(t, p.key.Serialize(), opened)
	_, err = chacha20poly1305.New(c.Half)
	require.NoError(t, err)
	one, _ := chacha20poly1305.New(c.Half)
	_, err = one.Open(nil, c.Nonce, c.Ciphertext, []byte("yamale/reset/copy/v1:"+p.address))
	require.Error(t, err, "one half alone opens nothing")

	// The new password, stored with the ticket, as a registration's deposit.
	holdings, err := recovery.Protect(opened, resetNewPassword)
	require.NoError(t, err)
	for _, x := range []struct {
		sv     *service
		ticket string
	}{{p.custodian, c.Ticket}, {p.recovery, r.Ticket}} {
		for _, h := range holdings {
			if h.Role != x.sv.server.role {
				continue
			}
			sig, err := recovery.SignDeposit(p.key, resetMail, h.Role, h)
			require.NoError(t, err)
			req := passwordRequest{Deposit: Deposit{Email: resetMail, Password: resetNewPassword,
				PubKey: p.key.PubKey().SerializeCompressed(), Holding: h, Signature: sig}, ID: resetID, Ticket: x.ticket}
			status, body := call(t, x.sv.server.handlePassword, "/v1/password", req, nil)
			require.Equal(t, http.StatusOK, status, body)
			// A ticket works once.
			status, _ = call(t, x.sv.server.handlePassword, "/v1/password", req, nil)
			require.Equal(t, http.StatusUnauthorized, status)
		}
		account, err := x.sv.server.store.Get(x.sv.server.index.Of(resetMail))
		require.NoError(t, err)
		require.True(t, account.Password.Verify(resetNewPassword))
		require.False(t, account.Password.Verify(resetOldPassword))
	}
}

func TestTheNoticeLinkStopsAReset(t *testing.T) {
	p := newResetPair(t)
	p.deposit(t, p.key)
	p.start(t, resetID, p.code(t))

	link := p.mailer.last(t).body
	frag := link[strings.Index(link, resetCancelPage)+len(resetCancelPage):]
	frag = strings.Fields(frag)[0]
	parts := strings.Split(frag, ".")
	require.Len(t, parts, 3)
	email, err := base64.RawURLEncoding.DecodeString(parts[0])
	require.NoError(t, err)
	// The same link stops it at both services.
	for _, sv := range []*service{p.custodian, p.recovery} {
		var out map[string]bool
		status, body := call(t, sv.server.handleResetCancel, "/v1/reset/cancel",
			resetCancelRequest{Email: string(email), ID: parts[1], Token: parts[2]}, &out)
		require.Equal(t, http.StatusOK, status, body)
		require.True(t, out["cancelled"])
	}
	*p.custodian.clock = p.custodian.clock.Add(ResetDelay + time.Minute)
	status, _ := call(t, p.custodian.server.handleResetClaim, "/v1/reset/claim",
		resetClaimRequest{Email: resetMail, ID: resetID, resetProof: p.code(t)}, nil)
	require.Equal(t, http.StatusNotFound, status)

	// A forged token stops nothing.
	p.start(t, "fedcba9876543210fedcba9876543210", p.code(t))
	status, _ = call(t, p.custodian.server.handleResetCancel, "/v1/reset/cancel",
		resetCancelRequest{Email: resetMail, ID: "fedcba9876543210fedcba9876543210", Token: strings.Repeat("0", 64)}, nil)
	require.Equal(t, http.StatusUnauthorized, status)
}

func TestASignedInDeviceSeesAndStopsAReset(t *testing.T) {
	p := newResetPair(t)
	p.deposit(t, p.key)
	p.start(t, resetID, p.code(t))
	issued := p.custodian.clock.Unix()
	pub := p.key.PubKey().SerializeCompressed()

	var st map[string]any
	status, body := call(t, p.custodian.server.handleResetStatus, "/v1/reset/status", resetStatusRequest{Email: resetMail,
		keySigned: keySigned{PubKey: pub, Issued: issued, Signature: signKey(t, p.key, "status", resetMail, "", issued, nil)}}, &st)
	require.Equal(t, http.StatusOK, status, body)
	require.Equal(t, true, st["open"])
	require.Equal(t, true, st["has_copy"])

	var out map[string]bool
	status, body = call(t, p.custodian.server.handleResetCancel, "/v1/reset/cancel", resetCancelRequest{Email: resetMail, ID: resetID,
		keySigned: keySigned{PubKey: pub, Issued: issued, Signature: signKey(t, p.key, "cancel", resetMail, resetID, issued, nil)}}, &out)
	require.Equal(t, http.StatusOK, status, body)
	require.True(t, out["cancelled"])

	// Another key cannot.
	other, _ := secp256k1.GeneratePrivateKey()
	status, _ = call(t, p.custodian.server.handleResetCancel, "/v1/reset/cancel", resetCancelRequest{Email: resetMail, ID: resetID,
		keySigned: keySigned{PubKey: other.PubKey().SerializeCompressed(), Issued: issued, Signature: signKey(t, other, "cancel", resetMail, resetID, issued, nil)}}, nil)
	require.Equal(t, http.StatusUnauthorized, status)
}

func TestOnlyTheAccountKeyDepositsAResetCopy(t *testing.T) {
	p := newResetPair(t)
	other, _ := secp256k1.GeneratePrivateKey()
	ct, nonce, half := make([]byte, 48), make([]byte, 12), make([]byte, 32)
	issued := p.custodian.clock.Unix()
	payload := append(append(append([]byte(recovery.RoleCustodian), ct...), nonce...), half...)
	status, _ := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", resetDepositRequest{
		Email: resetMail, Ciphertext: ct, Nonce: nonce, Half: half,
		keySigned: keySigned{PubKey: other.PubKey().SerializeCompressed(), Issued: issued, Signature: signKey(t, other, "deposit", resetMail, "", issued, payload)},
	}, nil)
	require.Equal(t, http.StatusUnauthorized, status)

	// The right key, but a signature over other bytes.
	status, _ = call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", resetDepositRequest{
		Email: resetMail, Ciphertext: ct, Nonce: nonce, Half: make([]byte, 32),
		keySigned: keySigned{PubKey: p.key.PubKey().SerializeCompressed(), Issued: issued, Signature: signKey(t, p.key, "deposit", resetMail, "", issued, append([]byte("x"), payload...))},
	}, nil)
	require.Equal(t, http.StatusUnauthorized, status)
}

// A reset copy holds the account secret sealed: 48 bytes for the bare key,
// 81 for the key and its post-quantum seed. Nothing else is taken.
func TestAResetCopyHoldsEitherVersionOfTheSecret(t *testing.T) {
	p := newResetPair(t)
	deposit := func(size int) int {
		ct, nonce, half := make([]byte, size), make([]byte, 12), make([]byte, 32)
		ct[0] = byte(size)
		issued := p.custodian.clock.Unix()
		payload := append(append(append([]byte(recovery.RoleCustodian), ct...), nonce...), half...)
		status, _ := call(t, p.custodian.server.handleResetDeposit, "/v1/reset/deposit", resetDepositRequest{
			Email: resetMail, Ciphertext: ct, Nonce: nonce, Half: half,
			keySigned: keySigned{PubKey: p.key.PubKey().SerializeCompressed(), Issued: issued,
				Signature: signKey(t, p.key, "deposit", resetMail, "", issued, payload)},
		}, nil)
		return status
	}
	require.Equal(t, http.StatusOK, deposit(48))
	require.Equal(t, http.StatusOK, deposit(81))
	account, err := p.custodian.server.store.Get(p.custodian.server.index.Of(resetMail))
	require.NoError(t, err)
	got, ok, err := p.custodian.server.store.ResetCopyOf(account)
	require.NoError(t, err)
	require.True(t, ok)
	require.Len(t, got.Ciphertext, 81, "the newer copy replaced the older")
	for _, size := range []int{32, 49, 65, 80, 82} {
		require.Equal(t, http.StatusBadRequest, deposit(size), "size %d", size)
	}
}

// The notice /v1/password sends covers both a new password and a backup of
// the account secret under the same password (the post-quantum seed), so it
// says either; a reset keeps its own wording.
func TestThePasswordNoticeAlsoCoversABackup(t *testing.T) {
	at := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	subject, body := passwordChangedEmail("en", at, false)
	require.Equal(t, "Your Yamale password or account backup was updated", subject)
	require.Contains(t, body, "The password or the backup of your Yamale account was updated on 2026-12-12 10:00 UTC.")
	require.Contains(t, body, "If this was not you, contact the platform at once: it can freeze the account.")
	subject, body = passwordChangedEmail("fr", at, false)
	require.Equal(t, "Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour", subject)
	require.Contains(t, body, "Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour le 2026-12-12 10:00 UTC.")
	require.Contains(t, body, "Si ce n'est pas vous, contactez la plateforme sans attendre : elle peut geler le compte.")
	subject, _ = passwordChangedEmail("en", at, true)
	require.Equal(t, "Your Yamale password was reset", subject)
	subject, _ = passwordChangedEmail("fr", at, true)
	require.Equal(t, "Le mot de passe de votre compte Yamale a été réinitialisé", subject)
}

func TestAnAuthenticatorAccountNeedsItsCodeToo(t *testing.T) {
	p := newResetPair(t)
	secret, err := NewTOTPSecret()
	require.NoError(t, err)
	for _, sv := range []*service{p.custodian, p.recovery} {
		require.NoError(t, sv.server.store.SetFactors(sv.server.index.Of(resetMail),
			Enrolled{TOTPSecret: secret, TOTPConfirmed: true, Preferred: FactorTOTP}))
	}
	proof := p.code(t)
	status, body := call(t, p.custodian.server.handleResetStart, "/v1/reset/start", resetStartRequest{Email: resetMail, ID: resetID, resetProof: proof}, nil)
	require.Equal(t, http.StatusPreconditionRequired, status)
	require.Equal(t, "totp", body["need"])

	// The emailed code was not spent: it works with the authenticator's code added.
	proof.Answer = totpNow(secret, *p.custodian.clock)
	status, body = call(t, p.custodian.server.handleResetStart, "/v1/reset/start", resetStartRequest{Email: resetMail, ID: resetID, resetProof: proof}, nil)
	require.Equal(t, http.StatusOK, status, body)
}

func TestOtherCodesDoNotStartAReset(t *testing.T) {
	p := newResetPair(t)
	nonce := strings.Repeat("s", 24)
	issued := p.custodian.clock.Unix()
	for _, subject := range []string{resetMail, enrolCodeSubject(resetMail)} {
		code := p.custodian.server.codes.code(subject, nonce, issued)
		status, _ := call(t, p.custodian.server.handleResetStart, "/v1/reset/start", resetStartRequest{Email: resetMail, ID: resetID,
			resetProof: resetProof{Nonce: nonce, Issued: issued, Code: code}}, nil)
		require.Equal(t, http.StatusUnauthorized, status, "a %q code", subject)
	}
}

func TestAnAddressWithoutAnAccountGetsNoEmail(t *testing.T) {
	p := newResetPair(t)
	before := len(p.mailer.sent)
	var got enrolCodeResponse
	status, _ := call(t, p.custodian.server.handleResetCode, "/v1/reset/code", resetCodeRequest{Email: "nobody@example.org"}, &got)
	require.Equal(t, http.StatusOK, status, "the same answer as for a real account")
	require.NotEmpty(t, got.Nonce)
	require.Len(t, p.mailer.sent, before)
}

func TestASignedInPersonChangesTheirPassword(t *testing.T) {
	p := newResetPair(t)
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

	// The current password alone is not enough.
	status, _ := call(t, p.custodian.server.handlePassword, "/v1/password", passwordRequest{Deposit: deposit, Current: resetOldPassword}, nil)
	require.Equal(t, http.StatusForbidden, status)

	nonce := strings.Repeat("n", 24)
	issued := p.custodian.clock.Unix()
	proof := &factorProof{Factor: "email", Nonce: nonce, Issued: issued, Answer: p.custodian.server.codes.code(resetMail, nonce, issued)}
	status, body := call(t, p.custodian.server.handlePassword, "/v1/password", passwordRequest{Deposit: deposit, Current: resetOldPassword, Proof: proof}, nil)
	require.Equal(t, http.StatusOK, status, body)
	account, err := p.custodian.server.store.Get(p.custodian.server.index.Of(resetMail))
	require.NoError(t, err)
	require.True(t, account.Password.Verify(resetNewPassword))
}
