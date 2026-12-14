/**
 * The password screens of accounts.yamaletech.com: resetting a forgotten one,
 * stopping a reset from the notice's link, and changing a known one. Every
 * Yamale app sends people here for these, so they exist once.
 * The mechanics are clients/shared/account/reset.ts.
 */

import { useRef, useState, type FormEvent } from 'react';
import { t } from '@yamale/chain';

import {
  adoptKey, forgetAccount, MIN_PASSWORD, readAccount, resealAccount, unlockAccount, updateAccount, type StoredAccount,
} from '../../shared/account/device.ts';
import {
  cancelResetWithLink, changePassword, claimReset, depositResetCopy, finishReset, forgetPendingReset, pendingReset,
  requestResetCode, startReset, type Failure, type PendingReset,
} from '../../shared/account/reset.ts';
import { seedForReset } from '../../shared/account/resetseed.ts';
import { startSignIn } from '../../shared/account/signin.ts';
import { backedUpElsewhere, backupPending, forgetPq, startFirstOpen, type PqContext } from '../../shared/account/pqstate.ts';
import { bindingDigest } from '../../sdk/src/pqbinding.ts';
import type { Services } from '../../wallet/src/account/enrol.ts';
import { PasswordField } from '../../shared/account/PasswordField.tsx';

const lang = () => document.documentElement.lang || 'en';
/** The chain the accounts API signs for, as in every app. */
const CHAIN_ID = 'yamale-devnet-2';
/**
 * The first open of post-quantum step 4 (shared/account/pqstate.ts) runs with
 * this. It has no chain, deliberately: this page sends no transaction of its
 * own, so it claims and backs up, and the account's next open in Pay or Jewels
 * binds the keys on chain (MsgBindPQKeys). Until then the claim is pending,
 * which signs every request as an active binding does.
 */
export const pqContext = (services: Services): PqContext => ({ services, chainId: CHAIN_ID, lang: lang() });
const when = (ms: number) => new Date(ms).toLocaleString(lang(), { dateStyle: 'full', timeStyle: 'short' });
const digits = (s: string) => s.replace(/\D/g, '').slice(0, 12);

function why(f: Failure): string {
  if (f.status === 0 || f.status >= 500) return t('reset.unavailable');
  if (f.status === 429) return t('reset.tooMany');
  if (f.status === 401) return t('reset.wrongCode');
  if (f.status === 404) return t('reset.noCopy');
  return t('reset.failed', { why: f.error });
}

/** The second step a reset asks for besides the emailed code, once the service names it. */
function SecondStep({ need, value, onChange }: { need: 'totp' | 'pin' | null; value: string; onChange: (v: string) => void }) {
  if (!need) return null;
  return (<>
    <label className="y-label" htmlFor="reset-answer">{t(need === 'pin' ? 'reset.needPin' : 'reset.needTotp')}</label>
    <input id="reset-answer" className="field field--code" inputMode="numeric" autoComplete="one-time-code" maxLength={12}
           value={value} onChange={(e) => onChange(digits(e.target.value))} />
  </>);
}

