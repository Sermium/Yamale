package main

import (
	"net/http"
	"testing"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/stretchr/testify/require"
)

// The notice reaches the address the account is registered under, is signed by
// the account, and is refused in every other case.
func TestSelfCustodyNotice(t *testing.T) {
	p := newResetPair(t)
	sv := p.custodian
	eligible := sv.clock.Add(48 * time.Hour).Unix()
	ask := func(key *secp256k1.PrivateKey, email, stage, signedStage string, at, signedAt int64) (int, map[string]any) {
		issued := sv.clock.Unix()
		return call(t, sv.server.handleSelfCustodyNotice, "/v1/selfcustody/notice", selfCustodyNoticeRequest{
			Email: email, Stage: stage, EligibleAt: at, Lang: "en",
			keySigned: keySigned{PubKey: key.PubKey().SerializeCompressed(), Issued: issued,
				Signature: signKey(t, key, "selfcustody-"+signedStage, email, "", issued, eligiblePayload(signedAt))},
		}, nil)
	}
	mails := func() int { return len(p.mailer.sent) }
	before := mails()

	other, err := secp256k1.GeneratePrivateKey()
	require.NoError(t, err)
	status, _ := ask(other, resetMail, "requested", "requested", eligible, eligible)
	require.Equal(t, http.StatusUnauthorized, status, "another key")
	status, _ = ask(p.key, "somebody@example.org", "requested", "requested", eligible, eligible)
	require.Equal(t, http.StatusUnauthorized, status, "another email")
	status, _ = ask(p.key, resetMail, "cancelled", "requested", eligible, eligible)
	require.Equal(t, http.StatusUnauthorized, status, "a signature for another stage")
	status, _ = ask(p.key, resetMail, "requested", "requested", eligible+60, eligible)
	require.Equal(t, http.StatusUnauthorized, status, "a date that was not signed")
	status, _ = ask(p.key, resetMail, "requested", "requested", 0, 0)
	require.Equal(t, http.StatusBadRequest, status, "no date")
	status, _ = ask(p.key, resetMail, "taken", "taken", 0, 0)
	require.Equal(t, http.StatusBadRequest, status, "an unknown stage")
	require.Equal(t, before, mails(), "a refused notice sends nothing")

	status, body := ask(p.key, resetMail, "requested", "requested", eligible, eligible)
	require.Equal(t, http.StatusOK, status, body)
	require.Equal(t, before+1, mails())

	status, _ = ask(p.key, resetMail, "requested", "requested", eligible, eligible)
	require.Equal(t, http.StatusTooManyRequests, status, "not twice in a minute")
	// Cancelling is counted apart, so it is announced at once.
	status, _ = ask(p.key, resetMail, "cancelled", "cancelled", 0, 0)
	require.Equal(t, http.StatusOK, status)
	require.Equal(t, before+2, mails())

	status, _ = call(t, p.recovery.server.handleSelfCustodyNotice, "/v1/selfcustody/notice", selfCustodyNoticeRequest{}, nil)
	require.Equal(t, http.StatusNotFound, status, "the recovery service sends no mail")
}

func TestSelfCustodyEmailSaysWhatItMust(t *testing.T) {
	now := time.Date(2026, 12, 24, 20, 0, 0, 0, time.UTC)
	for _, lang := range []string{"en", "fr"} {
		_, body := selfCustodyEmail(lang, "requested", now, now.Add(48*time.Hour))
		require.Contains(t, body, "2026-12-26 20:00 UTC")
		require.Contains(t, body, selfCustodyPage)
	}
}
