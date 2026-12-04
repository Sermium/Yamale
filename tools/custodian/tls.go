package main

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net"
)

// hybridTLSConfig is the server side of the hop from the gate on yamale-us to
// the recovery service on the Pi (docs/superpowers/specs/2026-12-03-post-
// quantum-design.md, step 1).
//
// Every request on that hop carries a password in its body. The tunnel it
// crosses (WireGuard) agrees its keys with Curve25519 only, so a recording of
// it could be read once elliptic curves fall. TLS here is the layer that
// cannot be: the key exchange is X25519 combined with ML-KEM-768, and it is
// the ONLY group offered. A client that cannot do it is refused rather than
// served classically, because a fallback would make the hybrid group
// decorative - an attacker able to strip it from the ClientHello would get
// exactly the connection we are trying to retire. TLS 1.3 only, since 1.2 has
// no hybrid group.
//
// The certificate is self-signed and pinned by the gate; its signature is
// classical, which is fine: a signature cannot be harvested and broken later,
// only forged by somebody who already has the quantum computer.
func hybridTLSConfig(certFile, keyFile string) (*tls.Config, error) {
	if certFile == "" {
		return nil, errors.New("--tls-cert-file is required with --tls-key-file")
	}
	if keyFile == "" {
		return nil, errors.New("--tls-key-file is required with --tls-cert-file")
	}
	cert, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return nil, fmt.Errorf("loading the TLS certificate and key: %w", err)
	}
	return &tls.Config{
		Certificates:     []tls.Certificate{cert},
		MinVersion:       tls.VersionTLS13,
		CurvePreferences: []tls.CurveID{tls.X25519MLKEM768},
	}, nil
}

// loopbackOnly admits the address of the optional plain-HTTP listener only if
// it cannot be reached from another machine. It exists for a proxy on the
// same host (the Pi's own nginx, whose OpenSSL has no ML-KEM); traffic on the
// loopback interface never crosses a network, so there is nothing to record.
// A literal address only: a name such as localhost resolves wherever the host
// file says.
func loopbackOnly(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("--plain-listen %q: %w", addr, err)
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return nil
	}
	return fmt.Errorf("--plain-listen %q: only a loopback address may serve without TLS", addr)
}
