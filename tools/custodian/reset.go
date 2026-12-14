package main

// Resetting a forgotten password (docs/superpowers/specs/2026-12-01-password-reset-design.md).
//
// The account key is sealed under the password, and the holdings these two
// services keep are shares of that sealed copy: without the password nobody can
// open it. A reset therefore needs a SECOND copy of the key that the password
// does not protect. The device makes it whenever it holds the open key: the key
// sealed under a random 32-byte secret R, and R split in two halves, one per
// service (R = half_custodian XOR half_recovery). Either half alone opens
// nothing, and neither does the sealed key without both.
//
// That makes the two services, together, able to open any account that has a
// reset copy. What keeps that from being used quietly:
//
//   - a reset is announced by email the moment it starts, with a link that
//     stops it, and completes only after ResetDelay;
//   - starting and finishing each need a fresh code emailed to the address,
//     and the account's own second step when it is a PIN or an authenticator;
//   - any device still signed in can see it and stop it (key-signed status
//     and cancel).
//
// Finishing hands out the halves and a one-use ticket. The device opens the
// key, seals it under the new password, and stores the new holdings through
// /v1/password with that ticket, which is the same signed deposit a
// registration makes. A fresh reset copy then replaces the released halves.

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/decred/dcrd/dcrec/secp256k1/v4/ecdsa"

	"yamale/blockchain/recovery"
	"yamale/blockchain/recovery/chain"
)

const (
	// ResetDelay is the notice period: the owner has this long to stop it.
	ResetDelay = 72 * time.Hour
	// ResetClaimWindow is how long after ResetDelay the halves can be claimed.
	ResetClaimWindow = 14 * 24 * time.Hour
	// resetTicketLifetime bounds the step between claiming and setting the new
	// password, which the device does at once.
	resetTicketLifetime = 15 * time.Minute
	// keySignedSkew is how far a key-signed request's time may be from ours.
	keySignedSkew = 10 * time.Minute
	// resetCancelPage is where a notice's link lands; the page calls both
	// services with the token in its fragment.
	resetCancelPage = "https://accounts.yamaletech.com/accounts/#reset-cancel="
)

var resetIDPattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

/* ---------------------------------------------------------------- the copy */

// ResetCopy is this service's part of an account's reset copy.
type ResetCopy struct {
	// Ciphertext is the account key sealed under R (ChaCha20-Poly1305, on the
	// device). The same bytes at both services.
	Ciphertext []byte `json:"ciphertext"`
	Nonce      []byte `json:"nonce"`
	// Half is this service's half of R. The other service holds the other.
	Half    []byte    `json:"half"`
	Updated time.Time `json:"updated"`
}

// ResetCopy is sealed in the account record like the factors, under its own
// additional data so it cannot be swapped with them.
func resetAAD(index string) []byte { return []byte(index + "|reset") }

// update is a locked read-modify-write of one account record.
func (s *Store) update(index string, change func(*Account) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.path(index))
	if errors.Is(err, os.ErrNotExist) {
		return ErrNoAccount
	}
	if err != nil {
		return err
	}
	var a Account
	if err := json.Unmarshal(raw, &a); err != nil {
		return fmt.Errorf("reading an account: %w", err)
	}
	if err := change(&a); err != nil {
		return err
	}
	out, err := json.MarshalIndent(a, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(s.path(index), out)
}

func (s *Store) seal(plain, aad []byte) ([]byte, error) {
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, fmt.Errorf("reading a nonce: %w", err)
	}
	return s.aead.Seal(nonce, nonce, plain, aad), nil
}

// SetResetCopy stores or replaces this account's reset copy.
func (s *Store) SetResetCopy(index string, c ResetCopy) error {
	plain, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return s.update(index, func(a *Account) error {
		sealed, err := s.seal(plain, resetAAD(a.Index))
		if err != nil {
			return err
		}
		a.ResetCopy = sealed
		return nil
	})
}

// ResetCopyOf unseals the account's reset copy; ok is false when it has none.
func (s *Store) ResetCopyOf(a Account) (ResetCopy, bool, error) {
	if len(a.ResetCopy) == 0 {
		return ResetCopy{}, false, nil
	}
	if len(a.ResetCopy) < s.aead.NonceSize() {
		return ResetCopy{}, false, errors.New("the stored reset copy is truncated")
	}
	nonce, sealed := a.ResetCopy[:s.aead.NonceSize()], a.ResetCopy[s.aead.NonceSize():]
	plain, err := s.aead.Open(nil, nonce, sealed, resetAAD(a.Index))
	if err != nil {
		return ResetCopy{}, false, errors.New("the stored reset copy does not open")
	}
	var c ResetCopy
	if err := json.Unmarshal(plain, &c); err != nil {
		return ResetCopy{}, false, fmt.Errorf("the reset copy does not decode: %w", err)
	}
	return c, true, nil
}

