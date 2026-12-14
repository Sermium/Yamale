package main

// Post-quantum bindings: which X-Wing and ML-DSA-65 keys an address has bound
// to itself (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
// section 3). The app that first gives an account its post-quantum seed claims
// the binding here; the claim is pending for seven days. Once the app has left
// the seed with both account services, the account binds the keys on chain
// with the transaction MsgBindPQKeys (x/alias), and from then on the chain is
// the authority: first write wins, and only governance clears a binding
// (docs/superpowers/specs/2026-12-14-pq-step4-part4-bindings-on-chain-design.md).
//
// So an address's binding is the chain's when it has one, live for good, and
// any record on file for it is ignored. Without one it is the record in this
// server's file store, as before part 4: a pending claim, live until it
// expires, or a binding this server activated between part 3 and part 4, live
// until the account binds on chain (the apps send MsgBindPQKeys for it at the
// next open). Nothing accepted the day before the upgrade is refused after it.
//
//	GET  /v1/pq/binding/{address}           public: {binding, state, expires_at, on_chain}; the chain's binding
//	                                        (state "active", on_chain true), else the record on file (on_chain
//	                                        false); 404 for none or an expired claim
//	POST /v1/pq/binding                     the binding, signed by its own keys, and the request signed (pq-claim)
//	                                        over "<address>.<digest>"; 409 while a different one is live, or
//	                                        when other keys are bound on chain
//	POST /v1/pq/binding/{address}/activate  retired: 410, activation is the transaction MsgBindPQKeys
//
// The chain's answer is read from the node's REST API, re-verified, and cached
// for five minutes; a NotFound is not cached, so a fresh binding counts at
// once. A chain that cannot be asked is the server's fault (500), as an
// unreadable file is.
//
// The binding message, shared with clients/sdk/src/pqbinding.ts and pinned by
// testdata/vectors/pq-account.json:
//
//	"yamale/pq-binding/v1" || 0x00 || address || 0x00 || X-Wing key (1216) || ML-DSA-65 key (1952)
//
// The secp256k1 signature over it is checked here, as Cosmos signs (SHA-256,
// low-S, r‖s), so only the address's own key can claim. The ML-DSA-65
// signature is checked here too, with pqsig, and again by every app before it
// seals to the X-Wing key; the chain checks both before it writes one, and
// this server checks the chain's answer again. A live binding's ML-DSA-65 key
// is then the key every later signed request must also be signed by (auth.go).
//
// The binding's own signature is static and the binding is public, so anyone
// could re-post a copy to renew a pending claim for ever, or to bring a lapsed
// one back. Every claim, first or renewal, therefore also carries the usual
// signed-request headers (purpose pq-claim, 5-minute window): only the
// address itself, now, can claim or renew.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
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

	// pqChainFor is how long the chain's binding of an address is trusted
	// without asking again: a governance clear takes effect within it.
	pqChainFor = 5 * time.Minute
)

// pqBinding is the binding as the apps send it: every key and signature in
// standard base64, which is how encoding/json reads and writes []byte. The
// type, its message and its checks are shared with the custodian (pqsig).
type pqBinding = pqsig.Binding

// pqRecord is what the server keeps per address, or, for an address bound on
// chain, the chain's binding in the same shape (state active, no expiry,
// onChain set; onChain is never written to a file).
type pqRecord struct {
	Binding     pqBinding `json:"binding"`
	State       string    `json:"state"`
	ClaimedAt   int64     `json:"claimed_at"`
	ExpiresAt   int64     `json:"expires_at,omitempty"`
	ActivatedAt int64     `json:"activated_at,omitempty"` // part 3's activation; no longer written
	onChain     bool
}

// live is whether a record counts: an active one always (on chain, or
// activated here before part 4), a pending claim until its seven days have
// passed. An expired claim is as if nothing were bound.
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

// loadPq is the address's binding and whether it is live: the chain's, live
// for good, when it has one; otherwise the record in the file store, live
// while active or while pending and unexpired. An error is the server's: the
// chain or the file could not be read, or the chain's answer did not verify.
func (s *server) loadPq(address string) (pqRecord, bool, error) {
	b, bound, err := s.chainBinding(context.Background(), address)
	if err != nil {
		return pqRecord{}, false, err
	}
	if bound {
		return chainRecord(b), true, nil
	}
	rec, err := s.loadPqFile(address)
	if err != nil {
		return rec, false, err
	}
	return rec, rec.live(s.now()), nil
}

func chainRecord(b pqsig.Binding) pqRecord {
	return pqRecord{Binding: b, State: pqStateActive, onChain: true}
}

// loadPqFile is the address's record in the file store, zero when there is none.
func (s *server) loadPqFile(address string) (pqRecord, error) {
	var rec pqRecord
	raw, err := os.ReadFile(s.pqPath(address))
	if errors.Is(err, os.ErrNotExist) {
		return rec, nil
	}
	if err != nil {
		return rec, err
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		return pqRecord{}, err
	}
	return rec, nil
}

func (s *server) savePq(rec pqRecord) error {
	out, _ := json.Marshal(rec)
	if err := os.MkdirAll(filepath.Dir(s.pqPath(rec.Binding.Address)), 0o700); err != nil {
		return err
	}
	return writeAtomically(s.pqPath(rec.Binding.Address), out)
}

