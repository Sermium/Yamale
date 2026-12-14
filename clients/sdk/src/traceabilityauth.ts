/**
 * Signing requests to traceability-api: the browser's half of
 * tools/traceabilityapi/auth.go, pinned by tools/traceabilityapi/testdata/vectors.json.
 *
 *   yamale-traceability/v1:<purpose>:<chain id>:<subject>:<issued, unix seconds>
 *
 * The subject binds the signature to the request's content: the file's
 * fingerprint, "<jeweler id>.<fingerprint>" for a profile, the signer's own
 * address for sponsorship.
 */

import { sha256 } from '@noble/hashes/sha2';

import { signingKey } from './accountsecret.ts';
import { compressedPublicKey, signArbitrary, toBase64, toHex } from './jewel.ts';
import { pqSign, PQ_SIGNATURE_HEADER, REQUEST_CONTEXT } from './pqsign.ts';

export type TraceabilityPurpose = 'file' | 'profile' | 'sponsor' | 'application' | 'catalogue-import' | 'catalogue-read' | 'design-save' | 'design-confirm' | 'cardvault-read' | 'cardvault-put' | 'onboard' | 'person-save' | 'person-read' | 'person-lookup' | 'transfer-notify' | 'request-create' | 'requests-read' | 'request-update' | 'pq-activate' | 'pq-claim';

const utf8 = new TextEncoder();

export function traceabilitySignBytes(purpose: string, chainId: string, subject: string, issued: number): Uint8Array {
  return utf8.encode(`yamale-traceability/v1:${purpose}:${chainId}:${subject}:${Math.floor(issued)}`);
}

export function sha256Hex(bytes: Uint8Array): string {
  return toHex(sha256(bytes));
}

/**
 * The four headers of a signed request. `secret` is the account secret
 * (accountsecret.ts): its secp256k1 key signs as before, and its seed's
 * ML-DSA-65 key signs the same bytes. A version 1 secret has no seed and
 * throws NoPqSeed: the servers would refuse the request.
 */
export function signedHeaders(
  secret: Uint8Array, purpose: TraceabilityPurpose, chainId: string, subject: string,
  issued: number = Math.floor(Date.now() / 1000), opts: { deterministic?: boolean } = {},
): Record<string, string> {
  const key = signingKey(secret);
  const msg = traceabilitySignBytes(purpose, chainId, subject, issued);
  const pq = pqSign(secret, msg, REQUEST_CONTEXT, opts);
  return {
    'X-Yamale-Key': toBase64(compressedPublicKey(key)),
    'X-Yamale-Signature': toBase64(signArbitrary(key, msg)),
    'X-Yamale-Issued': String(Math.floor(issued)),
    [PQ_SIGNATURE_HEADER]: toBase64(pq),
  };
}