// ReplaceCredential sets a new password verifier and holding, keeping every
// other field (factors, reset copy, frozen flag) as it is.
func (s *Store) ReplaceCredential(index string, verifier Verifier, holding recovery.Holding) error {
	if holding.Role != s.role {
		return fmt.Errorf("this is a %s store and that is a %s holding", s.role, holding.Role)
	}
	plain, err := json.Marshal(holding)
	if err != nil {
		return err
	}
	return s.update(index, func(a *Account) error {
		sealed, err := s.seal(plain, []byte(a.Index))
		if err != nil {
			return err
		}
		a.Holding = sealed
		a.Password = verifier
		return nil
	})
}

/* ---------------------------------------------------------------- the records */

// Reset is one reset of one account at this service.
type Reset struct {
	ID          string    `json:"id"`
	Index       string    `json:"index"`
	StartedAt   time.Time `json:"started_at"`
	ReadyAt     time.Time `json:"ready_at"`
	CancelledAt time.Time `json:"cancelled_at,omitempty"`
	ClaimedAt   time.Time `json:"claimed_at,omitempty"`
	// The ticket handed out at the claim, hashed; spent by /v1/password.
	TicketHash    []byte    `json:"ticket_hash,omitempty"`
	TicketExpires time.Time `json:"ticket_expires,omitempty"`
	TicketUsedAt  time.Time `json:"ticket_used_at,omitempty"`
}

// Open is whether the reset can still be claimed or stopped.
func (r *Reset) Open(now time.Time) bool {
	return r.CancelledAt.IsZero() && r.ClaimedAt.IsZero() && now.Before(r.ReadyAt.Add(ResetClaimWindow))
}

// Resets keeps the latest reset per account, one file each.
type Resets struct {
	dir string
	mu  sync.Mutex
}

func NewResets(dir string) (*Resets, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &Resets{dir: dir}, nil
}

func (rs *Resets) path(index string) string {
	return filepath.Join(rs.dir, filepath.Base(index)+".json")
}

func (rs *Resets) readLocked(index string) (*Reset, error) {
	raw, err := os.ReadFile(rs.path(index))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var r Reset
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, err
	}
	return &r, nil
}

func (rs *Resets) writeLocked(r *Reset) error {
	raw, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(rs.path(r.Index), raw)
}

// Latest is the account's latest reset, or nil.
func (rs *Resets) Latest(index string) (*Reset, error) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return rs.readLocked(index)
}

// Start opens a reset under id, or returns the one already open. created says
// which, so the caller sends the notice only once.
func (rs *Resets) Start(index, id string, now time.Time) (r *Reset, created bool, err error) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	cur, err := rs.readLocked(index)
	if err != nil {
		return nil, false, err
	}
	if cur != nil && cur.Open(now) {
		return cur, false, nil
	}
	r = &Reset{ID: id, Index: index, StartedAt: now, ReadyAt: now.Add(ResetDelay)}
	return r, true, rs.writeLocked(r)
}

// Forget removes a reset that was never announced (its notice failed).
func (rs *Resets) Forget(index, id string) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if cur, err := rs.readLocked(index); err == nil && cur != nil && cur.ID == id {
		_ = os.Remove(rs.path(index))
	}
}

// Cancel stops the open reset with this id. Stopping one that is not open is
// not an error: the link in an old notice still answers.
func (rs *Resets) Cancel(index, id string, now time.Time) (bool, error) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	cur, err := rs.readLocked(index)
	if err != nil || cur == nil || cur.ID != id || !cur.Open(now) {
		return false, err
	}
	cur.CancelledAt = now
	return true, rs.writeLocked(cur)
}

var (
	errResetNone     = errors.New("no reset with this id is open for this account")
	errResetNotReady = errors.New("the notice period is not over")
)

