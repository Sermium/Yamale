package main

// Post-quantum bindings: which X-Wing and ML-DSA-65 keys an address has bound
// to itself (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
// section 3). The app that first gives an account its post-quantum seed claims
// the binding; the claim is pending for seven days, and becomes permanent once
// the app has left the seed with both account services and activates it.
//
//	GET  /v1/pq/binding/{address}           public: {binding, state, expires_at}; 404 for none or an expired claim
//	POST /v1/pq/binding                     the binding, signed by its own keys, and the request signed (pq-claim)
//	                                        over "<address>.<digest>"; 409 while a different one is live
//	POST /v1/pq/binding/{address}/activate  {"digest"}, signed (pq-activate) over "<address>.<digest>"
//
// The binding message, shared with clients/sdk/src/pqbinding.ts and pinned by
// testdata/vectors/pq-account.json:
//
//	"yamale/pq-binding/v1" || 0x00 || address || 0x00 || X-Wing key (1216) || ML-DSA-65 key (1952)
//
// The secp256k1 signature over it is checked here, as Cosmos signs (SHA-256,
// low-S, r‖s), so only the address's own key can claim. The ML-DSA-65
// signature is checked here too, with pqsig, and again by every app before it
// seals to the X-Wing key. A live binding's ML-DSA-65 key is then the key every
// later signed request must also be signed by (auth.go).
//
// The binding's own signature is static and the binding is public, so anyone
// could re-post a copy to renew a pending claim for ever, or to bring a lapsed
// one back. Every claim, first or renewal, therefore also carries the usual
// signed-request headers (purpose pq-claim, 5-minute window): only the
// address itself, now, can claim or renew.

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"yamale/blockchain/pqsig"
)

const (
	pqPendingFor = 7 * 24 * time.Hour
	// pqPendingAtMost bounds a pending binding, renewals included, from its
	// first claim. A copy that can never finish its back-up (its password was
	// changed elsewhere) would otherwise hold the address for ever.
	pqPendingAtMost = 30 * 24 * time.Hour
	pqStatePending  = "pending"
	pqStateActive   = "active"
)

var pqDigestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// pqBinding is the binding as the apps send it: every key and signature in
// standard base64, which is how encoding/json reads and writes []byte. The
// type, its message and its checks are shared with the custodian (pqsig).
type pqBinding = pqsig.Binding

// pqRecord is what the server keeps per address.
type pqRecord struct {
	Binding     pqBinding `json:"binding"`
	State       string    `json:"state"`
	ClaimedAt   int64     `json:"claimed_at"`
	ExpiresAt   int64     `json:"expires_at,omitempty"`
	ActivatedAt int64     `json:"activated_at,omitempty"`
}

// live is false for a pending claim whose seven days have passed: it is then
// as if nothing were bound.
func (r pqRecord) live(now time.Time) bool {
	return r.State == pqStateActive || (r.State == pqStatePending && now.Unix() < r.ExpiresAt)
}

// pendingUntil is seven days from now, but never past 30 days from the
// binding's first claim.
func pendingUntil(rec pqRecord, now time.Time) int64 {
	return min(now.Add(pqPendingFor).Unix(), rec.ClaimedAt+int64(pqPendingAtMost/time.Second))
}

func (s *server) pqPath(address string) string {
	return filepath.Join(s.dir, "pqbinding", address+".json")
}

func (s *server) loadPq(address string) (pqRecord, bool, error) {
	var rec pqRecord
	raw, err := os.ReadFile(s.pqPath(address))
	if errors.Is(err, os.ErrNotExist) {
		return rec, false, nil
	}
	if err != nil {
		return rec, false, err
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		return rec, false, err
	}
	return rec, rec.live(s.now()), nil
}

func (s *server) savePq(rec pqRecord) error {
	out, _ := json.Marshal(rec)
	if err := os.MkdirAll(filepath.Dir(s.pqPath(rec.Binding.Address)), 0o700); err != nil {
		return err
	}
	return writeAtomically(s.pqPath(rec.Binding.Address), out)
}

type pqView struct {
	Binding   pqBinding `json:"binding"`
	State     string    `json:"state"`
	ExpiresAt int64     `json:"expires_at,omitempty"`
}

func viewOf(rec pqRecord) pqView {
	return pqView{Binding: rec.Binding, State: rec.State, ExpiresAt: rec.ExpiresAt}
}

// GET /v1/pq/binding/{address}: public, as a public key is.
func (s *server) handlePqRead(w http.ResponseWriter, r *http.Request) {
	address := r.PathValue("address")
	if !validAddress(address) {
		refuse(w, http.StatusBadRequest, "a binding is looked up by a yml address")
		return
	}
	rec, live, err := s.loadPq(address)
	if err != nil {
		serverFault(w, err)
		return
	}
	if !live {
		refuse(w, http.StatusNotFound, "no post-quantum keys are bound to this address")
		return
	}
	writeJSON(w, http.StatusOK, viewOf(rec))
}

