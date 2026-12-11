//go:build go1.26

// The build line is not decoration: crypto/hpke and crypto/mlkem/mlkemtest are
// Go 1.26 packages, while go.mod still declares 1.25, so without it go vet
// refuses this file. It raises the language version of this file only.

package xwing

import (
	"bytes"
	"crypto/ecdh"
	"crypto/hpke"
	"crypto/mlkem"
	"crypto/mlkem/mlkemtest"
	"encoding/hex"
	"encoding/json"
	"os"
	"testing"
)

type draftVector struct {
	Seed  string `json:"seed"`
	ESeed string `json:"eseed"`
	SS    string `json:"ss"`
	SK    string `json:"sk"`
	PK    string `json:"pk"`
	CT    string `json:"ct"`
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func draftVectors(t *testing.T) []draftVector {
	t.Helper()
	raw, err := os.ReadFile("../testdata/vectors/xwing-draft.json")
	if err != nil {
		t.Fatal(err)
	}
	var vs []draftVector
	if err := json.Unmarshal(raw, &vs); err != nil {
		t.Fatal(err)
	}
	if len(vs) == 0 {
		t.Fatal("no X-Wing vectors: every case below would pass by iterating over nothing")
	}
	return vs
}

// The draft's own vectors, with the encapsulation randomness they record:
// eseed is 32 bytes of ML-KEM coins followed by the 32-byte X25519 ephemeral.
func TestDraftVectors(t *testing.T) {
	for i, v := range draftVectors(t) {
		k, err := NewPrivateKey(unhex(t, v.Seed))
		if err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		if !bytes.Equal(k.Seed(), unhex(t, v.SK)) {
			t.Fatalf("vector %d: the private key is the seed", i)
		}
		if !bytes.Equal(k.PublicKey(), unhex(t, v.PK)) {
			t.Fatalf("vector %d: public key differs", i)
		}
		eseed := unhex(t, v.ESeed)
		eph, err := ecdh.X25519().NewPrivateKey(eseed[32:])
		if err != nil {
			t.Fatal(err)
		}
		ss, ct, err := encapsulate(k.PublicKey(), func(ek *mlkem.EncapsulationKey768) ([]byte, []byte, error) {
			return mlkemtest.Encapsulate768(ek, eseed[:32])
		}, eph)
		if err != nil {
			t.Fatalf("vector %d: %v", i, err)
		}
		if !bytes.Equal(ct, unhex(t, v.CT)) {
			t.Fatalf("vector %d: ciphertext differs", i)
		}
		if !bytes.Equal(ss, unhex(t, v.SS)) {
			t.Fatalf("vector %d: shared secret differs", i)
		}
		got, err := k.Decapsulate(ct)
		if err != nil || !bytes.Equal(got, ss) {
			t.Fatalf("vector %d: decapsulation gave a different secret (%v)", i, err)
		}
	}
}

// The standard library's MLKEM768-X25519 is X-Wing. Its public key from the
// same seed must be byte-identical to ours, which pins the seed expansion.
func TestPublicKeyMatchesTheStandardLibrary(t *testing.T) {
	for i, v := range draftVectors(t) {
		std, err := hpke.MLKEM768X25519().NewPrivateKey(unhex(t, v.Seed))
		if err != nil {
			t.Fatal(err)
		}
		k, err := NewPrivateKey(unhex(t, v.Seed))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(std.PublicKey().Bytes(), k.PublicKey()) {
			t.Fatalf("vector %d: crypto/hpke derives a different public key", i)
		}
	}
}

func TestRoundTripAndAStrangerGetsADifferentSecret(t *testing.T) {
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	stranger, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	ss, ct, err := Encapsulate(k.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	if len(ss) != SharedSecretSize || len(ct) != CiphertextSize {
		t.Fatalf("sizes %d and %d", len(ss), len(ct))
	}
	got, err := k.Decapsulate(ct)
	if err != nil || !bytes.Equal(got, ss) {
		t.Fatalf("round trip failed: %v", err)
	}
	// ML-KEM rejects implicitly: the wrong key yields a different secret
	// rather than an error, and the AEAD tag above it is what refuses.
	other, err := stranger.Decapsulate(ct)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(other, ss) {
		t.Fatal("a stranger derived the same secret")
	}
}

// The X25519 half of the public key is the public key of X25519(), which is
// what lets one seed open both classical and hybrid envelope blocks.
func TestTheX25519PartIsTheDerivedKey(t *testing.T) {
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(X25519Part(k.PublicKey()), k.X25519().PublicKey().Bytes()) {
		t.Fatal("X25519Part disagrees with X25519()")
	}
}

func TestValidatePublicKey(t *testing.T) {
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	if err := ValidatePublicKey(k.PublicKey()); err != nil {
		t.Fatalf("a real key was refused: %v", err)
	}
	if err := ValidatePublicKey(k.PublicKey()[:PublicKeySize-1]); err == nil {
		t.Fatal("a short key was accepted")
	}
	zeroX := append([]byte(nil), k.PublicKey()...)
	copy(zeroX[mlkem.EncapsulationKeySize768:], make([]byte, 32))
	if err := ValidatePublicKey(zeroX); err == nil {
		t.Fatal("an all-zero X25519 half was accepted")
	}
	// u = 1 is a low-order point: it parses, but X25519 against it is all
	// zero, so every Encapsulate to such a key would fail.
	lowOrder := append([]byte(nil), k.PublicKey()...)
	copy(lowOrder[mlkem.EncapsulationKeySize768:], make([]byte, 32))
	lowOrder[mlkem.EncapsulationKeySize768] = 1
	if err := ValidatePublicKey(lowOrder); err == nil {
		t.Fatal("a low-order X25519 half (u = 1) was accepted")
	}
	if _, _, err := Encapsulate(lowOrder); err == nil {
		t.Fatal("Encapsulate succeeded to a low-order key")
	}
	// The RFC 7748 / libsodium low-order encodings, little-endian, including
	// the non-canonical ones. Each must be refused.
	for name, enc := range map[string]string{
		"0":        "0000000000000000000000000000000000000000000000000000000000000000",
		"1":        "0100000000000000000000000000000000000000000000000000000000000000",
		"order 8":  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
		"order 8b": "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
		"p-1":      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"p":        "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"p+1":      "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
	} {
		x, err := hex.DecodeString(enc)
		if err != nil {
			t.Fatal(err)
		}
		pk := append([]byte(nil), k.PublicKey()...)
		copy(pk[mlkem.EncapsulationKeySize768:], x)
		if err := ValidatePublicKey(pk); err == nil {
			t.Errorf("low-order encoding %s was accepted", name)
		}
	}
	// 0xFFF in the first 12-bit coefficient is above q = 3329, which FIPS 203
	// requires an encapsulation key check to refuse.
	badM := append([]byte(nil), k.PublicKey()...)
	badM[0], badM[1] = 0xff, 0x0f
	if err := ValidatePublicKey(badM); err == nil {
		t.Fatal("an ML-KEM half with an out-of-range coefficient was accepted")
	}
	if _, err := NewPrivateKey(make([]byte, SeedSize-1)); err == nil {
		t.Fatal("a short seed was accepted")
	}
}
