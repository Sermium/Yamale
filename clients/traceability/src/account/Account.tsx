/**
 * Making an account, signing in to it, and signing out.
 *
 * The words matter more than the layout here. A person must understand three
 * things before they rely on this account: the key is made on this phone and
 * locked with the password; signing in anywhere takes the email, the password
 * and a code; nobody can reset the password. The slow, operator-run recovery
 * is only for someone who has lost their code.
 */

import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { t } from '@yamale/chain';

import { QrCode } from '../../../app/src/qr.tsx';
import { BusinessMoveInvite } from '../atelier/shop/BusinessMove.tsx';
import { CHAIN_ID, SERVICES } from '../config.ts';
import { Purse } from '../market/Purse.tsx';
import { ProfileCode } from './names.tsx';
import { claimIdentifier, CountrySelect, guessCountry } from './identifier.tsx';
import { ProfileSection } from './profile.tsx';
import { accountsSettingsUrl, canSignInWithYamale, handoffOutcome, signInWithYamale } from '../../../shared/account/handoff.ts';
import { savePerson } from '../api.ts';
import { Icon } from '../icons.tsx';
import { MenuButton, MenuDisclosure, MenuGroup, MenuLink } from '../menu.tsx';
import { AppBar, Section } from '../ui.tsx';
import { ACCOUNT_EXISTS, MIN_PASSWORD, readAccount, WrongPassword } from '../../../shared/account/device.ts';
import { claimRecovered } from '../../../shared/account/recover.ts';
import { useSession } from './session.tsx';
import { beginAuthenticator, confirmAuthenticator, deviceLabel, requestEnrolCode, signIn, startSignIn, type SignInFailure } from '../../../shared/account/signin.ts';
import { PasswordField } from '../../../shared/account/PasswordField.tsx';
import { cancelResetWithKey, resetStatus } from '../../../shared/account/reset.ts';
import { biometricsAvailable, biometricsFor, disableBiometrics, enableBiometrics, unlockWithBiometrics, type BiometricMode } from '../../../shared/account/biometric.ts';

const lang = () => (typeof document !== 'undefined' ? document.documentElement.lang : '') || 'en';
const digits = (v: string) => v.replace(/[^0-9]/g, '');

