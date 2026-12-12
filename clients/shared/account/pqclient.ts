/**
 * The post-quantum bindings at the traceability API, reached by every app at
 * /api/accounts/v1/pq/binding (deploy/nginx/yamale-account.conf), as the
 * accounts API's other routes are.
 *
 *   GET  /v1/pq/binding/<address>           public: the binding, its state, its expiry; 404 for none
 *   POST /v1/pq/binding                     claim a pending binding, signed (purpose pq-claim) over "<address>.<binding digest>"
 *   POST /v1/pq/binding/<address>/activate  signed (purpose pq-activate) over "<address>.<binding digest>"
 *
 * See tools/traceabilityapi/pqbinding.go and section 3 of
 * docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md.
 */

import { bindingDigest, type Binding } from '../../sdk/src/pqbinding.ts';
import { signedHeaders } from '../../sdk/src/traceabilityauth.ts';
import { signingKey } from '../../sdk/src/accountsecret.ts';
import { ACCOUNTS_API } from './people.ts';

export type BindingRead =
  | { state: 'none' }
  | { state: 'pending' | 'active'; binding: Binding; expiresAt: number }
  | { state: 'unreachable'; detail: string };

export type ClaimResult = 'ok' | 'conflict' | 'refused' | 'unreachable';
export type ActivateResult = 'ok' | 'gone' | 'conflict' | 'unreachable';

const PATH = `${ACCOUNTS_API}/v1/pq/binding`;

export async function readBinding(address: string, fetchImpl: typeof fetch = fetch): Promise<BindingRead> {
  try {
    const res = await fetchImpl(`${PATH}/${encodeURIComponent(address)}`);
    if (res.status === 404) return { state: 'none' };
    if (!res.ok) return { state: 'unreachable', detail: `HTTP ${res.status}` };
    const body = await res.json() as { binding?: Binding; state?: string; expires_at?: number };
    if (!body.binding || (body.state !== 'pending' && body.state !== 'active')) return { state: 'unreachable', detail: 'an unreadable binding' };
    return { state: body.state, binding: body.binding, expiresAt: Number(body.expires_at ?? 0) };
  } catch (err) {
    return { state: 'unreachable', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Claim (or renew) a pending binding. The claim is a signed request too
 * (purpose pq-claim over "<address>.<binding digest>"), so a copy of a public
 * binding cannot renew or revive a claim (owner's decision, 2026-12-12).
 */
export async function claimBinding(secret: Uint8Array, b: Binding, chainId: string,
  fetchImpl: typeof fetch = fetch): Promise<ClaimResult> {
  const digest = bindingDigest(b);
  if (!digest) return 'refused';
  try {
    const res = await fetchImpl(PATH, {
      method: 'POST',
      headers: { ...signedHeaders(signingKey(secret), 'pq-claim', chainId, `${b.address}.${digest}`), 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    });
    if (res.ok) return 'ok';
    if (res.status === 409) return 'conflict';
    return res.status === 0 || res.status === 429 || res.status >= 500 ? 'unreachable' : 'refused';
  } catch {
    return 'unreachable';
  }
}

/** Make the binding this secret claimed active. `secret` is the account secret (or its signing key). */
export async function activateBinding(secret: Uint8Array, b: Binding, chainId: string,
  fetchImpl: typeof fetch = fetch): Promise<ActivateResult> {
  const digest = bindingDigest(b);
  if (!digest) return 'conflict';
  try {
    const res = await fetchImpl(`${PATH}/${encodeURIComponent(b.address)}/activate`, {
      method: 'POST',
      headers: { ...signedHeaders(signingKey(secret), 'pq-activate', chainId, `${b.address}.${digest}`), 'Content-Type': 'application/json' },
      body: JSON.stringify({ digest }),
    });
    if (res.ok) return 'ok';
    if (res.status === 404) return 'gone';
    if (res.status === 409) return 'conflict';
    return 'unreachable';
  } catch {
    return 'unreachable';
  }
}
