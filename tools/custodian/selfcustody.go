package main

// The email that announces a self-custody step
// (docs/superpowers/specs/2026-12-24-selfcustody-in-pay-design.md).
//
// Taking an account's own key is asked for, waited out and confirmed on the
// chain (x/selfcustody), and the wait protects the owner only if the owner hears
// of it. This service stores no email address, so the app supplies it, as for a
// reset, and it is checked by its blind index: the notice can only go to the
// address the account is registered under. The request is signed by the account
// with both its keys.
//
// The app asks for the notice BEFORE it sends the request to the chain, and does
// not send it if the notice fails. What this cannot do is announce a request
// sent without the app: whoever does that holds both of the account's keys
// already. The banner every app shows while a request is open covers that case.

import (
	"encoding/binary"
	"log"
	"net/http"
	"strings"
	"time"

	"yamale/blockchain/recovery"
)

type selfCustodyNoticeRequest struct {
	Email string `json:"email"`
	// Stage is "requested", "cancelled" or "confirmed".
	Stage string `json:"stage"`
	// EligibleAt is when the request can be confirmed (unix seconds), for the
	// text of "requested"; zero otherwise.
	EligibleAt int64  `json:"eligible_at"`
	Lang       string `json:"lang"`
	keySigned
}

func (s *server) handleSelfCustodyNotice(w http.ResponseWriter, r *http.Request) {
	if s.role != recovery.RoleCustodian {
		refuse(w, http.StatusNotFound, "this notice is sent by the custodian")
		return
	}
	if s.codes == nil || s.mailer == nil {
		refuse(w, http.StatusServiceUnavailable, "this service cannot send a notice")
		return
	}
	var req selfCustodyNoticeRequest
	if !decode(w, r, &req) {
		return
	}
	switch req.Stage {
	case "requested", "cancelled", "confirmed":
	default:
		refuse(w, http.StatusBadRequest, "stage is requested, cancelled or confirmed")
		return
	}
	now := s.clock()
	if req.Stage == "requested" && (req.EligibleAt < now.Unix() || req.EligibleAt > now.Add(366*24*time.Hour).Unix()) {
		refuse(w, http.StatusBadRequest, "eligible_at is when the request can be confirmed")
		return
	}
	email := enrolEmail(req.Email)
	account, err := s.store.Get(s.index.Of(email))
	if err != nil || strings.ContainsAny(email, " \r\n") {
		// The answer for a wrong key too: it does not say who has an account.
		refuse(w, http.StatusUnauthorized, "the request is not signed by this account's key")
		return
	}
	if err := s.verifyKeySigned(r.Context(), req.keySigned, "selfcustody-"+req.Stage, email, "", eligiblePayload(req.EligibleAt), account); err != nil {
		if isPQError(err) {
			refuse(w, pqStatus(err), err.Error())
			return
		}
		refuse(w, http.StatusUnauthorized, "the request is not signed by this account's key")
		return
	}
	if ok, wait := s.codes.mayEmail("selfcustody-"+req.Stage+":"+account.Index, now); !ok {
		w.Header().Set("Retry-After", retryAfter(wait))
		refuse(w, http.StatusTooManyRequests, "a notice was sent a moment ago; try again in "+wait.Round(time.Second).String())
		return
	}
	subject, body := selfCustodyEmail(req.Lang, req.Stage, now, time.Unix(req.EligibleAt, 0))
	if err := s.mailer.Send(email, subject, body); err != nil {
		log.Printf("self-custody notice (%s) not sent to %s: %v", req.Stage, account.Address, err)
		refuse(w, http.StatusServiceUnavailable, "the notice could not be sent; try again later")
		return
	}
	log.Printf("self-custody notice (%s) sent: %s", req.Stage, account.Address)
	respond(w, map[string]bool{"sent": true})
}

// eligiblePayload puts the date under the signature.
func eligiblePayload(at int64) []byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], uint64(at))
	return b[:]
}

const selfCustodyPage = "https://pay.yamaletech.com/app/"

func selfCustodyEmail(lang, stage string, now, eligible time.Time) (string, string) {
	at := now.UTC().Format("2006-01-02 15:04") + " UTC"
	from := eligible.UTC().Format("2006-01-02 15:04") + " UTC"
	if strings.HasPrefix(lang, "fr") {
		switch stage {
		case "requested":
			return "Demande de clé privée sur votre compte Yamale",
				"Quelqu'un demande la clé privée de votre compte Yamale (" + at + "). La demande pourra être confirmée à partir du " + from + ". " +
					"Après cela, la clé suffira pour utiliser le compte, pour toujours.\n\n" +
					"Si ce n'est pas vous, annulez-la avant cette date : ouvrez Yamale Pay et touchez « Annuler la demande ».\n" + selfCustodyPage + "\n" +
					"Changez ensuite votre mot de passe.\n\n" +
					"Si c'est vous, il n'y a rien à faire avant cette date.\n"
		case "cancelled":
			return "Demande de clé privée annulée",
				"La demande de clé privée de votre compte Yamale a été annulée le " + at + ". Rien n'a changé sur votre compte.\n"
		}
		return "La clé privée de votre compte Yamale a été prise",
			"La demande de clé privée de votre compte Yamale a été confirmée le " + at + ". C'est définitif : toute personne qui a cette clé peut utiliser le compte.\n\n" +
				"Si ce n'est pas vous, déplacez tout de suite ce que contient ce compte vers un nouveau compte.\n"
	}
	switch stage {
	case "requested":
		return "Private key requested on your Yamale account",
			"Somebody is asking for the private key of your Yamale account (" + at + "). The request can be confirmed from " + from + ". " +
				"After that, the key alone will be enough to use the account, for good.\n\n" +
				"If this was not you, cancel it before then: open Yamale Pay and choose \"Cancel the request\".\n" + selfCustodyPage + "\n" +
				"Then change your password.\n\n" +
				"If it was you, there is nothing to do before that date.\n"
	case "cancelled":
		return "Private key request cancelled",
			"The request for the private key of your Yamale account was cancelled on " + at + ". Nothing has changed on your account.\n"
	}
	return "The private key of your Yamale account was taken",
		"The request for the private key of your Yamale account was confirmed on " + at + ". This is final: anyone who has the key can use the account.\n\n" +
			"If this was not you, move everything in this account to a new one at once.\n"
}