// POST /v1/pq/binding: claim, or renew a claim of the same keys. The request
// is signed by the binding's address (purpose pq-claim, subject
// "<address>.<digest>") besides the binding's own signature, so a copy of a
// public binding cannot renew or revive a claim.
func (s *server) handlePqClaim(w http.ResponseWriter, r *http.Request) {
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(10 * time.Second))
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<10))
	if err != nil {
		readFailed(w, err, "a binding is at most 16 KiB")
		return
	}
	var b pqBinding
	if err := strictDecode(body, &b); err != nil {
		refuse(w, http.StatusBadRequest, "a binding is {address, secp256k1_public_key, xwing_public_key, mldsa65_public_key, secp256k1_signature, mldsa65_signature}")
		return
	}
	if !validAddress(b.Address) {
		refuse(w, http.StatusBadRequest, "a binding names a yml address")
		return
	}
	if err := pqsig.VerifyBinding(b, b.Address); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, pqsig.ErrUnsigned) {
			status = http.StatusUnauthorized
		}
		refuse(w, status, err.Error())
		return
	}
	digest := b.Digest()
	signer, err := s.signer(r, "pq-claim", func(string) string { return b.Address + "." + digest })
	if err != nil {
		refuse(w, http.StatusUnauthorized, err.Error())
		return
	}
	if signer != b.Address {
		refuse(w, http.StatusForbidden, "only the address itself claims its binding")
		return
	}
	s.pqMu.Lock()
	defer s.pqMu.Unlock()
	rec, live, err := s.loadPq(b.Address)
	if err != nil {
		serverFault(w, err)
		return
	}
	now := s.now()
	same := rec.State != "" && rec.Binding.Digest() == b.Digest()
	switch {
	case !live && same && rec.State == pqStatePending:
		// The same keys again after a lapse: the first claim still counts.
		if now.Unix() >= rec.ClaimedAt+int64(pqPendingAtMost/time.Second) {
			refuse(w, http.StatusConflict, "these post-quantum keys were pending for 30 days without being activated; claim new ones")
			return
		}
		rec.ExpiresAt = pendingUntil(rec, now)
	case !live:
		rec = pqRecord{Binding: b, State: pqStatePending, ClaimedAt: now.Unix()}
		rec.ExpiresAt = pendingUntil(rec, now)
	case !same:
		refuse(w, http.StatusConflict, "other post-quantum keys are already bound to this address")
		return
	case rec.State == pqStatePending:
		rec.ExpiresAt = pendingUntil(rec, now)
	default:
		writeJSON(w, http.StatusOK, viewOf(rec))
		return
	}
	if err := s.savePq(rec); err != nil {
		serverFault(w, err)
		return
	}
	writeJSON(w, http.StatusOK, viewOf(rec))
}

// POST /v1/pq/binding/{address}/activate, signed by the address over
// "<address>.<digest>": the digest names the claim being made permanent, so an
// activation cannot land on another copy's claim that replaced it.
func (s *server) handlePqActivate(w http.ResponseWriter, r *http.Request) {
	address := r.PathValue("address")
	if !validAddress(address) {
		refuse(w, http.StatusBadRequest, "a binding is activated by its yml address")
		return
	}
	_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(10 * time.Second))
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<10))
	if err != nil {
		readFailed(w, err, "an activation is at most 1 KiB")
		return
	}
	var req struct {
		Digest string `json:"digest"`
	}
	if err := strictDecode(body, &req); err != nil || !pqDigestPattern.MatchString(req.Digest) {
		refuse(w, http.StatusBadRequest, `an activation is {"digest": "<64 lowercase hex>"}`)
		return
	}
	signer, err := s.signer(r, "pq-activate", func(string) string { return address + "." + req.Digest })
	if err != nil {
		refuse(w, http.StatusUnauthorized, err.Error())
		return
	}
	if signer != address {
		refuse(w, http.StatusForbidden, "only the address itself activates its binding")
		return
	}
	s.pqMu.Lock()
	defer s.pqMu.Unlock()
	rec, live, err := s.loadPq(address)
	if err != nil {
		serverFault(w, err)
		return
	}
	if !live {
		refuse(w, http.StatusNotFound, "no claim is waiting for this address; claim again")
		return
	}
	if rec.Binding.Digest() != req.Digest {
		refuse(w, http.StatusConflict, "other post-quantum keys are bound to this address")
		return
	}
	if rec.State == pqStatePending {
		rec.State, rec.ActivatedAt, rec.ExpiresAt = pqStateActive, s.now().Unix(), 0
		if err := s.savePq(rec); err != nil {
			serverFault(w, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, viewOf(rec))
}