// Claim closes the reset and records a fresh ticket for /v1/password.
func (rs *Resets) Claim(index, id string, now time.Time) (*Reset, string, error) {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	cur, err := rs.readLocked(index)
	if err != nil {
		return nil, "", err
	}
	if cur == nil || cur.ID != id || !cur.Open(now) {
		return cur, "", errResetNone
	}
	if now.Before(cur.ReadyAt) {
		return cur, "", errResetNotReady
	}
	raw := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		return nil, "", err
	}
	ticket := hex.EncodeToString(raw)
	sum := sha256.Sum256([]byte(ticket))
	cur.ClaimedAt = now
	cur.TicketHash = sum[:]
	cur.TicketExpires = now.Add(resetTicketLifetime)
	return cur, ticket, rs.writeLocked(cur)
}

// UseTicket spends the ticket a claim handed out, once.
func (rs *Resets) UseTicket(index, id, ticket string, now time.Time) bool {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	cur, err := rs.readLocked(index)
	if err != nil || cur == nil || cur.ID != id || cur.ClaimedAt.IsZero() || !cur.TicketUsedAt.IsZero() ||
		now.After(cur.TicketExpires) || len(cur.TicketHash) == 0 {
		return false
	}
	sum := sha256.Sum256([]byte(ticket))
	if subtle.ConstantTimeCompare(sum[:], cur.TicketHash) != 1 {
		return false
	}
	cur.TicketUsedAt = now
	return rs.writeLocked(cur) == nil
}

/* ---------------------------------------------------------------- proofs */

// resetProof is what starting and finishing a reset each ask for: a fresh
// code emailed to the address, and the account's PIN or authenticator code
// when it uses one.
type resetProof struct {
	Nonce  string `json:"nonce"`
	Issued int64  `json:"issued"`
	Code   string `json:"code"`
	Answer string `json:"answer"`
}

// The emailed reset code has its own scope, so a sign-in or registration code
// can never stand in for it, or the reverse.
func resetCodeSubject(email string) string { return "reset:" + recovery.CanonicalEmail(email) }

// verifyResetProof writes the refusal itself. The emailed code is spent only
// when the whole proof passes, so a missing second step can be supplied
// without asking for a new email.
func (s *server) verifyResetProof(w http.ResponseWriter, account Account, email string, p resetProof) bool {
	if s.codes == nil {
		refuse(w, http.StatusServiceUnavailable, "this service cannot check an emailed code")
		return false
	}
	now := s.clock()
	key := "reset:" + account.Index
	if wait := s.attempts.wait(key, now); wait > 0 {
		w.Header().Set("Retry-After", retryAfter(wait))
		refuse(w, http.StatusTooManyRequests, "too many wrong codes; wait "+wait.Round(time.Second).String())
		return false
	}
	pending := s.codes.pending(resetCodeSubject(email), p.Nonce, p.Issued, now)
	if pending == nil {
		refuse(w, http.StatusUnauthorized, "the emailed code has expired or was already used; ask for a new one")
		return false
	}
	if err := pending.Verify(strings.TrimSpace(p.Code), now); err != nil {
		s.attempts.failed(key, now)
		refuse(w, http.StatusUnauthorized, "that emailed code is not right")
		return false
	}
	enrolled, err := s.store.Factors(account)
	if err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return false
	}
	switch want := Required(enrolled); want {
	case FactorTOTP, FactorPIN:
		if strings.TrimSpace(p.Answer) == "" {
			w.Header().Set("content-type", "application/json")
			w.WriteHeader(http.StatusPreconditionRequired)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error": "this account also needs its " + string(want), "need": string(want),
			})
			return false
		}
		updated, err := VerifyFactor(enrolled, want, strings.TrimSpace(p.Answer), now, nil)
		if err != nil {
			s.attempts.failed(key, now)
			refuse(w, http.StatusUnauthorized, "that "+string(want)+" is not right")
			return false
		}
		if err := s.store.SetFactors(account.Index, updated); err != nil {
			refuse(w, http.StatusInternalServerError, err.Error())
			return false
		}
	case FactorPasskey:
		refuse(w, http.StatusServiceUnavailable, "this account's second step is a passkey, which this service cannot check yet")
		return false
	}
	s.codes.spend(p.Nonce, now)
	s.attempts.succeeded(key)
	return true
}

// keySigned is a request signed by the account key itself: the reset copy
// deposit, and a signed-in device asking about or stopping a reset.
type keySigned struct {
	PubKey    []byte `json:"pubkey"`
	Issued    int64  `json:"issued"`
	Signature []byte `json:"signature"`
	// MLDSA65Signature is over the same digest by the account's bound
	// ML-DSA-65 key (pqbinding.go).
	MLDSA65Signature []byte `json:"mldsa65_signature,omitempty"`
}

