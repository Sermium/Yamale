/**
 * Where the account's quantum-safe key stands, said once at the top of an
 * app's signed-in screens (pqstate.ts): nothing when it is ready or not yet
 * known; otherwise the one sentence the spec gives for the case, the next step,
 * and the technical detail behind a disclosure.
 *
 * Every app passes its own class names, so the banner keeps the app's look.
 */

import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { t } from '@yamale/chain';

import { backupPending, finishBackup, pqState, requestBackupCode, subscribePq } from './pqstate.ts';
import type { Started } from './signin.ts';

export function PqKeyBanner({ className, buttonClass, fieldClass, onSignInWithYamale }: {
  className: string; buttonClass: string; fieldClass: string;
  /** "Sign in with Yamale", where the app has it: the remedy for a copy that never saw the key. */
  onSignInWithYamale?: () => void;
}) {
  const state = useSyncExternalStore(subscribePq, pqState);
  const [asked, setAsked] = useState<Extract<Started, { ok: true }> | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (state.outcome === null || state.outcome === 'ready' || state.outcome === 'later') return null;
  // The code form only where a back-up is really held (a password open); a look never has one.
  if (state.outcome === 'backup' && !backupPending()) return null;

  const detail = (key: string) => (
    <details className="pqbanner__detail">
      <summary>{t('pq.detail')}</summary>
      <p>{t(key)}</p>
    </details>
  );

  if (state.outcome === 'elsewhere' || state.outcome === 'waiting') {
    return (
      <div className={className} role="status">
        <span>{t('pq.elsewhere')}</span>
        {onSignInWithYamale && <button type="button" className={buttonClass} onClick={onSignInWithYamale}>{t('pq.signInWithYamale')}</button>}
        {detail(state.outcome === 'elsewhere' ? 'pq.detailElsewhere' : 'pq.detailWaiting')}
      </div>
    );
  }

  if (state.outcome === 'backup-waiting') {
    return <div className={className} role="status"><span>{t('pq.backupWaiting')}</span>{detail('pq.detailBackupWaiting')}</div>;
  }

  async function ask() {
    setBusy(true); setError('');
    const out = await requestBackupCode();
    setBusy(false);
    if (out.ok) setAsked(out); else setError(t('pq.backupCodeNotSent'));
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (!asked) return;
    setBusy(true); setError('');
    const out = await finishBackup({ factor: asked.factor, answer: code.trim(),
      ...(asked.factor === 'email' ? { nonce: asked.nonce, issued: asked.issued } : {}) });
    setBusy(false);
    if (out === 'code') { setError(t('pq.backupCodeWrong')); setAsked(null); setCode(''); }
  }

  return (
    <div className={className} role="status">
      <span>{t('pq.backup')}</span>
      {asked ? (
        <form onSubmit={confirm}>
          <label htmlFor="pq-code">{asked.factor === 'pin' ? t('pq.backupPin') : t('pq.backupCode')}</label>
          <input id="pq-code" className={fieldClass} inputMode="numeric" autoComplete="one-time-code" maxLength={12}
                 value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 12))} />
          <button className={buttonClass} disabled={busy || code.length < 4}>{busy ? t('pq.backupBusy') : t('pq.backupConfirm')}</button>
        </form>
      ) : (
        <button type="button" className={buttonClass} disabled={busy} onClick={() => void ask()}>{t('pq.backupStart')}</button>
      )}
      {error && <span role="alert">{error}</span>}
      {detail('pq.detailBackup')}
    </div>
  );
}

/** The colleague notes the card vault gives (card/vaultpq.ts), for the cards page. */
export function PqVaultNotes({ notes, className }: { notes: readonly ('unchecked' | 'withdrawn')[]; className: string }) {
  return (<>
    {notes.includes('unchecked') && (
      <div className={className} role="status"><span>{t('pq.colleagueUnchecked')}</span>
        <details className="pqbanner__detail"><summary>{t('pq.detail')}</summary><p>{t('pq.detailColleagueUnchecked')}</p></details></div>
    )}
    {notes.includes('withdrawn') && (
      <div className={className} role="alert"><span>{t('pq.colleagueWithdrawn')}</span>
        <details className="pqbanner__detail"><summary>{t('pq.detail')}</summary><p>{t('pq.detailColleagueWithdrawn')}</p></details></div>
    )}
  </>);
}