/** `onBusy` lets a screen keep this form mounted while the account is set up behind it. */
export function CreateForm({ onDone, onBusy }: { onDone?: () => void; onBusy?: (busy: boolean) => void }) {
  const uid = useId();
  const session = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [factor, setFactor] = useState<'email' | 'totp'>('email');
  const [country, setCountry] = useState(guessCountry);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [step, setStep] = useState<'form' | 'sending' | 'code' | 'making' | 'sponsoring' | 'identifying' | 'protecting' | 'failed' | 'unprotected' | 'authenticator'>('form');
  // The registration code: an account is created only with the code sent to its email.
  const [sent, setSent] = useState<{ nonce: string; issued: number } | null>(null);
  const [code, setCode] = useState('');
  const [created, setCreated] = useState(false);
  const [error, setError] = useState('');  // a catalogue key, never raw English

  const tooShort = password.length > 0 && password.length < MIN_PASSWORD;
  const differs = again.length > 0 && again !== password;

  async function sendCode() {
    setStep('sending');
    const r = await requestEnrolCode(SERVICES, email, lang());
    if (!r.ok) {
      setError(r.reason === 'exists' ? 'traceability.protectEmailInUse' : 'traceability.codeNotSent');
      setStep(created ? 'unprotected' : 'failed');
      return;
    }
    setSent({ nonce: r.nonce, issued: r.issued });
    setCode(''); setError('');
    setStep('code');
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (tooShort || differs || !email.includes('@') || !country || !firstName.trim() || !lastName.trim()) return;
    onBusy?.(true);
    await sendCode();
  }

  /** With the email's code in hand: create the account, protect it, then the rest. */
  async function confirmCode(e: FormEvent) {
    e.preventDefault();
    if (!sent) return;
    if (!created) {
      try {
        setStep('making');
        await session.create(email, password);
        setCreated(true);
      } catch (err) {
      const m = err instanceof Error ? err.message : '';
      setError(m === ACCOUNT_EXISTS ? 'traceability.accountExists' : m.includes('at least') ? 'traceability.passwordShort' : 'traceability.createFailed');
      setStep('failed');
      onBusy?.(false);
      return;
      }
    }
    // The sealed copies first, with the email's code: without them the account
    // cannot be signed into anywhere else, and signing out would lose it.
    if (!(await saveCopies())) return;
    // Sponsorship and the identifier are best effort.
    setStep('sponsoring');
    await session.ensureSponsored().catch(() => undefined);
    // Best effort, like sponsorship: an account without its identifier yet is
    // offered it again on the Account page.
    // The account as stored, not session.address: this handler holds the
    // session from before the account existed, whose address is still null.
    // Signing the profile for "null" got a 401 and saved nothing (2026-11-26).
    const me = readAccount()?.address ?? null;
    setStep('identifying');
    if (me) await session.withSecret((k) => savePerson(k, me, { first_name: firstName.trim(), last_name: lastName.trim(), birth_date: birthDate }, CHAIN_ID)).catch(() => undefined);
    if (me) await claimIdentifier(session, country, me).catch(() => undefined);
    if (factor === 'totp') { setStep('authenticator'); return; }
    finish();
  }

  async function saveCopies(): Promise<boolean> {
    setStep('protecting');
    const out = await session.protect(password, sent ? { ...sent, code } : undefined).catch(() => 'unavailable' as const);
    if (out === 'code') { setError('traceability.codeWrongEnrol'); setStep('code'); return false; }
    if (out !== 'enrolled') {
      setError(out === 'email-in-use' ? 'traceability.protectEmailInUse' : 'traceability.protectRequired');
      setStep('unprotected');
      return false;
    }
    return true;
  }

  function finish() {
    setPassword(''); setAgain('');
    onBusy?.(false);
    onDone?.();
  }

  if (step === 'code') {
    return (
      <form className="stack" onSubmit={confirmCode}>
        <p className="hint">{t('traceability.codeSentTo', { email })}</p>
        <label className="y-label" htmlFor={uid + '-code'}>{t('traceability.factorAnswer')}</label>
        <input id={uid + '-code'} className="bigfield num" inputMode="numeric" autoComplete="one-time-code" maxLength={8} autoFocus
               value={code} onChange={(e) => setCode(digits(e.target.value))} required />
        {error && <p className="note note--warn" role="alert">{t(error)}</p>}
        <div className="actions">
          <button className="btn btn--primary" disabled={code.length < 6}>{t('traceability.createButton')}</button>
          <button type="button" className="btn" onClick={() => void sendCode()}>{t('traceability.sendAnotherCode')}</button>
        </div>
      </form>
    );
  }
  if (step === 'unprotected') {
    return (
      <div className="stack">
        <p className="note note--warn" role="alert">{t(error)}</p>
        <button type="button" className="btn btn--primary" onClick={() => void sendCode()}>{t('traceability.protectButton')}</button>
      </div>
    );
  }
  if (step === 'authenticator') {
    return <AuthenticatorSetup email={email} password={password} onDone={finish} />;
  }
  if (step !== 'form' && step !== 'failed') {
    return <p className="loading" role="status">{t(`traceability.creating.${step}`)}</p>;
  }
  return (
    <form className="stack" onSubmit={submit}>
      <p className="hint">{t('traceability.createLede')}</p>
      <label className="y-label" htmlFor={uid + '-first'}>{t('traceability.firstName')}</label>
      <input id={uid + '-first'} className="bigfield" autoComplete="given-name" maxLength={60} value={firstName} onChange={(e) => setFirstName(e.target.value)} required />
      <label className="y-label" htmlFor={uid + '-last'}>{t('traceability.lastName')}</label>
      <input id={uid + '-last'} className="bigfield" autoComplete="family-name" maxLength={60} value={lastName} onChange={(e) => setLastName(e.target.value)} required />
      <label className="y-label" htmlFor={uid + '-email'}>{t('traceability.email')}</label>
      <input id={uid + '-email'} className="bigfield" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      <label className="y-label" htmlFor={uid + '-country'}>{t('traceability.country')}</label>
      <CountrySelect id={uid + '-country'} value={country} onChange={setCountry} />
      <p className="hint">{t('traceability.countryHint')}</p>
      <label className="y-label" htmlFor={uid + '-birth'}>{t('traceability.birthDateOptional')}</label>
      <input id={uid + '-birth'} className="bigfield" type="date" autoComplete="bday" value={birthDate} min="1900-01-01" max={new Date().toISOString().slice(0, 10)} onChange={(e) => setBirthDate(e.target.value)} />
      <p className="hint">{t('traceability.profileVisibility')}</p>
      <label className="y-label" htmlFor={uid + '-pw'}>{t('traceability.password')}</label>
      <PasswordField id={uid + '-pw'} className="bigfield" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
      {tooShort && <p className="hint">{t('traceability.passwordShort', { n: MIN_PASSWORD })}</p>}
      <label className="y-label" htmlFor={uid + '-pw2'}>{t('traceability.passwordAgain')}</label>
      <PasswordField id={uid + '-pw2'} className="bigfield" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} required />
      {differs && <p className="hint">{t('traceability.passwordDiffers')}</p>}
      <p className="note">{t('traceability.passwordWarning')}</p>
      <fieldset className="stack">
        <legend className="y-label">{t('traceability.factor')}</legend>
        <label className="tick"><input type="radio" name={uid + '-factor'} checked={factor === 'email'} onChange={() => setFactor('email')} /> {t('traceability.factorEmail')}</label>
        <label className="tick"><input type="radio" name={uid + '-factor'} checked={factor === 'totp'} onChange={() => setFactor('totp')} /> {t('traceability.factorTotp')}</label>
      </fieldset>
      {step === 'failed' && <p className="note note--warn" role="alert">{t(error, { n: MIN_PASSWORD })}</p>}
      <button className="btn btn--primary" disabled={tooShort || differs || !country || !firstName.trim() || !lastName.trim()}>{t('traceability.createButton')}</button>
    </form>
  );
}