// keySignedDigest binds the signature to its purpose, the email, the reset id
// (empty when there is none), the time and what is deposited.
func keySignedDigest(purpose, email, id string, pubKey []byte, issued int64, payload []byte) [32]byte {
	h := sha256.New()
	write := func(b []byte) {
		var n [4]byte
		binary.BigEndian.PutUint32(n[:], uint32(len(b)))
		h.Write(n[:])
		h.Write(b)
	}
	write([]byte("yamale/reset/v1"))
	write([]byte(purpose))
	write([]byte(recovery.CanonicalEmail(email)))
	write([]byte(id))
	write(pubKey)
	var t [8]byte
	binary.BigEndian.PutUint64(t[:], uint64(issued))
	write(t[:])
	write(payload)
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

var errKeySigned = errors.New("the request is not signed by this account's key")

// verifyKeySigned checks the signature, its time, and that the key is the
// account's own.
func (s *server) verifyKeySigned(ctx context.Context, k keySigned, purpose, email, id string, payload []byte, account Account) error {
	at := time.Unix(k.Issued, 0)
	now := s.clock()
	if now.Sub(at) > keySignedSkew || at.Sub(now) > keySignedSkew {
		return errors.New("the signature is more than ten minutes from this service's clock")
	}
	if len(k.PubKey) != secp256k1.PubKeyBytesLenCompressed || len(k.Signature) != recovery.SignatureLen {
		return errKeySigned
	}
	pub, err := secp256k1.ParsePubKey(k.PubKey)
	if err != nil {
		return errKeySigned
	}
	var r, sc secp256k1.ModNScalar
	if r.SetByteSlice(k.Signature[:32]) || sc.SetByteSlice(k.Signature[32:]) || r.IsZero() || sc.IsZero() {
		return errKeySigned
	}
	digest := keySignedDigest(purpose, email, id, k.PubKey, k.Issued, payload)
	if !ecdsa.NewSignature(&r, &sc).Verify(digest[:], pub) {
		return errKeySigned
	}
	address, err := chain.Address(pub.SerializeCompressed())
	if err != nil || address != account.Address {
		return errKeySigned
	}
	if err := s.checkPQ(ctx, account.Address, digest[:], k.MLDSA65Signature); err != nil {
		return err
	}
	return nil
}

// isPQError is whether err is a part 3 refusal rather than a secp256k1 one.
func isPQError(err error) bool {
	return errors.Is(err, errNoBinding) || errors.Is(err, errRegistryDown) || errors.Is(err, errPqUnsigned)
}

// resetCancelToken is the same at both services, which share the code key, so
// one link in one notice stops the reset at both.
func (s *server) resetCancelToken(email, id string) string {
	m := hmac.New(sha256.New, s.codes.key)
	fmt.Fprintf(m, "yamale-reset-cancel/v1\x00%s\x00%s", recovery.CanonicalEmail(email), id)
	return hex.EncodeToString(m.Sum(nil))
}

/* ---------------------------------------------------------------- endpoints */

// account finds the account for an email, refusing as a wrong code would so
// that the answer does not say whether the address has an account.
func (s *server) resetAccount(w http.ResponseWriter, raw string) (Account, string, bool) {
	email := enrolEmail(raw)
	if !strings.Contains(email, "@") {
		refuse(w, http.StatusBadRequest, "an email address is required")
		return Account{}, "", false
	}
	account, err := s.store.Get(s.index.Of(email))
	if err != nil {
		refuse(w, http.StatusUnauthorized, "the emailed code has expired or was already used; ask for a new one")
		return Account{}, "", false
	}
	if account.Frozen {
		refuse(w, http.StatusForbidden, "this account is frozen: "+account.FrozenReason)
		return Account{}, "", false
	}
	return account, email, true
}

type resetCodeRequest struct {
	Email string `json:"email"`
	Lang  string `json:"lang"`
}

// handleResetCode emails a reset code. Custodian only. An address without an
// account gets the same answer and no email.
func (s *server) handleResetCode(w http.ResponseWriter, r *http.Request) {
	if s.role != recovery.RoleCustodian {
		refuse(w, http.StatusNotFound, "a reset code is sent by the custodian")
		return
	}
	if s.codes == nil || s.mailer == nil {
		refuse(w, http.StatusServiceUnavailable, "this service cannot send a reset code")
		return
	}
	var req resetCodeRequest
	if !decode(w, r, &req) {
		return
	}
	email := enrolEmail(req.Email)
	if !strings.Contains(email, "@") || strings.ContainsAny(email, " \r\n") {
		refuse(w, http.StatusBadRequest, "an email address is required")
		return
	}
	nonce, err := newNonce()
	if err != nil {
		refuse(w, http.StatusInternalServerError, "no randomness for a code")
		return
	}
	now := s.clock()
	issued := now.Unix()
	index := s.index.Of(email)
	if ok, wait := s.codes.mayEmail("reset:"+index, now); !ok {
		w.Header().Set("Retry-After", retryAfter(wait))
		refuse(w, http.StatusTooManyRequests, "a code was sent a moment ago; check your inbox, or try again in "+wait.Round(time.Second).String())
		return
	}
	if account, err := s.store.Get(index); err == nil && !account.Frozen {
		subject, body := resetCodeEmail(req.Lang, s.codes.code(resetCodeSubject(email), nonce, issued))
		if err := s.mailer.Send(email, subject, body); err != nil {
			log.Printf("reset code not sent to %s: %v", account.Address, err)
			refuse(w, http.StatusServiceUnavailable, "the code could not be sent; try again in a few minutes")
			return
		}
	}
	respond(w, enrolCodeResponse{Nonce: nonce, Issued: issued})
}

type resetStartRequest struct {
	Email string `json:"email"`
	ID    string `json:"id"`
	Lang  string `json:"lang"`
	resetProof
}

type resetView struct {
	ID      string `json:"id"`
	ReadyAt int64  `json:"ready_at"`
	Open    bool   `json:"open"`
}

// handleResetStart opens a reset, or returns the one already open, and sends
// the owner its notice.
func (s *server) handleResetStart(w http.ResponseWriter, r *http.Request) {
	var req resetStartRequest
	if !decode(w, r, &req) {
		return
	}
	if !resetIDPattern.MatchString(req.ID) {
		refuse(w, http.StatusBadRequest, "id is 32 lowercase hex characters, made by the device")
		return
	}
	account, email, ok := s.resetAccount(w, req.Email)
	if !ok {
		return
	}
	if !s.mayReleaseFor(w, account) {
		return
	}
	if !s.verifyResetProof(w, account, email, req.resetProof) {
		return
	}
	now := s.clock()
	rec, created, err := s.resets.Start(account.Index, req.ID, now)
	if err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return
	}
	if created && s.role == recovery.RoleCustodian && s.mailer != nil {
		// The notice IS the safeguard: a reset nobody was told about does not
		// proceed (as with a recovery, notify.go).
		link := resetCancelPage + base64.RawURLEncoding.EncodeToString([]byte(recovery.CanonicalEmail(email))) +
			"." + rec.ID + "." + s.resetCancelToken(email, rec.ID)
		subject, body := resetStartedEmail(req.Lang, rec.ReadyAt, link)
		if err := s.mailer.Send(email, subject, body); err != nil {
			s.resets.Forget(account.Index, rec.ID)
			log.Printf("reset notice not sent to %s: %v", account.Address, err)
			refuse(w, http.StatusServiceUnavailable, "the notice could not be sent, so the reset did not start; try again later")
			return
		}
	}
	log.Printf("reset started: %s, ready %s", account.Address, rec.ReadyAt.Format(time.RFC3339))
	respond(w, resetView{ID: rec.ID, ReadyAt: rec.ReadyAt.Unix(), Open: true})
}