// pqView is the read route's answer. on_chain tells the apps whether an
// active binding is the chain's or one this server activated before part 4,
// which they then send as MsgBindPQKeys.
type pqView struct {
	Binding   pqBinding `json:"binding"`
	State     string    `json:"state"`
	ExpiresAt int64     `json:"expires_at,omitempty"`
	OnChain   bool      `json:"on_chain"`
}

func viewOf(rec pqRecord) pqView {
	return pqView{Binding: rec.Binding, State: rec.State, ExpiresAt: rec.ExpiresAt, OnChain: rec.onChain}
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
		refuseUnsigned(w, err)
		return
	}
	if signer != b.Address {
		refuse(w, http.StatusForbidden, "only the address itself claims its binding")
		return
	}
	// The chain first, and outside the lock: its keys are answered, any
	// others refused, and nothing is written to the file store either way.
	bound, onChain, err := s.chainBinding(r.Context(), b.Address)
	if err != nil {
		serverFault(w, err)
		return
	}
	if onChain {
		if bound.Digest() != digest {
			refuse(w, http.StatusConflict, "this address's post-quantum keys are bound on chain")
			return
		}
		writeJSON(w, http.StatusOK, viewOf(chainRecord(bound)))
		return
	}
	s.pqMu.Lock()
	defer s.pqMu.Unlock()
	rec, err := s.loadPqFile(b.Address)
	if err != nil {
		serverFault(w, err)
		return
	}
	now := s.now()
	live := rec.live(now)
	same := rec.State != "" && rec.Binding.Digest() == digest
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
	default: // active here before part 4: answered as it is
		writeJSON(w, http.StatusOK, viewOf(rec))
		return
	}
	if err := s.savePq(rec); err != nil {
		serverFault(w, err)
		return
	}
	writeJSON(w, http.StatusOK, viewOf(rec))
}

// POST /v1/pq/binding/{address}/activate is retired: an account activates its
// binding by binding it on chain, with the transaction MsgBindPQKeys. Nothing
// on file is changed.
func (s *server) handlePqActivate(w http.ResponseWriter, _ *http.Request) {
	refuse(w, http.StatusGone, "activation is now the transaction MsgBindPQKeys")
}

// chainBindings is what the chain holds: x/alias's PQBinding query. found is
// false when the chain holds none for address; err is a chain that could not
// say.
type chainBindings interface {
	Lookup(ctx context.Context, address string) (b pqsig.Binding, found bool, err error)
}

type pqCached struct {
	binding pqsig.Binding
	at      time.Time
}

// chainBinding is the chain's binding of address, re-verified, from the cache
// when it was read less than five minutes ago. A NotFound is not cached, and
// neither is a binding that does not verify: that is a fault, not an answer.
// A nil pqChain (tests that do not involve the chain) holds nothing.
func (s *server) chainBinding(ctx context.Context, address string) (pqsig.Binding, bool, error) {
	if s.pqChain == nil {
		return pqsig.Binding{}, false, nil
	}
	now := s.now()
	s.pqCacheMu.Lock()
	c, ok := s.pqCache[address]
	s.pqCacheMu.Unlock()
	if ok && now.Sub(c.at) < pqChainFor {
		return c.binding, true, nil
	}
	b, found, err := s.pqChain.Lookup(ctx, address)
	if err == nil && found {
		// The chain verified it before writing it; this checks that the node
		// (or whatever answers on its port) told the truth.
		if verr := pqsig.VerifyBinding(b, address); verr != nil {
			err = fmt.Errorf("the chain's binding does not verify: %w", verr)
		}
	}
	s.pqCacheMu.Lock()
	defer s.pqCacheMu.Unlock()
	if err != nil || !found {
		delete(s.pqCache, address)
		if err != nil {
			return pqsig.Binding{}, false, fmt.Errorf("post-quantum binding of %s on chain: %w", address, err)
		}
		return pqsig.Binding{}, false, nil
	}
	if s.pqCache == nil {
		s.pqCache = map[string]pqCached{}
	}
	s.pqCache[address] = pqCached{binding: b, at: now}
	return b, true, nil
}

// restBindings asks the node's REST API (--rest):
// GET <rest>/yamale/blockchain/alias/v1/pq_binding/<address>, which answers
// {"binding": {...}} in the gateway's JSON (proto field names, bytes in
// standard base64, which are pqsig.Binding's JSON names; bound_height, a
// string, is not needed), and 404 when the account has bound nothing.
type restBindings struct {
	base   string
	client *http.Client
}

func newRESTBindings(base string) restBindings {
	return restBindings{base: strings.TrimRight(base, "/"), client: &http.Client{Timeout: 5 * time.Second}}
}

func (c restBindings) Lookup(ctx context.Context, address string) (pqsig.Binding, bool, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.base+"/yamale/blockchain/alias/v1/pq_binding/"+url.PathEscape(address), nil)
	if err != nil {
		return pqsig.Binding{}, false, err
	}
	res, err := c.client.Do(req)
	if err != nil {
		return pqsig.Binding{}, false, fmt.Errorf("the chain did not answer: %w", err)
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return pqsig.Binding{}, false, nil
	default:
		return pqsig.Binding{}, false, fmt.Errorf("the chain answered %d", res.StatusCode)
	}
	var body struct {
		Binding pqsig.Binding `json:"binding"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(&body); err != nil {
		return pqsig.Binding{}, false, fmt.Errorf("an unreadable binding: %w", err)
	}
	if body.Binding.Address == "" {
		return pqsig.Binding{}, false, errors.New("the chain answered without a binding")
	}
	return body.Binding, true, nil
}