/** One secret, enrolled at both services, shown as a QR code and confirmed with one code. */
export function AuthenticatorSetup({ email, password, onDone }: { email: string; password: string; onDone: () => void }) {
  const uid = useId();
  const [begun, setBegun] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [state, setState] = useState<'starting' | 'idle' | 'busy' | 'wrong' | 'unavailable'>('starting');
  useEffect(() => {
    let live = true;
    beginAuthenticator(SERVICES, email, password).then((b) => {
      if (!live) return;
      if (b.ok) { setBegun(b); setState('idle'); } else setState('unavailable');
    });
    return () => { live = false; };
  }, [email, password]);
  if (state === 'starting') return <p className="loading" role="status">{t('traceability.loading')}</p>;
  if (!begun) return <p className="note note--warn" role="alert">{t('traceability.signInFailed.unavailable')}</p>;
  return (
    <form className="stack" onSubmit={async (e) => {
      e.preventDefault();
      setState('busy');
      const out = await confirmAuthenticator(SERVICES, email, password, code);
      if (out.ok) { onDone(); return; }
      setState(out.reason === 'wrong' ? 'wrong' : 'unavailable');
    }}>
      <p className="hint">{t('traceability.authScan')}</p>
      <QrCode text={begun.uri} size={200} />
      <p className="hint">{t('traceability.authSecret')} <code className="num">{begun.secret.match(/.{1,4}/g)!.join(' ')}</code></p>
      <label className="y-label" htmlFor={uid + '-code'}>{t('traceability.factorAnswer')}</label>
      <input id={uid + '-code'} className="bigfield num" inputMode="numeric" autoComplete="one-time-code" maxLength={8}
             value={code} onChange={(e) => setCode(digits(e.target.value))} required />
      {state === 'wrong' && <p className="note note--warn" role="alert">{t('traceability.authFailed')}</p>}
      {state === 'unavailable' && <p className="note note--warn" role="alert">{t('traceability.signInFailed.unavailable')}</p>}
      <button className="btn btn--primary" disabled={state === 'busy' || code.length < 6}>{t('traceability.authConfirm')}</button>
    </form>
  );
}

type SignInStep =
  | { kind: 'creds' }
  | { kind: 'code'; factor: 'totp' | 'pin' }
  | { kind: 'code'; factor: 'email'; nonce: string; issued: number };

/** Email and password, then the code: both sealed copies come back and open here. */
/** Forgot password: the reset runs on the accounts page, which offers the way back here. */
const forgotUrl = () => accountsSettingsUrl(location) + '#forgot';