type resetCancelRequest struct {
	Email string `json:"email"`
	ID    string `json:"id"`
	// Token is the one in the notice's link.
	Token string `json:"token,omitempty"`
	// Or a signed-in device's own key.
	keySigned
}

// handleResetCancel stops a reset, by the notice's link or by the key.
func (s *server) handleResetCancel(w http.ResponseWriter, r *http.Request) {
	var req resetCancelRequest
	if !decode(w, r, &req) {
		return
	}
	email := enrolEmail(req.Email)
	if !resetIDPattern.MatchString(req.ID) || !strings.Contains(email, "@") {
		refuse(w, http.StatusBadRequest, "an email and a reset id are required")
		return
	}
	account, err := s.store.Get(s.index.Of(email))
	if err != nil {
		respond(w, map[string]bool{"cancelled": false})
		return
	}
	switch {
	case req.Token != "":
		if s.codes == nil || !hmac.Equal([]byte(req.Token), []byte(s.resetCancelToken(email, req.ID))) {
			refuse(w, http.StatusUnauthorized, "that link does not stop this reset")
			return
		}
	default:
		if err := s.verifyKeySigned(r.Context(), req.keySigned, "cancel", email, req.ID, nil, account); err != nil {
			status := http.StatusUnauthorized
			if isPQError(err) {
				status = pqStatus(err)
			}
			refuse(w, status, err.Error())
			return
		}
	}
	cancelled, err := s.resets.Cancel(account.Index, req.ID, s.clock())
	if err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return
	}
	if cancelled {
		log.Printf("reset cancelled: %s", account.Address)
	}
	respond(w, map[string]bool{"cancelled": cancelled})
}

