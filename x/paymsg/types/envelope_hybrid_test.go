package types_test

import (
	"bytes"
	"crypto/ecdh"
	"crypto/rand"
	"testing"

	"github.com/stretchr/testify/require"

	"yamale/blockchain/x/paymsg/types"
	"yamale/blockchain/xwing"
)

func samplePayload() types.PaymentMetadata {
	return types.PaymentMetadata{
		Salt:                  bytes.Repeat([]byte{7}, types.MetadataSaltLength),
		PurposeCode:           "SALA",
		RemittanceInformation: "March salary",
	}
}

func hybridParty(t *testing.T) (*xwing.PrivateKey, types.Recipient) {
	t.Helper()
	k, err := xwing.GenerateKey()
	require.NoError(t, err)
	return k, types.Recipient{PublicKey: xwing.X25519Part(k.PublicKey()), XWingPublicKey: k.PublicKey()}
}

func classicalParty(t *testing.T) (*ecdh.PrivateKey, types.Recipient) {
	t.Helper()
	k, err := ecdh.X25519().GenerateKey(rand.Reader)
	require.NoError(t, err)
	return k, types.Recipient{PublicKey: k.PublicKey().Bytes()}
}

var hybridAAD = types.PaymentAAD("yml1bankone", "E2E-HYBRID")

func TestAnAllHybridEnvelopeIsVersionTwoWithNoClassicalBlock(t *testing.T) {
	payer, payerR := hybridParty(t)
	payee, payeeR := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{payerR, payeeR}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersionHybrid), env.Version)
	require.Zero(t, env.ClassicalBlocks())
	for _, b := range env.Recipients {
		require.Len(t, b.KemCiphertext, xwing.CiphertextSize)
		require.Empty(t, b.EphemeralPublicKey)
	}
	for _, k := range []*xwing.PrivateKey{payer, payee} {
		got, err := types.OpenPayloadXWing(env, k, hybridAAD)
		require.NoError(t, err)
		require.Equal(t, "March salary", got.RemittanceInformation)
	}
}

// Readers that predate version 2 must keep working for every payment sealed
// to classical keys only, so such an envelope is still written as version 1.
func TestAnAllClassicalEnvelopeStaysVersionOne(t *testing.T) {
	_, a := classicalParty(t)
	_, b := classicalParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{a, b}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersion), env.Version)
	require.Equal(t, 2, env.ClassicalBlocks())
}

func TestAMixedEnvelopeOpensForBothKindsAndCountsItsClassicalBlock(t *testing.T) {
	payer, payerR := hybridParty(t)
	regulator, regulatorR := classicalParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{payerR, regulatorR}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersionHybrid), env.Version)
	require.Equal(t, 1, env.ClassicalBlocks())

	_, err = types.OpenPayloadXWing(env, payer, hybridAAD)
	require.NoError(t, err)
	_, err = types.OpenPayload(env, regulator, hybridAAD)
	require.NoError(t, err)
}

// A sender that only knows the classical half seals a version 1 block; the
// holder of the seed opens it with the X25519 key the seed also holds.
func TestASeedOpensABlockSealedToItsX25519Half(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{{PublicKey: r.PublicKey}}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersion), env.Version)
	_, err = types.OpenPayloadXWing(env, k, hybridAAD)
	require.NoError(t, err)
}

// Breaking X25519 must not be enough: the classical half alone cannot open a
// hybrid block, which is the whole point of version 2.
func TestTheX25519HalfAloneCannotOpenAHybridBlock(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	_, err = types.OpenPayload(env, k.X25519(), hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeUnreadable)
}

func TestAStrangerCannotOpenAHybridEnvelope(t *testing.T) {
	_, r := hybridParty(t)
	stranger, _ := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	_, err = types.OpenPayloadXWing(env, stranger, hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeUnreadable)
}

func TestATamperedKEMCiphertextDoesNotOpen(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	env.Recipients[0].KemCiphertext[10] ^= 1
	_, err = types.OpenPayloadXWing(env, k, hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeUnreadable)
}

func TestARecipientWhoseHalvesDisagreeIsRefused(t *testing.T) {
	_, r := hybridParty(t)
	_, other := classicalParty(t)
	_, err := types.SealPayload(samplePayload(),
		[]types.Recipient{{PublicKey: other.PublicKey, XWingPublicKey: r.XWingPublicKey}}, hybridAAD)
	require.Error(t, err)
}

// Re-sealing is how an envelope written before hybrid keys stops being
// harvestable: open it, seal it again to the recipients' current keys.
func TestResealTurnsAClassicalEnvelopeHybrid(t *testing.T) {
	payer, payerR := hybridParty(t)
	payee, payeeR := hybridParty(t)
	old, err := types.SealPayload(samplePayload(),
		[]types.Recipient{{PublicKey: payerR.PublicKey}, {PublicKey: payeeR.PublicKey}}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, 2, old.ClassicalBlocks())

	resealed, err := types.ResealPayload(old, payer, []types.Recipient{payerR, payeeR}, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, uint32(types.EnvelopeVersionHybrid), resealed.Version)
	require.Zero(t, resealed.ClassicalBlocks())
	got, err := types.OpenPayloadXWing(resealed, payee, hybridAAD)
	require.NoError(t, err)
	require.Equal(t, "March salary", got.RemittanceInformation)
}

func TestAnUnknownVersionIsRefused(t *testing.T) {
	k, r := hybridParty(t)
	env, err := types.SealPayload(samplePayload(), []types.Recipient{r}, hybridAAD)
	require.NoError(t, err)
	env.Version = 3
	_, err = types.OpenPayloadXWing(env, k, hybridAAD)
	require.ErrorIs(t, err, types.ErrEnvelopeMalformed)
	require.False(t, types.SupportedEnvelopeVersion(3))
}