/** Forgot password: start a reset, wait out the notice, then choose a new password. */
export function ForgotPassword({ services, onDone, onBack }: {
  services: Services; onDone: (a: StoredAccount, key: Uint8Array) => void; onBack: () => void;
}) {
  const [pending, setPending] = useState<PendingReset | null>(() => pendingReset());
  const [email, setEmail] = useState(pending?.email ?? readAccount()?.email ?? '');
  const [sent, setSent] = useState<{ nonce: string; issued: number } | null>(null);
  const [code, setCode] = useState('');
  const [need, setNeed] = useState<'totp' | 'pin' | null>(null);
  const [answer, setAnswer] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The seed a version 1 reset copy is given (finishReset), kept for this
  // screen's retries: a second attempt renews the claim the first one made
  // instead of losing to it with a different seed.
  const seedRef = useRef<Uint8Array | null>(null);
  const ready = !!pending && Date.now() >= pending.readyAt;

  async function sendCode() {
    setBusy(true); setError('');
    const out = await requestResetCode(services, pending?.email ?? email, lang());
    setBusy(false);
    if (!out.ok) { setError(why(out)); return; }
    setSent(out); setCode(''); setAnswer('');
  }

  async function start(e: FormEvent) {
    e.preventDefault();
    if (!sent) return;
    setBusy(true); setError('');
    const out = await startReset(services, email, { ...sent, code, answer }, lang());
    setBusy(false);
    if (!out.ok) {
      if (out.need) { setNeed(out.need); setError(''); return; }
      setError(why(out)); return;
    }
    setPending(out.reset); setSent(null);
  }

  async function finish(e: FormEvent) {
    e.preventDefault();
    if (!sent || !pending) return;
    if (password.length < MIN_PASSWORD) { setError(t('reset.tooShort', { n: MIN_PASSWORD })); return; }
    if (password !== again) { setError(t('reset.passwordsDiffer')); return; }
    setBusy(true); setError('');
    const claimed = await claimReset(services, pending, { ...sent, code, answer });
    if (!claimed.ok) {
      setBusy(false);
      if (claimed.need) { setNeed(claimed.need); return; }
      setError(claimed.status === 409 && claimed.error.startsWith('the notice') ? t('reset.notYet', { when: when(pending.readyAt) }) : why(claimed));
      return;
    }
    // A reset copy left before the account had its post-quantum seed gets one
    // here, and the binding is claimed before the password change, which the
    // services refuse without it (shared/account/reset.ts finishReset).
    // The seed is stored before the claim, sealed under this reset's own key, so
    // a reload or a new tab after the claim finds it again (shared/account/resetseed.ts).
    seedRef.current ??= seedForReset(localStorage, pending.id, claimed.key);
    const done = await finishReset(services, pending, claimed.key, claimed.tickets, password,
      { chainId: CHAIN_ID, lang: lang(), seed: seedRef.current });
    if (!done.ok) {
      setBusy(false); claimed.key.fill(0);
      setError(done.pq === 'conflict' ? t('reset.pqConflict') : why(done));
      return;
    }
    const held = done.secret;
    if (held !== claimed.key) claimed.key.fill(0);
    seedRef.current.fill(0); seedRef.current = null;
    // The account on this device, sealed under the new password: the version 2
    // secret the services now hold too.
    const here = readAccount();
    let account: StoredAccount;
    if (here && here.email === pending.email) {
      try { account = await resealAccount(held, password); } catch { forgetAccount(); account = await adoptKey(held, pending.email, password); }
    } else {
      forgetAccount();
      account = await adoptKey(held, pending.email, password);
    }
    // Both services hold this very secret (the password change), and, when they
    // took the reset copy too, its back-up is done: the first open below then
    // activates the binding the reset claimed without asking for another code.
    const digest = done.resetCopy ? bindingDigest(done.binding) : null;
    account = updateAccount({ protection: 'enrolled', resetCopy: done.resetCopy, ...(digest ? { pqBackup: digest } : {}) });
    const secret = await startFirstOpen(held, password, pqContext(services));
    if (secret !== held) held.fill(0);
    setBusy(false); setPassword(''); setAgain('');
    onDone(readAccount() ?? account, secret);
  }

  // Waiting out the notice period.
  if (pending && !ready) {
    return (
      <section className="stack">
        <h2 className="twostep__title">{t('reset.title')}</h2>
        <p className="lede">{t('reset.waiting', { when: when(pending.readyAt) })}</p>
        <p className="hint">{t('reset.waitingHint', { email: pending.email })}</p>
        <button type="button" className="btn btn--quiet" onClick={() => { forgetPendingReset(); setPending(null); }}>{t('reset.again')}</button>
        <button type="button" className="btn btn--quiet" onClick={onBack}>{t('accounts.back')}</button>
      </section>
    );
  }

  // The notice period is over: a code, then the new password.
  if (pending && ready) {
    return (
      <section className="stack">
        <h2 className="twostep__title">{t('reset.title')}</h2>
        <p className="lede">{t('reset.finishLede')}</p>
        {!sent ? (
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void sendCode()}>{busy ? t('accounts.working') : t('reset.sendCode')}</button>
        ) : (
          <form className="stack" onSubmit={finish}>
            <p className="hint">{t('reset.codeSent', { email: pending.email })}</p>
            <label className="y-label" htmlFor="reset-code">{t('reset.code')}</label>
            <input id="reset-code" className="field field--code" inputMode="numeric" autoComplete="one-time-code" maxLength={8} autoFocus
                   value={code} onChange={(e) => setCode(digits(e.target.value))} />
            <SecondStep need={need} value={answer} onChange={setAnswer} />
            <label className="y-label" htmlFor="reset-pw">{t('reset.newPassword')}</label>
            <PasswordField id="reset-pw" className="field" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <label className="y-label" htmlFor="reset-pw2">{t('reset.newPasswordAgain')}</label>
            <PasswordField id="reset-pw2" className="field" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
            {error && <p className="note note--warn" role="alert">{error}</p>}
            <button className="btn btn--primary" disabled={busy || code.length < 6}>{busy ? t('accounts.working') : t('reset.finish')}</button>
            <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void sendCode()}>{t('reset.sendAnother')}</button>
          </form>
        )}
        {error && !sent && <p className="note note--warn" role="alert">{error}</p>}
        <button type="button" className="btn btn--quiet" onClick={onBack}>{t('accounts.back')}</button>
      </section>
    );
  }

  // Starting one.
  return (
    <section className="stack">
      <h2 className="twostep__title">{t('reset.title')}</h2>
      <p className="lede">{t('reset.lede')}</p>
      {!sent ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void sendCode(); }}>
          <label className="y-label" htmlFor="reset-email">{t('accounts.email')}</label>
          <input id="reset-email" className="field" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          {error && <p className="note note--warn" role="alert">{error}</p>}
          <button className="btn btn--primary" disabled={busy || !email.includes('@')}>{busy ? t('accounts.working') : t('reset.sendCode')}</button>
        </form>
      ) : (
        <form className="stack" onSubmit={start}>
          <p className="hint">{t('reset.codeSent', { email })}</p>
          <label className="y-label" htmlFor="reset-code">{t('reset.code')}</label>
          <input id="reset-code" className="field field--code" inputMode="numeric" autoComplete="one-time-code" maxLength={8} autoFocus
                 value={code} onChange={(e) => setCode(digits(e.target.value))} />
          <SecondStep need={need} value={answer} onChange={setAnswer} />
          {error && <p className="note note--warn" role="alert">{error}</p>}
          <button className="btn btn--primary" disabled={busy || code.length < 6 || (!!need && answer.length < 4)}>{busy ? t('accounts.working') : t('reset.start')}</button>
          <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void sendCode()}>{t('reset.sendAnother')}</button>
        </form>
      )}
      <button type="button" className="btn btn--quiet" onClick={onBack}>{t('accounts.back')}</button>
    </section>
  );
}