export function SignInForm({ onDone }: { onDone?: () => void }) {
  const uid = useId();
  const session = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<SignInStep>({ kind: 'creds' });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ reason: SignInFailure | 'adopt'; minutes: number } | null>(null);
  const fail = (reason: SignInFailure | 'adopt', retryAfter?: number) =>
    setFailure({ reason, minutes: retryAfter ? Math.ceil(retryAfter / 60) : 1 });

  async function start() {
    setBusy(true); setFailure(null);
    const out = await startSignIn(SERVICES, email, password, lang());
    setBusy(false);
    if (!out.ok) { fail(out.reason, out.retryAfter); return; }
    setCode('');
    setStep(out.factor === 'email' ? { kind: 'code', factor: 'email', nonce: out.nonce, issued: out.issued } : { kind: 'code', factor: out.factor });
  }

  async function finish() {
    if (step.kind !== 'code') return;
    setBusy(true); setFailure(null);
    const out = await signIn(SERVICES, {
      email, password, factor: step.factor, answer: code,
      ...(step.factor === 'email' ? { nonce: step.nonce, issued: step.issued } : {}),
      device: deviceLabel(navigator.userAgent), lang: lang(),
    });
    if (!out.ok) { setBusy(false); fail(out.reason, out.retryAfter); return; }
    try {
      await session.adopt(out.privateKey, email, password);
    } catch {
      out.privateKey.fill(0);
      setBusy(false);
      fail('adopt');
      return;
    }
    setPassword(''); setCode('');
    onDone?.();
  }

  const failureNote = failure && (
    <p className="note note--warn" role="alert">{t(`traceability.signInFailed.${failure.reason}`, { min: failure.minutes })}</p>
  );
  if (step.kind === 'creds') {
    return (
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void start(); }}>
        <label className="y-label" htmlFor={uid + '-email'}>{t('traceability.email')}</label>
        <input id={uid + '-email'} className="bigfield" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <label className="y-label" htmlFor={uid + '-pw'}>{t('traceability.password')}</label>
        <PasswordField id={uid + '-pw'} className="bigfield" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        {failureNote}
        <button className="btn btn--primary" disabled={busy}>{busy ? t('traceability.signingIn') : t('traceability.signInNext')}</button>
        <a className="btn btn--quiet" href={forgotUrl()}>{t('reset.forgotLink')}</a>
      </form>
    );
  }
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void finish(); }}>
      <p className="hint">{step.factor === 'email' ? t('traceability.codeSentTo', { email }) : step.factor === 'pin' ? t('account.pinAsk') : t('traceability.codeFromApp')}</p>
      <label className="y-label" htmlFor={uid + '-code'}>{t('traceability.factorAnswer')}</label>
      <input id={uid + '-code'} className="bigfield num" inputMode="numeric" autoComplete={step.factor === 'pin' ? 'off' : 'one-time-code'} maxLength={12} autoFocus
             value={code} onChange={(e) => setCode(digits(e.target.value))} required />
      {failureNote}
      <div className="actions">
        <button className="btn btn--primary" disabled={busy || code.length < 6}>{busy ? t('traceability.signingIn') : t('traceability.signInButton')}</button>
        {step.factor === 'email' && <button type="button" className="btn" disabled={busy} onClick={() => void start()}>{t('traceability.sendAnotherCode')}</button>}
        <button type="button" className="btn" disabled={busy} onClick={() => { setStep({ kind: 'creds' }); setFailure(null); }}>{t('traceability.cancel')}</button>
      </div>
    </form>
  );
}

/** The two ways in, signing in first: someone with an account must not make a second one by mistake. */
export function WaysIn({ onDone, onBusy }: { onDone?: () => void; onBusy?: (busy: boolean) => void }) {
  const [mode, setMode] = useState<'signin' | 'create'>('signin');
  const [busy, setBusyState] = useState(false);
  // While an account is being made, the screen around this must keep it
  // mounted: the account exists before its copies are saved and its
  // authenticator is set, and swapping the form out would cut both off.
  const setBusy = (b: boolean) => { setBusyState(b); onBusy?.(b); };
  return (
    <div className="stack">
      {!busy && (
        <div className="segmented" role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'signin'} className="segmented__opt"
                  onClick={() => setMode('signin')}>{t('traceability.signInTitle')}</button>
          <button type="button" role="tab" aria-selected={mode === 'create'} className="segmented__opt"
                  onClick={() => setMode('create')}>{t('traceability.createTitle')}</button>
        </div>
      )}
      {mode === 'signin' && handoffOutcome() === 'exists' && <p className="note note--warn" role="alert">{t('traceability.handoffExists')}</p>}
      {mode === 'signin' && handoffOutcome() === 'failed' && <p className="note note--warn" role="alert">{t('traceability.handoffFailed')}</p>}
      {mode === 'signin' && canSignInWithYamale() && (<>
        <button type="button" className="btn btn--primary btn--block" onClick={() => signInWithYamale('/account')}>
          {t('traceability.signInWithYamale')}
        </button>
        <p className="hint">{t('traceability.signInWithYamaleHint')}</p>
      </>)}
      {mode === 'signin' ? <SignInForm onDone={onDone} /> : <CreateForm onDone={onDone} onBusy={setBusy} />}
      {mode === 'create' && !busy && <p className="hint">{t('traceability.newAccountWarning')}</p>}
    </div>
  );
}

