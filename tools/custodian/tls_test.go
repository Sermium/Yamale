package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// writeSelfSigned writes a self-signed certificate and key the way the hosts
// make them (openssl req -x509), and returns the certificate for pinning.
func writeSelfSigned(t *testing.T, dir string) (certPath, keyPath string, cert *x509.Certificate) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "recovery.yamale.internal"},
		DNSNames:              []string{"recovery.yamale.internal"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		BasicConstraintsValid: true,
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ = x509.ParseCertificate(der)
	kder, _ := x509.MarshalECPrivateKey(key)
	certPath, keyPath = filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key")
	os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600)
	os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kder}), 0o600)
	return certPath, keyPath, cert
}

// serveHybrid starts the service's TLS listener on a free port with a trivial
// handler, and returns its address.
func serveHybrid(t *testing.T, certPath, keyPath string) string {
	t.Helper()
	cfg, err := hybridTLSConfig(certPath, keyPath)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok")) }),
		TLSConfig: cfg}
	go srv.Serve(tls.NewListener(ln, cfg))
	t.Cleanup(func() { srv.Close() })
	return ln.Addr().String()
}

func dialWith(addr string, cert *x509.Certificate, curves ...tls.CurveID) (*tls.Conn, error) {
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	return tls.Dial("tcp", addr, &tls.Config{RootCAs: pool, ServerName: "recovery.yamale.internal",
		CurvePreferences: curves})
}

// The point of the change: a recording of this connection must not be
// decryptable by breaking X25519 alone, so the hybrid group is the only one.
func TestHybridTLSNegotiatesMLKEM(t *testing.T) {
	c, k, cert := writeSelfSigned(t, t.TempDir())
	addr := serveHybrid(t, c, k)
	conn, err := dialWith(addr, cert, tls.X25519MLKEM768, tls.X25519)
	if err != nil {
		t.Fatalf("hybrid handshake failed: %v", err)
	}
	defer conn.Close()
	st := conn.ConnectionState()
	if st.Version != tls.VersionTLS13 {
		t.Fatalf("version %x, want TLS 1.3", st.Version)
	}
	if st.CurveID != tls.X25519MLKEM768 {
		t.Fatalf("negotiated %v, want X25519MLKEM768", st.CurveID)
	}
}

// A client that offers only classical groups is refused rather than served:
// falling back would make the hybrid group decorative.
func TestHybridTLSRefusesClassicalOnly(t *testing.T) {
	c, k, cert := writeSelfSigned(t, t.TempDir())
	addr := serveHybrid(t, c, k)
	for _, curve := range []tls.CurveID{tls.X25519, tls.CurveP256} {
		conn, err := dialWith(addr, cert, curve)
		if err == nil {
			conn.Close()
			t.Fatalf("handshake offering only %v succeeded", curve)
		}
	}
}

// TLS 1.2 has no hybrid group at all, so it is refused too.
func TestHybridTLSRefusesTLS12(t *testing.T) {
	c, k, cert := writeSelfSigned(t, t.TempDir())
	addr := serveHybrid(t, c, k)
	pool := x509.NewCertPool()
	pool.AddCert(cert)
	conn, err := tls.Dial("tcp", addr, &tls.Config{RootCAs: pool, ServerName: "recovery.yamale.internal",
		MaxVersion: tls.VersionTLS12})
	if err == nil {
		conn.Close()
		t.Fatal("TLS 1.2 handshake succeeded")
	}
}

// Half a configuration is refused at start-up, not discovered as plain HTTP.
func TestHybridTLSConfigNeedsBothFiles(t *testing.T) {
	c, _, _ := writeSelfSigned(t, t.TempDir())
	if _, err := hybridTLSConfig(c, ""); err == nil || !strings.Contains(err.Error(), "key") {
		t.Fatalf("missing key accepted: %v", err)
	}
	if _, err := hybridTLSConfig("", c); err == nil || !strings.Contains(err.Error(), "cert") {
		t.Fatalf("missing certificate accepted: %v", err)
	}
}

// The plain listener exists for a proxy on the same host; anything that would
// put it on a network is refused, since that is the hop TLS is there to cover.
func TestLoopbackOnly(t *testing.T) {
	for _, ok := range []string{"127.0.0.1:8101", "[::1]:8101"} {
		if err := loopbackOnly(ok); err != nil {
			t.Errorf("%s refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"100.64.0.1:8101", "0.0.0.0:8101", ":8101", "[::]:8101", "example.com:8101", "localhost:8101", "127.0.0.1"} {
		if err := loopbackOnly(bad); err == nil {
			t.Errorf("%s accepted", bad)
		}
	}
}