/** The notice's "stop it" link lands here. */
export function CancelReset({ services, link }: { services: Services; link: { email: string; id: string; token: string } }) {
  const [state, setState] = useState<'idle' | 'busy' | 'cancelled' | 'already' | 'failed'>('idle');
  return (
    <section className="stack">
      <h2 className="twostep__title">{t('reset.cancelTitle')}</h2>
      {state === 'cancelled' ? <p className="note" role="status">{t('reset.cancelled')}</p>
        : state === 'already' ? <p className="note" role="status">{t('reset.cancelAlready')}</p>
        : (<>
          <p className="lede">{t('reset.cancelLede', { email: link.email })}</p>
          {state === 'failed' && <p className="note note--warn" role="alert">{t('reset.cancelFailed')}</p>}
          <button type="button" className="btn btn--primary" disabled={state === 'busy'} onClick={async () => {
            setState('busy');
            setState(await cancelResetWithLink(services, link));
          }}>{state === 'busy' ? t('accounts.working') : t('reset.cancelButton')}</button>
        </>)}
    </section>
  );
}

/** Change a known password: the current one, the new one, then the second step. */
export function ChangePassword({ services, account }: { services: Services; account: StoredAccount }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [step, setStep] = useState<{ factor: 'email' | 'totp' | 'pin'; nonce?: string; issued?: number } | null>(null);
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  async function begin(e: FormEvent) {
    e.preventDefault();
    if (password.length < MIN_PASSWORD) { setError(t('reset.tooShort', { n: MIN_PASSWORD })); return; }
    if (password !== again) { setError(t('reset.passwordsDiffer')); return; }
    setBusy(true); setError('');
    const out = await startSignIn(services, account.email, current, lang());
    setBusy(false);
    if (!out.ok) { setError(t(`accounts.fail.${out.reason}`)); return; }
    setStep(out.factor === 'email' ? { factor: 'email', nonce: out.nonce, issued: out.issued } : { factor: out.factor });
  }

  async function confirm(e: FormEvent) {
    e.preventDefault();
    if (!step) return;
    setBusy(true); setError('');
    let key: Uint8Array;
    try { key = await unlockAccount(account, current); } catch { setBusy(false); setError(t('accounts.fail.wrong')); return; }
    // The first open before the change, so the new holdings and reset copy
    // carry the post-quantum seed and its back-up needs no second code.
    const secret = await startFirstOpen(key, current, pqContext(services));
    if (secret !== key) key.fill(0);
    const out = await changePassword(services, account.email, secret, current, password, { ...step, answer: answer.trim() }, lang());
    if (!out.ok) { secret.fill(0); setBusy(false); setError(why(out)); return; }
    await resealAccount(secret, password);
    updateAccount({ resetCopy: out.resetCopy });
    // The back-up is done only if both services took the new reset copy: one
    // that kept an older copy would restore it at a reset, and the seed would
    // be held nowhere. Otherwise the binding stays pending, and the held
    // back-up (under the old password) is dropped: the next password open
    // offers the back-up step again.
    if (out.resetCopy) await backedUpElsewhere(secret);
    else if (backupPending()) forgetPq();
    secret.fill(0);
    setBusy(false); setDone(true); setStep(null); setCurrent(''); setPassword(''); setAgain(''); setAnswer('');
  }

  return (
    <section className="twostep">
      <h2 className="twostep__title">{t('reset.changeTitle')}</h2>
      {done && <p className="note" role="status">{t('reset.changed')}</p>}
      {!open ? (
        <button type="button" className="btn" onClick={() => { setOpen(true); setDone(false); }}>{t('reset.changeTitle')}</button>
      ) : step ? (
        <form className="stack" onSubmit={confirm}>
          <p className="hint">{step.factor === 'pin' ? t('account.pinAsk') : t(step.factor === 'email' ? 'accounts.codeEmailed' : 'accounts.codeAuthenticator', { email: account.email })}</p>
          <label className="y-label" htmlFor="change-code">{t('accounts.code')}</label>
          <input id="change-code" className="field field--code" inputMode="numeric" autoComplete="one-time-code" maxLength={12} autoFocus
                 value={answer} onChange={(e) => setAnswer(digits(e.target.value))} />
          {error && <p className="note note--warn" role="alert">{error}</p>}
          <button className="btn btn--primary" disabled={busy || answer.length < 4}>{busy ? t('accounts.working') : t('accounts.confirm')}</button>
          <button type="button" className="btn btn--quiet" onClick={() => { setStep(null); setAnswer(''); setError(''); }}>{t('accounts.back')}</button>
        </form>
      ) : (
        <form className="stack" onSubmit={begin}>
          <label className="y-label" htmlFor="change-current">{t('reset.current')}</label>
          <PasswordField id="change-current" className="field" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />
          <label className="y-label" htmlFor="change-new">{t('reset.newPassword')}</label>
          <PasswordField id="change-new" className="field" autoComplete="new-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <label className="y-label" htmlFor="change-new2">{t('reset.newPasswordAgain')}</label>
          <PasswordField id="change-new2" className="field" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} />
          {error && <p className="note note--warn" role="alert">{error}</p>}
          <button className="btn btn--primary" disabled={busy}>{busy ? t('accounts.working') : t('reset.changeContinue')}</button>
          <button type="button" className="btn btn--quiet" onClick={() => { setOpen(false); setError(''); }}>{t('accounts.back')}</button>
        </form>
      )}
    </section>
  );
}

/** Leave a reset copy, in the background, once the open key is in hand. */
export function leaveResetCopy(services: Services, email: string, key: Uint8Array): void {
  const copy = key.slice();
  void depositResetCopy(services, email, copy).then((ok) => {
    copy.fill(0);
    if (ok) { try { updateAccount({ resetCopy: true }); } catch { /* no account stored here */ } }
  });
}