export function UnlockForm({ onDone }: { onDone?: () => void }) {
  const uid = useId();
  const session = useSession();
  const [password, setPassword] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'wrong' | 'bioFailed'>('idle');
  const address = session.account?.address ?? '';
  const bio = address ? biometricsFor(address) : null;
  async function withBiometrics() {
    setState('busy');
    const key = await unlockWithBiometrics(address);
    if (key && session.unlockWithKey(key)) { onDone?.(); return; }
    setState('bioFailed');
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setState('busy');
    try {
      await session.unlock(password);
      setPassword('');
      onDone?.();
    } catch (err) {
      setState(err instanceof WrongPassword ? 'wrong' : 'idle');
    }
  }
  return (
    <form className="stack" onSubmit={submit}>
      {bio && (<>
        <button type="button" className="btn btn--primary btn--block" disabled={state === 'busy'} onClick={() => void withBiometrics()}>
          {t('account.bioUnlock')}
        </button>
        {state === 'bioFailed' && <p className="note note--warn" role="alert">{t('account.bioFailed')}</p>}
      </>)}
      <label className="y-label" htmlFor={uid + '-unlock'}>{t('traceability.passwordToOpen')}</label>
      <PasswordField id={uid + '-unlock'} className="bigfield" autoComplete="current-password" value={password}
             onChange={(e) => setPassword(e.target.value)} required />
      {state === 'wrong' && <p className="note note--warn" role="alert">{t('traceability.passwordWrong')}</p>}
      <button className={bio ? 'btn' : 'btn btn--primary'} disabled={state === 'busy'}>
        {state === 'busy' ? t('traceability.opening') : t('traceability.openButton')}
      </button>
      <a className="btn btn--quiet" href={forgotUrl()}>{t('reset.forgotLink')}</a>
      {/* A password reset or changed elsewhere does not reach this device's copy,
          which stays sealed under the old one. Signing in again fetches the account
          with the new password; nothing is lost, the account is with the services. */}
      {state === 'wrong' && session.account?.protection === 'enrolled' && (<>
        <p className="hint">{t('reset.signInAgainHint')}</p>
        <button type="button" className="btn btn--quiet" onClick={() => session.forget()}>{t('reset.signInAgain')}</button>
      </>)}
    </form>
  );
}

/**
 * A password reset in progress for this account, seen from a device where it is
 * open: shown at the top of the account page, with a way to stop it.
 */