type resetStatusRequest struct {
	Email string `json:"email"`
	keySigned
}

// handleResetStatus tells a signed-in device whether a reset is open, so it
// can show it and offer to stop it.
func (s *server) handleResetStatus(w http.ResponseWriter, r *http.Request) {
	var req resetStatusRequest
	if !decode(w, r, &req) {
		return
	}
	email := enrolEmail(req.Email)
	account, err := s.store.Get(s.index.Of(email))
	if err != nil {
		refuse(w, http.StatusUnauthorized, "the request is not signed by this account's key")
		return
	}
	if err := s.verifyKeySigned(r.Context(), req.keySigned, "status", email, "", nil, account); err != nil {
		if isPQError(err) {
			refuse(w, pqStatus(err), err.Error())
			return
		}
		refuse(w, http.StatusUnauthorized, "the request is not signed by this account's key")
		return
	}
	rec, err := s.resets.Latest(account.Index)
	if err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return
	}
	_, hasCopy, _ := s.store.ResetCopyOf(account)
	out := map[string]any{"has_copy": hasCopy, "open": false}
	if rec != nil && rec.Open(s.clock()) {
		out["open"], out["id"], out["ready_at"] = true, rec.ID, rec.ReadyAt.Unix()
	}
	respond(w, out)
}

type resetClaimRequest struct {
	Email string `json:"email"`
	ID    string `json:"id"`
	resetProof
}

type resetClaimResponse struct {
	Role       string `json:"role"`
	Address    string `json:"address"`
	Ciphertext []byte `json:"ciphertext"`
	Nonce      []byte `json:"nonce"`
	Half       []byte `json:"half"`
	Ticket     string `json:"ticket"`
}

// handleResetClaim hands out this service's half once the notice period is
// over, with the one-use ticket that lets the new password be stored.
func (s *server) handleResetClaim(w http.ResponseWriter, r *http.Request) {
	var req resetClaimRequest
	if !decode(w, r, &req) {
		return
	}
	if !resetIDPattern.MatchString(req.ID) {
		refuse(w, http.StatusBadRequest, "id is the reset's id")
		return
	}
	account, email, ok := s.resetAccount(w, req.Email)
	if !ok {
		return
	}
	now := s.clock()
	rec, err := s.resets.Latest(account.Index)
	if err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return
	}
	if rec == nil || rec.ID != req.ID || !rec.Open(now) {
		refuse(w, http.StatusNotFound, errResetNone.Error())
		return
	}
	if now.Before(rec.ReadyAt) {
		w.Header().Set("Retry-After", retryAfter(rec.ReadyAt.Sub(now)))
		refuse(w, http.StatusConflict, "the notice period ends at "+rec.ReadyAt.UTC().Format("2006-01-02 15:04")+" UTC")
		return
	}
	copyHere, has, err := s.store.ResetCopyOf(account)
	if err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return
	}
	if !has {
		refuse(w, http.StatusNotFound, "this account has no reset copy at this service")
		return
	}
	if !s.verifyResetProof(w, account, email, req.resetProof) {
		return
	}
	_, ticket, err := s.resets.Claim(account.Index, req.ID, now)
	if err != nil {
		status := http.StatusInternalServerError
		if errors.Is(err, errResetNone) {
			status = http.StatusNotFound
		}
		refuse(w, status, err.Error())
		return
	}
	log.Printf("reset claimed: %s", account.Address)
	respond(w, resetClaimResponse{
		Role: s.role, Address: account.Address,
		Ciphertext: copyHere.Ciphertext, Nonce: copyHere.Nonce, Half: copyHere.Half, Ticket: ticket,
	})
}

type resetDepositRequest struct {
	Email      string `json:"email"`
	Ciphertext []byte `json:"ciphertext"`
	Nonce      []byte `json:"nonce"`
	Half       []byte `json:"half"`
	keySigned
}

