package types_test

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/x/paymsg/types"
	"yamale/blockchain/xwing"
)

// hybridVectorFile holds one recorded version 2 envelope that the Go and the
// TypeScript suites both open. Sealing is randomised, so the file is written
// once, on request, and committed:
//
//	YAMALE_WRITE_VECTORS=1 go test ./x/paymsg/types -run TestWriteHybridEnvelopeVectors
const hybridVectorFile = "../../../testdata/vectors/confidentiality-hybrid.json"

// hybridVectorParty is named apart from the hybridParty helper in
// envelope_hybrid_test.go, which lives in this same package.
type hybridVectorParty struct {
	Role              string `json:"role"`
	Kind              string `json:"kind"`
	SeedHex           string `json:"seed_hex,omitempty"`
	PrivateKeyHex     string `json:"private_key_hex,omitempty"`
	PublicKeyHex      string `json:"public_key_hex"`
	XWingPublicKeyHex string `json:"xwing_public_key_hex,omitempty"`
	KeyIDHex          string `json:"key_id_hex"`
}

type hybridEnvelopeVector struct {
	Name                   string              `json:"name"`
	InstructingParticipant string              `json:"instructing_participant"`
	EndToEndID             string              `json:"end_to_end_id"`
	AADHex                 string              `json:"aad_hex"`
	EnvelopeHex            string              `json:"envelope_hex"`
	Version                uint32              `json:"version"`
	ClassicalBlocks        int                 `json:"classical_blocks"`
	SaltHex                string              `json:"salt_hex"`
	PurposeCode            string              `json:"purpose_code"`
	RemittanceInformation  string              `json:"remittance_information"`
	HashHex                string              `json:"hash_hex"`
	Readers                []hybridVectorParty `json:"readers"`
	NonReaders             []hybridVectorParty `json:"non_readers"`
}

type hybridVectors struct {
	Note      string                 `json:"note"`
	Envelopes []hybridEnvelopeVector `json:"payload_envelope"`
}

func newHybridVectorParty(t *testing.T, role string) (hybridVectorParty, types.Recipient) {
	t.Helper()
	k, err := xwing.GenerateKey()
	require.NoError(t, err)
	return hybridVectorParty{
		Role: role, Kind: "hybrid",
		SeedHex:           hex.EncodeToString(k.Seed()),
		PublicKeyHex:      hex.EncodeToString(xwing.X25519Part(k.PublicKey())),
		XWingPublicKeyHex: hex.EncodeToString(k.PublicKey()),
		KeyIDHex:          hex.EncodeToString(types.KeyID(k.PublicKey())),
	}, types.Recipient{PublicKey: xwing.X25519Part(k.PublicKey()), XWingPublicKey: k.PublicKey()}
}

func newClassicalVectorParty(t *testing.T, role string) (hybridVectorParty, types.Recipient) {
	t.Helper()
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	require.NoError(t, err)
	return hybridVectorParty{
		Role: role, Kind: "classical",
		PrivateKeyHex: hex.EncodeToString(k.Bytes()),
		PublicKeyHex:  hex.EncodeToString(k.PublicKey().Bytes()),
		KeyIDHex:      hex.EncodeToString(types.KeyID(k.PublicKey().Bytes())),
	}, types.Recipient{PublicKey: k.PublicKey().Bytes()}
}