function ResetWatch({ email }: { email: string }) {
  const session = useSession();
  const [open, setOpen] = useState<{ id: string; readyAt: number } | null>(null);
  // The status could not be read (the services, or a secret without its
  // post-quantum key): said, rather than shown as if no reset were open.
  const [unknown, setUnknown] = useState(false);
  const [state, setState] = useState<'idle' | 'busy' | 'stopped' | 'failed'>('idle');
  useEffect(() => {
    let live = true;
    // Signed by both keys, so after the first open (session.withSecret), on a
    // copy of the secret that the request zeroes when done.
    void session.withSecret(async (k) => {
      const key = k.slice();
      try { return await resetStatus(SERVICES, email, key); } finally { key.fill(0); }
    }).catch(() => null).then((st) => {
      if (!live) return;
      if (!st) { setUnknown(true); return; }
      if (st.open && st.id && st.readyAt) setOpen({ id: st.id, readyAt: st.readyAt });
    });
    return () => { live = false; };
    // Asked once per opening of the page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [email]);
  if (state === 'stopped') return <p className="banner banner--ok" role="status">{t('reset.stopped')}</p>;
  if (!open) return unknown ? <p className="banner banner--warn" role="status">{t('reset.statusUnknown')}</p> : null;
  return (
    <div className="banner banner--warn stack" role="alert">
      <p>{t('reset.openBanner', { when: new Date(open.readyAt).toLocaleString(lang(), { dateStyle: 'full', timeStyle: 'short' }) })}</p>
      {state === 'failed' && <p>{t('reset.cancelFailed')}</p>}
      <button type="button" className="btn btn--primary" disabled={state === 'busy'} onClick={async () => {
        setState('busy');
        const ok = await session.withSecret(async (k) => {
          const key = k.slice();
          try { return await cancelResetWithKey(SERVICES, email, key, open.id); } finally { key.fill(0); }
        }).catch(() => false);
        setState(ok ? 'stopped' : 'failed');
      }}>{t('reset.stop')}</button>
    </div>
  );
}

/** Biometrics on this device: on with the open key, off at any time. */
function BiometricSetting({ email, address }: { email: string; address: string }) {
  const session = useSession();
  const [can, setCan] = useState(false);
  const [mode, setMode] = useState<BiometricMode | null>(() => biometricsFor(address));
  const [state, setState] = useState<'idle' | 'busy' | 'cancelled' | 'unavailable'>('idle');
  useEffect(() => { void biometricsAvailable().then(setCan); }, []);
  if (!can && !mode) return null;
  return (
    <div className="panel stack">
      <p className="panel__title panel__title--plain">{t('account.bioTitle')}</p>
      <p className="hint">{mode ? t(mode === 'prf' ? 'account.bioOnStrong' : 'account.bioOnWeak') : t('account.bioOffHint')}</p>
      {state === 'cancelled' && <p className="note note--warn" role="alert">{t('account.bioCancelled')}</p>}
      {state === 'unavailable' && <p className="note note--warn" role="alert">{t('account.bioUnavailable')}</p>}
      {mode ? (
        <button type="button" className="btn" onClick={async () => { await disableBiometrics(); setMode(null); }}>{t('account.bioTurnOff')}</button>
      ) : (
        <button type="button" className="btn btn--primary" disabled={state === 'busy'} onClick={async () => {
          setState('busy');
          const key = session.withKey((k) => k.slice());
          const out = await enableBiometrics(address, email, 'Yamale Jewels', key);
          key.fill(0);
          if (out.ok) { setMode(out.mode); setState('idle'); } else setState(out.reason);
        }}>{t('account.bioTurnOn')}</button>
      )}
    </div>
  );
}

/** Anything that signs sits inside this. */
export function UnlockGate({ children }: { children: ReactNode }) {
  const session = useSession();
  const [making, setMaking] = useState(false);
  if (!session.account || making) {
    return (
      <div className="stack">
        <p>{t('traceability.needAccount')}</p>
        <WaysIn onBusy={setMaking} />
      </div>
    );
  }
  if (!session.unlocked) return <UnlockForm />;
  return <>{children}</>;
}

function AccountCode({ address }: { address: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="stack accountcode">
      <p className="hint">{t('traceability.codeExplain')}</p>
      <div className="accountcode__qr"><QrCode text={address} size={200} /></div>
      <code className="accountcode__text">{address}</code>
      <button type="button" className="btn" onClick={async () => {
        try { await navigator.clipboard.writeText(address); setCopied(true); } catch { /* no clipboard on plain http */ }
      }}>{copied ? t('traceability.copied') : t('traceability.copyCode')}</button>
    </div>
  );
}

function ProtectButton() {
  const session = useSession();
  const [password, setPassword] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'unavailable' | 'inuse' | 'wrong' | 'failed' | 'code'>('idle');
  // The code sent to the account's email, which protecting it needs.
  const [sent, setSent] = useState<{ nonce: string; issued: number } | null>(null);
  const [code, setCode] = useState('');
  const email = session.account?.email ?? '';
  return (
    <form className="stack" onSubmit={async (e) => {
      e.preventDefault();
      setState('busy');
      if (!sent) {
        const r = await requestEnrolCode(SERVICES, email, lang());
        if (!r.ok) { setState(r.reason === 'exists' ? 'inuse' : 'unavailable'); return; }
        setSent({ nonce: r.nonce, issued: r.issued });
        setState('idle');
        return;
      }
      try {
        const out = await session.protect(password, { ...sent, code });
        if (out === 'code') { setSent(null); setCode(''); setState('code'); return; }
        setState(out === 'enrolled' ? 'idle' : out === 'email-in-use' ? 'inuse' : 'unavailable');
      } catch (err) { setState(err instanceof WrongPassword ? 'wrong' : 'failed'); }
    }}>
      {sent && (<>
        <p className="hint">{t('traceability.codeSentTo', { email })}</p>
        <label className="y-label" htmlFor="pp-code">{t('traceability.factorAnswer')}</label>
        <input id="pp-code" className="bigfield num" inputMode="numeric" autoComplete="one-time-code" maxLength={8}
               value={code} onChange={(e) => setCode(digits(e.target.value))} required />
      </>)}
      {state === 'code' && <p className="note note--warn" role="alert">{t('traceability.codeWrongEnrol')}</p>}
      <label className="y-label" htmlFor="pp">{t('traceability.passwordToProtect')}</label>
      <PasswordField id="pp" className="bigfield" autoComplete="current-password" value={password}
             onChange={(e) => setPassword(e.target.value)} required />
      {state === 'unavailable' && <p className="note">{t('traceability.protectUnavailable')}</p>}
      {state === 'inuse' && <p className="note note--warn" role="alert">{t('traceability.protectEmailInUse')}</p>}
      {state === 'wrong' && <p className="note note--warn" role="alert">{t('traceability.passwordWrong')}</p>}
      {state === 'failed' && <p className="note note--warn">{t('traceability.protectFailed')}</p>}
      <button className="btn" disabled={state === 'busy'}>{t('traceability.protectButton')}</button>
    </form>
  );
}

function RecoverForm() {
  const session = useSession();
  const [f, setF] = useState({ recoveryId: '', email: '', password: '', factor: 'email' as 'email' | 'totp', answer: '' });
  const [state, setState] = useState<{ kind: 'idle' | 'busy' } | { kind: 'failed'; reason: string }>({ kind: 'idle' });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="stack" onSubmit={async (e) => {
      e.preventDefault();
      setState({ kind: 'busy' });
      const out = await claimRecovered(f, SERVICES);
      if (!out.ok) { setState({ kind: 'failed', reason: out.reason }); return; }
      try {
        await session.adopt(out.privateKey, f.email, f.password);
      } catch {
        // A claimed key that was not adopted must not linger in memory.
        out.privateKey.fill(0);
        setState({ kind: 'failed', reason: 'adopt' });
        return;
      }
      setState({ kind: 'idle' });
    }}>
      <p className="hint">{t('traceability.recoverLede')}</p>
      <label className="y-label" htmlFor="rid">{t('traceability.recoveryId')}</label>
      <input id="rid" className="bigfield" value={f.recoveryId} onChange={set('recoveryId')} required />
      <label className="y-label" htmlFor="remail">{t('traceability.email')}</label>
      <input id="remail" className="bigfield" type="email" value={f.email} onChange={set('email')} required />
      <label className="y-label" htmlFor="rpw">{t('traceability.password')}</label>
      <PasswordField id="rpw" className="bigfield" autoComplete="current-password" value={f.password} onChange={set('password')} required />
      <label className="y-label" htmlFor="rfactor">{t('traceability.factor')}</label>
      <select id="rfactor" className="bigfield" value={f.factor} onChange={set('factor')}>
        <option value="email">{t('traceability.factorEmail')}</option>
        <option value="totp">{t('traceability.factorTotp')}</option>
      </select>
      <label className="y-label" htmlFor="ranswer">{t('traceability.factorAnswer')}</label>
      <input id="ranswer" className="bigfield" inputMode="numeric" value={f.answer} onChange={set('answer')} required />
      {state.kind === 'failed' && <p className="note note--warn" role="alert">{t(`traceability.recoverFailed.${state.reason}`)}</p>}
      <button className="btn btn--primary" disabled={state.kind === 'busy'}>{t('traceability.recoverButton')}</button>
      <p className="hint">{t('traceability.forgottenPassword')}</p>
    </form>
  );
}

export function AccountScreen() {
  const session = useSession();
  const [confirmForget, setConfirmForget] = useState(false);
  const [setup, setSetup] = useState(false);
  const [sponsorNote, setSponsorNote] = useState<'unavailable' | 'refused' | 'no-pq-key' | null>(null);
  const a = session.account;
  return (
    <>
      <AppBar title={t('traceability.accountTitle')} eyebrow={t('traceability.title')} />
      <main className="y-screen page">
        {(!a || setup) && (
          <>
            <div className="intro">
              <span className="intro__icon"><Icon name="account" size={26} /></span>
              <h1 className="intro__title">{t('traceability.accountTitle')}</h1>
              <p className="hint">{t('traceability.accountIntro')}</p>
            </div>
            <div className="panel"><WaysIn onBusy={setSetup} /></div>
          </>
        )}
        {!a && !setup && (
          <MenuGroup>
            <MenuDisclosure icon="key" title={t('traceability.lostFactorTitle')} sub={t('traceability.lostFactorSub')}>
              <RecoverForm />
            </MenuDisclosure>
          </MenuGroup>
        )}
        {a && !setup && !session.unlocked && (
          <div className="panel stack">
            <div className="lockhead">
              <span className="intro__icon"><Icon name="lock" size={24} /></span>
              <div>
                <p className="lockhead__title">{t('traceability.lockedTitle')}</p>
                {a.email && <p className="hint">{a.email}</p>}
              </div>
            </div>
            <UnlockForm />
          </div>
        )}
        {a && !setup && session.unlocked && (<>
          {a.protection === 'enrolled' && <ResetWatch email={a.email} />}
          <header className="profile">
            <span className="profile__avatar" aria-hidden="true">{(a.email || '?').charAt(0).toUpperCase()}</span>
            <div className="profile__text">
              <p className="profile__email" title={a.email}>{a.email}</p>
              <ProfileCode address={a.address} />
              <div className="profile__meta">
                <span className={`y-chip ${a.protection === 'enrolled' ? 'y-chip--ok' : 'y-chip--warn'}`}>
                  {a.protection === 'enrolled' ? t('traceability.protected') : t('traceability.onlyHere')}
                </span>
                {a.sponsored && <span className="y-chip y-chip--ok">{t('traceability.sponsored')}</span>}
              </div>
            </div>
          </header>

          <Purse address={a.address} />
          <ProfileSection session={session} />

          {/* A shop moving to this account is offered here: until it accepts, the account has no Atelier tab to find it in. */}
          <BusinessMoveInvite me={a.address} onDone={() => window.location.assign('/atelier')} />

          {a.protection !== 'enrolled' && (
            <div className="panel panel--warn stack">
              <p className="panel__title"><Icon name="shield" /> {t('traceability.protectTitle')}</p>
              <ProtectButton />
            </div>
          )}
          {!a.sponsored && (
            <div className="panel panel--row">
              <p className="panel__text">{t('traceability.notSponsored')}</p>
              <button className="btn" onClick={async () => {
                const out = await session.ensureSponsored();
                setSponsorNote(out === 'sponsored' ? null : out);
              }}>{t('traceability.sponsorRetry')}</button>
              {sponsorNote && <p className="note" role="status">{t(sponsorNote === 'no-pq-key' ? 'traceability.err.noPqKey' : `traceability.sponsorOutcome.${sponsorNote}`)}</p>}
            </div>
          )}

          <MenuGroup title={t('traceability.accountGroup')}>
            <MenuDisclosure icon="qr" title={t('traceability.showCode')} sub={t('traceability.accountCodeSub')}>
              <AccountCode address={a.address} />
            </MenuDisclosure>
            <MenuLink to="/mine" icon="gem" title={t('traceability.navMine')} sub={t('traceability.accountMineSub')} />
          </MenuGroup>

          <MenuGroup title={t('traceability.forJewelers')}>
            <MenuLink to="/apply" icon="jewelers" tone="brass" title={t('traceability.applyLink')} sub={t('traceability.accountApplySub')} />
          </MenuGroup>

          <MenuGroup title={t('account.twoStepTitle')}>
            {/* Kept by the account services, so it is one setting for every Yamale app, managed in one place. */}
            <MenuButton icon="shield" title={t('account.securityLink')} sub={t('account.securityLinkSub')}
                        onClick={() => location.assign(accountsSettingsUrl(location))} />
          </MenuGroup>

          <BiometricSetting email={a.email} address={a.address} />

          <MenuGroup title={t('traceability.thisDevice')}>
            <MenuButton icon="lock" title={t('traceability.lock')} sub={t('traceability.lockSub')} onClick={session.lock} />
            <MenuButton icon="logout" tone="bad" danger title={t('traceability.signOut')} sub={t('traceability.signOutSub')}
                        onClick={() => setConfirmForget(true)} />
          </MenuGroup>
          {confirmForget && (
            <div className="banner banner--bad stack" role="alert">
              <p>{a.protection === 'enrolled' ? t('traceability.signOutProtected') : t('traceability.forgetUnprotected')}</p>
              <div className="actions">
                <button className="btn btn--danger" onClick={session.forget}>{a.protection === 'enrolled' ? t('traceability.signOut') : t('traceability.forgetConfirm')}</button>
                <button className="btn" onClick={() => setConfirmForget(false)}>{t('traceability.cancel')}</button>
              </div>
            </div>
          )}
        </>)}
      </main>
    </>
  );
}