// handleResetDeposit stores this service's part of the reset copy, signed by
// the account key so nobody else can plant or replace one.
func (s *server) handleResetDeposit(w http.ResponseWriter, r *http.Request) {
	var req resetDepositRequest
	if !decode(w, r, &req) {
		return
	}
	// The sealed account secret: version 1 is the 32-byte key, version 2 the
	// 65-byte key and post-quantum seed (clients/sdk/src/accountsecret.ts),
	// each with a 16-byte tag. The service never opens it.
	if (len(req.Ciphertext) != 48 && len(req.Ciphertext) != 81) || len(req.Nonce) != 12 || len(req.Half) != 32 {
		refuse(w, http.StatusBadRequest, "a reset copy is a 48- or 81-byte sealed account secret, a 12-byte nonce and a 32-byte half")
		return
	}
	email := enrolEmail(req.Email)
	account, err := s.store.Get(s.index.Of(email))
	if err != nil {
		refuse(w, http.StatusUnauthorized, errKeySigned.Error())
		return
	}
	if account.Frozen {
		refuse(w, http.StatusForbidden, "this account is frozen: "+account.FrozenReason)
		return
	}
	payload := append(append(append([]byte(s.role), req.Ciphertext...), req.Nonce...), req.Half...)
	if err := s.verifyKeySigned(r.Context(), req.keySigned, "deposit", email, "", payload, account); err != nil {
		status := http.StatusUnauthorized
		if isPQError(err) {
			status = pqStatus(err)
		}
		refuse(w, status, err.Error())
		return
	}
	if err := s.store.SetResetCopy(account.Index, ResetCopy{
		Ciphertext: req.Ciphertext, Nonce: req.Nonce, Half: req.Half, Updated: s.clock(),
	}); err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return
	}
	respond(w, map[string]bool{"stored": true})
}

type passwordRequest struct {
	// Deposit carries the NEW password and the holding sealed under it, signed
	// by the account key exactly as at registration.
	Deposit
	// After a reset: the reset id and the ticket its claim handed out.
	ID     string `json:"id,omitempty"`
	Ticket string `json:"ticket,omitempty"`
	// Otherwise, a signed-in change: the current password and the second step.
	Current string       `json:"current,omitempty"`
	Proof   *factorProof `json:"proof,omitempty"`
	Lang    string       `json:"lang,omitempty"`
}

// handlePassword replaces the password: after a reset with its ticket, or by
// somebody who knows the current one and passes the second step.
func (s *server) handlePassword(w http.ResponseWriter, r *http.Request) {
	var req passwordRequest
	if !decode(w, r, &req) {
		return
	}
	email := enrolEmail(req.Email)
	if err := checkPassword(req.Password); err != nil {
		refuse(w, http.StatusBadRequest, err.Error())
		return
	}
	if req.Holding.Role != s.role {
		refuse(w, http.StatusBadRequest, "this is the "+s.role+" service and that is the "+req.Holding.Role+" holding")
		return
	}
	// Everything that only reads is checked before anything is spent: a
	// refused or unanswered request must not burn the ticket or the code.
	checkDeposit := func(a Account) bool {
		pub, err := recovery.VerifyDeposit(email, s.role, req.PubKey, req.Signature, req.Holding)
		if err != nil {
			refuse(w, http.StatusUnauthorized, err.Error())
			return false
		}
		if address, err := chain.Address(pub.SerializeCompressed()); err != nil || address != a.Address {
			refuse(w, http.StatusUnauthorized, "that key is not this account's")
			return false
		}
		digest := recovery.DepositDigest(email, s.role, req.PubKey, req.Holding)
		if err := s.checkPQ(r.Context(), a.Address, digest[:], req.MLDSA65Signature); err != nil {
			refuse(w, pqStatus(err), err.Error())
			return false
		}
		return true
	}
	var account Account
	if req.Ticket != "" {
		a, err := s.store.Get(s.index.Of(email))
		if err != nil || a.Frozen {
			refuse(w, http.StatusUnauthorized, "that ticket does not open this account")
			return
		}
		if !checkDeposit(a) {
			return
		}
		if !s.resets.UseTicket(a.Index, req.ID, req.Ticket, s.clock()) {
			refuse(w, http.StatusUnauthorized, "that ticket does not open this account, or it was already used or has expired")
			return
		}
		account = a
	} else {
		a, ok := s.authenticate(w, email, req.Current)
		if !ok {
			return
		}
		if !checkDeposit(a) {
			return
		}
		enrolled, err := s.store.Factors(a)
		if err != nil {
			refuse(w, http.StatusInternalServerError, err.Error())
			return
		}
		updated, ok := s.verifyProof(w, a, email, enrolled, req.Proof)
		if !ok {
			return
		}
		if err := s.store.SetFactors(a.Index, updated); err != nil {
			refuse(w, http.StatusInternalServerError, err.Error())
			return
		}
		account = a
	}
	verifier, err := NewVerifier(req.Password)
	if err != nil {
		refuse(w, http.StatusInternalServerError, "the password could not be prepared")
		return
	}
	if err := s.store.ReplaceCredential(account.Index, verifier, req.Holding); err != nil {
		refuse(w, http.StatusInternalServerError, err.Error())
		return
	}
	log.Printf("password replaced: %s", account.Address)
	if s.role == recovery.RoleCustodian && s.mailer != nil {
		subject, body := passwordChangedEmail(req.Lang, s.clock(), req.Ticket != "")
		go func() {
			if err := s.mailer.Send(email, subject, body); err != nil {
				log.Printf("password notice not sent to %s: %v", account.Address, err)
			}
		}()
	}
	respond(w, map[string]string{"address": account.Address})
}