func TestWriteHybridEnvelopeVectors(t *testing.T) {
	if os.Getenv("YAMALE_WRITE_VECTORS") != "1" {
		t.Skip("writes testdata; set YAMALE_WRITE_VECTORS=1 to regenerate on purpose")
	}
	payer, payerR := newHybridVectorParty(t, "payer")
	payee, payeeR := newHybridVectorParty(t, "payee")
	regulator, regulatorR := newClassicalVectorParty(t, "regulator")
	strangerH, _ := newHybridVectorParty(t, "stranger with a hybrid key")
	strangerC, _ := newClassicalVectorParty(t, "stranger with a classical key")

	payload := samplePayload()
	hash, err := payload.Hash()
	require.NoError(t, err)
	const participant, e2e = "yml1bankone", "E2E-HYBRID-VECTOR-1"
	aad := types.PaymentAAD(participant, e2e)
	env, err := types.SealPayload(payload, []types.Recipient{payerR, payeeR, regulatorR}, aad)
	require.NoError(t, err)
	blob, err := env.Marshal()
	require.NoError(t, err)

	out := hybridVectors{
		Note: "Written by TestWriteHybridEnvelopeVectors (x/paymsg/types). Read by x/paymsg/types and clients/sdk; regenerate deliberately or both suites go red.",
		Envelopes: []hybridEnvelopeVector{{
			Name:                   "two hybrid recipients and a classical regulator",
			InstructingParticipant: participant,
			EndToEndID:             e2e,
			AADHex:                 hex.EncodeToString(aad),
			EnvelopeHex:            hex.EncodeToString(blob),
			Version:                env.Version,
			ClassicalBlocks:        env.ClassicalBlocks(),
			SaltHex:                hex.EncodeToString(payload.Salt),
			PurposeCode:            payload.PurposeCode,
			RemittanceInformation:  payload.RemittanceInformation,
			HashHex:                hex.EncodeToString(hash),
			Readers:                []hybridVectorParty{payer, payee, regulator},
			NonReaders:             []hybridVectorParty{strangerH, strangerC},
		}},
	}
	encoded, err := json.MarshalIndent(out, "", "  ")
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(filepath.Clean(hybridVectorFile), append(encoded, '\n'), 0o644))
}

func TestHybridEnvelopeVectorsOpenForEveryRecordedReader(t *testing.T) {
	blob, err := os.ReadFile(filepath.Clean(hybridVectorFile))
	require.NoError(t, err)
	var v hybridVectors
	require.NoError(t, json.Unmarshal(blob, &v))
	require.NotEmpty(t, v.Envelopes, "no hybrid vectors: every case below would pass vacuously")

	for _, e := range v.Envelopes {
		var env types.PayloadEnvelope
		require.NoError(t, env.Unmarshal(mustHex(t, e.EnvelopeHex)))
		require.Equal(t, e.Version, env.Version)
		require.Equal(t, e.ClassicalBlocks, env.ClassicalBlocks())
		aad := types.PaymentAAD(e.InstructingParticipant, e.EndToEndID)
		require.Equal(t, e.AADHex, hex.EncodeToString(aad))

		open := func(p hybridVectorParty) (types.PaymentMetadata, error) {
			if p.Kind == "hybrid" {
				k, err := xwing.NewPrivateKey(mustHex(t, p.SeedHex))
				require.NoError(t, err)
				require.Equal(t, p.XWingPublicKeyHex, hex.EncodeToString(k.PublicKey()))
				require.Equal(t, p.PublicKeyHex, hex.EncodeToString(xwing.X25519Part(k.PublicKey())))
				require.Equal(t, p.KeyIDHex, hex.EncodeToString(types.KeyID(k.PublicKey())))
				return types.OpenPayloadXWing(env, k, aad)
			}
			k, err := ecdh.X25519().NewPrivateKey(mustHex(t, p.PrivateKeyHex))
			require.NoError(t, err)
			require.Equal(t, p.PublicKeyHex, hex.EncodeToString(k.PublicKey().Bytes()))
			return types.OpenPayload(env, k, aad)
		}

		require.NotEmpty(t, e.Readers)
		for _, r := range e.Readers {
			got, err := open(r)
			require.NoError(t, err, "the %s could not open the recorded envelope", r.Role)
			require.Equal(t, e.RemittanceInformation, got.RemittanceInformation)
			require.NoError(t, types.VerifyMetadata(got, mustHex(t, e.HashHex)))
		}
		require.NotEmpty(t, e.NonReaders)
		for _, r := range e.NonReaders {
			_, err := open(r)
			require.ErrorIs(t, err, types.ErrEnvelopeUnreadable, "the %s must not open this envelope", r.Role)
		}
	}
}
