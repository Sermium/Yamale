package types

import sdkerrors "cosmossdk.io/errors"

// Errors are numbered from 2; code 1 is reserved for the SDK's internal error.
var (
	ErrAlreadyRegistered = sdkerrors.Register(ModuleName, 2,
		"this account already holds an identifier")
	ErrNotRegistered = sdkerrors.Register(ModuleName, 3,
		"this account holds no identifier")
	ErrNotFound = sdkerrors.Register(ModuleName, 4,
		"no account holds that identifier")
	ErrMalformedID = sdkerrors.Register(ModuleName, 5,
		"that is not a well-formed identifier")
	ErrInvalidParams = sdkerrors.Register(ModuleName, 6,
		"invalid parameters")
	// Exhausted cannot happen at 32^8 with a nonce that keeps incrementing, and
	// the loop that would spin forever if it did must still have a way out.
	ErrExhausted = sdkerrors.Register(ModuleName, 7,
		"could not derive an unused identifier")
	ErrInvalidSigner = sdkerrors.Register(ModuleName, 8,
		"invalid authority for this message")
	// The refusal the perimeter is built on. Not a permissive default and not a
	// placeholder country: an account whose jurisdiction nobody has recorded
	// gets no identifier, so there is no account on the rail whose perimeter is
	// unknown and no state for anyone to reason about or exploit.
	ErrNoJurisdiction = sdkerrors.Register(ModuleName, 9,
		"this account has no recorded jurisdiction")
	ErrInvalidCountry = sdkerrors.Register(ModuleName, 10,
		"that is not an assigned ISO 3166-1 alpha-2 country code")
	// Raised when a participant that did not onboard the account, or that is no
	// longer approved, tries to record where it is. The country is evidence
	// gathered by whoever performed the KYC; anyone else asserting it is a
	// guess wearing the same clothes.
	ErrNotTheRecorder = sdkerrors.Register(ModuleName, 11,
		"only the account's approved participant or a foundation administrator may record its jurisdiction")
	// A participant may record a country once. Changing one already recorded is
	// an authority's act, because a participant able to rewrite it could move a
	// customer out from under the authority investigating them.
	ErrJurisdictionSet = sdkerrors.Register(ModuleName, 12,
		"this account's jurisdiction is already recorded; only a foundation administrator may correct it")
	// Raised before a key that is not an X25519 public key can be published.
	// The check has to be here because nothing downstream can make it: an
	// envelope sealed to a malformed key is well-formed, stores cleanly and
	// opens for nobody.
	ErrInvalidViewingKey = sdkerrors.Register(ModuleName, 13,
		"that is not a 32-byte X25519 public key")
	// Distinguishes a version that was never published from one that was. A
	// reader told only "not found" cannot tell a key it should ask an older
	// registry for from one that never existed.
	ErrViewingKeyNotFound = sdkerrors.Register(ModuleName, 14,
		"this account has published no viewing key at that version")
	ErrNoRegulator = sdkerrors.Register(ModuleName, 15,
		"no regulator is appointed for that country")
	ErrInvalidAuditorGrant = sdkerrors.Register(ModuleName, 16,
		"an auditor grant must expire at a future height, and only so many may be live at once")
	// Raised when a grant names no role, or a number that is not one. The zero
	// value is reserved as unspecified, so this is what a message with the role
	// field left unset gets — never a default.
	ErrInvalidRole = sdkerrors.Register(ModuleName, 17,
		"that is not a role that can be held, and an unset role is never a default")
	// Raised when a grant's *where* is neither an assigned country code nor the
	// chain-wide marker. The foundation's reserved code lands here too: it marks
	// the absence of a perimeter, and a grant over nowhere that reads like a
	// grant over everywhere is the one confusion this module cannot allow.
	ErrInvalidScope = sdkerrors.Register(ModuleName, 18,
		"a role's jurisdiction must be an assigned country code or the chain-wide marker")
	// The refusal the whole of piece three exists to produce: the actor holds no
	// grant of that role reaching that perimeter. Raised for an actor with no
	// grants at all as readily as for one whose grant names another country —
	// there is no state in which the absence of a grant permits an action.
	ErrOutOfScope = sdkerrors.Register(ModuleName, 19,
		"this account holds no grant of that role covering that jurisdiction")
	// Raised when a role would be granted to a plain key. A role is only worth
	// the office that holds it, and an office that is one key is one bribe.
	ErrHolderNotGroup = sdkerrors.Register(ModuleName, 20,
		"a role holder must be an x/group account, so that acting on it is M-of-N")
	// Distinguishes revoking a grant that was never made from revoking one that
	// was. An operator told only "done" cannot tell that they revoked the
	// jurisdiction they meant from that they revoked nothing at all.
	ErrGrantNotFound = sdkerrors.Register(ModuleName, 21,
		"no such grant: this account does not hold that role in that jurisdiction")
	// Raised when the perimeter check cannot be made because the module that
	// would answer it was not wired in. It fails closed on purpose: a check that
	// is skipped when its dependency is missing is a check that a wiring mistake
	// silently removes, which is worse than one that is absent on purpose.
	ErrNoScopeKeeper = sdkerrors.Register(ModuleName, 22,
		"the jurisdictional perimeter cannot be checked because the registry is not wired in")
	// Raised whenever what an office IS and what its authority REQUIRES fail to
	// agree. Three cases reach it, which is why the text is a statement about the
	// disagreement rather than about any one of them:
	//
	//   - an office that reduced its own threshold, or lost members without
	//     replacing them, and no longer meets the shape its grant records;
	//   - a grant that would require more than the office it names can offer,
	//     refused before it is written;
	//   - a re-grant that would lower or drop a requirement already recorded.
	//
	// The first phrasing named only the first case — "this office no longer keeps
	// the M-of-N its authority was granted under" — and a live devnet run showed
	// it appended to the other two, where "no longer" describes a history that did
	// not happen. A registered message is a summary of the code and is read in
	// every context the code is raised in, so it has to be true in all of them.
	//
	// A code of its own rather than ErrOutOfScope, because the two send an
	// operator to different places. Out of scope means this office never had that
	// authority here; this is a question about the group behind an authority it
	// does hold, and the fix is usually a proposal the office passes by itself.
	ErrOfficeShape = sdkerrors.Register(ModuleName, 23,
		"an office's M-of-N and the shape its authority requires do not agree")
	// Raised when an address that already has post-quantum keys bound offers
	// different ones. First write wins: a binding the owner could replace is one
	// an attacker who briefly held the secp256k1 key could replace, so a change
	// goes through governance (MsgClearPQBinding) and is never a second bind.
	ErrPQBindingExists = sdkerrors.Register(ModuleName, 24,
		"this address already has post-quantum keys bound; only governance can clear them")
	// Distinguishes clearing a binding that was never made from clearing one
	// that was, for the same reason ErrGrantNotFound does.
	ErrPQBindingNotFound = sdkerrors.Register(ModuleName, 25,
		"this address has no post-quantum keys bound")
	// Raised for any binding the chain could not verify: the wrong sizes, a
	// secp256k1 key that is not the signer's, or either signature failing. The
	// wrapped text says which.
	ErrPQBindingInvalid = sdkerrors.Register(ModuleName, 26,
		"that is not a valid post-quantum binding for the signer")
	// Raised when an account that has bound post-quantum keys sends a
	// transaction with its secp256k1 signature alone while governance requires
	// both. A code of its own, because the remedy is the app's: sign again with
	// both keys, or reload an app from before the rule.
	ErrPQSignatureRequired = sdkerrors.Register(ModuleName, 27,
		"this account has post-quantum keys bound, so its transactions need a post-quantum signature too")
	// Raised for any post-quantum transaction signature the chain could not
	// accept: one that does not verify, names an account that did not sign or
	// has no keys bound, or is not where it must be in the body. The wrapped
	// text says which.
	ErrPQSignatureInvalid = sdkerrors.Register(ModuleName, 28,
		"that is not a valid post-quantum signature of this transaction")
)