/* ---------------------------------------------------------------- emails */

func resetCodeEmail(lang, code string) (string, string) {
	if strings.HasPrefix(lang, "fr") {
		return "Votre code Yamale : " + code,
			"Pour réinitialiser le mot de passe de votre compte Yamale, saisissez le code " + code + ".\n\n" +
				"Il est valable 10 minutes. Si vous n'avez rien demandé, ignorez ce message : sans ce code, personne ne peut lancer de réinitialisation.\n"
	}
	return "Your Yamale code: " + code,
		"To reset the password of your Yamale account, enter the code " + code + ".\n\n" +
			"It works for 10 minutes. If you did not ask for this, ignore this message: without this code nobody can start a reset.\n"
}

func resetStartedEmail(lang string, readyAt time.Time, link string) (string, string) {
	when := readyAt.UTC().Format("2006-01-02 15:04") + " UTC"
	if strings.HasPrefix(lang, "fr") {
		return "Réinitialisation du mot de passe de votre compte Yamale",
			"Une réinitialisation du mot de passe de votre compte Yamale a été demandée. Elle pourra être terminée à partir du " + when + ".\n\n" +
				"Si ce n'est pas vous, arrêtez-la maintenant :\n" + link + "\n\n" +
				"Si c'est vous, il n'y a rien à faire : revenez après cette date pour choisir un nouveau mot de passe.\n"
	}
	return "Password reset for your Yamale account",
		"A reset of the password of your Yamale account was requested. It can be completed from " + when + ".\n\n" +
			"If this was not you, stop it now:\n" + link + "\n\n" +
			"If it was you, there is nothing to do: come back after that time to choose a new password.\n"
}

// passwordChangedEmail is the notice /v1/password sends. Outside a reset the
// same call also backs up the account secret under the unchanged password (the
// first open's post-quantum seed), so the notice names both; no request field
// chooses the wording or skips it, so a real password change always alerts.
func passwordChangedEmail(lang string, at time.Time, reset bool) (string, string) {
	when := at.UTC().Format("2006-01-02 15:04") + " UTC"
	if strings.HasPrefix(lang, "fr") {
		if reset {
			return "Le mot de passe de votre compte Yamale a été réinitialisé",
				"Le mot de passe de votre compte Yamale a été réinitialisé le " + when + ".\n\n" +
					"Si ce n'est pas vous, contactez la plateforme sans attendre : elle peut geler le compte.\n"
		}
		return "Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour",
			"Le mot de passe ou la sauvegarde de votre compte Yamale a été mis à jour le " + when + ".\n\n" +
				"Si ce n'est pas vous, contactez la plateforme sans attendre : elle peut geler le compte.\n"
	}
	if reset {
		return "Your Yamale password was reset",
			"The password of your Yamale account was reset on " + when + ".\n\n" +
				"If this was not you, contact the platform at once: it can freeze the account.\n"
	}
	return "Your Yamale password or account backup was updated",
		"The password or the backup of your Yamale account was updated on " + when + ".\n\n" +
			"If this was not you, contact the platform at once: it can freeze the account.\n"
}
