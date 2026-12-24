/**
 * accounts.yamaletech.com: sign in with Yamale once on this device, and send
 * the account to the Yamale app that asked for it.
 *
 * The account is kept here as every app keeps it, sealed under the password
 * (clients/shared/account/device.ts). Signing in takes the email, the password
 * and a code, through the custodian and recovery services. Handing the account
 * to an app takes one confirmation and no password: what travels is the sealed
 * account, encrypted to a key only the asking tab holds (handoff.ts), and the
 * app asks for the password itself before it can use the key.
 */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { LanguagePicker, t, useLocale } from '@yamale/chain';

import { adoptKey, forgetAccount, readAccount, unlockAccount, updateAccount, type StoredAccount } from '../../shared/account/device.ts';
import {
  biometricsAvailable, biometricsFor, disableBiometrics, enableBiometrics, unlockWithBiometrics, type BiometricMode,
} from '../../shared/account/biometric.ts';
import { APPS, readHandoffRequest, returnFrom, sealForApp, type HandoffRequest } from '../../shared/account/handoff.ts';
import { deviceLabel, signIn, startSignIn, type SignInFailure, type Started } from '../../shared/account/signin.ts';
import type { Services } from '../../wallet/src/account/enrol.ts';
import { TwoStep } from './TwoStep.tsx';
import { CancelReset, ChangePassword, ForgotPassword, leaveResetCopy, pqContext } from './Reset.tsx';
import { parseCancelLink, pendingReset } from '../../shared/account/reset.ts';
import { PasswordField } from '../../shared/account/PasswordField.tsx';
import { PqKeyBanner } from '../../shared/account/PqKeyBanner.tsx';
import { SelfCustodyBanner } from '../../shared/account/SelfCustodyBanner.tsx';
import { forgetPq, heldSecret, staleHere, startFirstOpen, subscribePq } from '../../shared/account/pqstate.ts';

const SERVICES: Services = { custodianUrl: '/api/custodian', recoveryUrl: '/api/recovery' };
const BASE = import.meta.env.BASE_URL;
const lang = () => document.documentElement.lang || 'en';

function failure(reason: SignInFailure): string {
  return t(`accounts.fail.${reason}`);
}

function SignIn({ onDone }: { onDone: (a: StoredAccount, key: Uint8Array) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [started, setStarted] = useState<Extract<Started, { ok: true }> | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function start(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    const out = await startSignIn(SERVICES, email, password, lang());
    setBusy(false);
    if (!out.ok) { setError(failure(out.reason)); return; }
    setStarted(out);
  }

  async function finish(e: FormEvent) {
    e.preventDefault();
    if (!started) return;
    setBusy(true);
    setError('');
    const out = await signIn(SERVICES, {
      email, password, factor: started.factor, answer: code.trim(),
      ...(started.factor === 'email' ? { nonce: started.nonce, issued: started.issued } : {}),
      device: deviceLabel(navigator.userAgent), lang: lang(),
    });
    if (!out.ok) {
      setBusy(false);
      setError(failure(out.reason));
      if (out.reason === 'expired') { setStarted(null); setCode(''); }
      return;
    }
    await adoptKey(out.privateKey, email, password);
    updateAccount({ protection: 'enrolled' });
    // The first open, here too: this page hands its copy on to the apps, so it
    // should be the account as it is now (version 2 once it has its seed).
    const secret = await startFirstOpen(out.privateKey, password, pqContext(SERVICES));
    if (secret !== out.privateKey) out.privateKey.fill(0);
    setPassword('');
    setBusy(false);
    // Kept in memory for the hand-off that follows, so the app does not ask again.
    onDone(readAccount()!, secret);
  }

  if (started) {
    return (
      <form className="stack" onSubmit={finish}>
        <p className="lede">{started.factor === 'pin' ? t('account.pinAsk') : t(started.factor === 'email' ? 'accounts.codeEmailed' : 'accounts.codeAuthenticator', { email })}</p>
        <label className="y-label" htmlFor="code">{t('accounts.code')}</label>
        <input id="code" className="field field--code" inputMode="numeric" autoComplete="one-time-code" maxLength={12} autoFocus
               value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 12))} />
        {error && <p className="note note--warn" role="alert">{error}</p>}
        <button className="btn btn--primary" disabled={busy || code.length < 6}>{busy ? t('accounts.working') : t('accounts.confirm')}</button>
        <button type="button" className="btn btn--quiet" onClick={() => { setStarted(null); setCode(''); setError(''); }}>{t('accounts.back')}</button>
      </form>
    );
  }
  return (
    <form className="stack" onSubmit={start}>
      <label className="y-label" htmlFor="email">{t('accounts.email')}</label>
      <input id="email" className="field" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      <label className="y-label" htmlFor="password">{t('accounts.password')}</label>
      <PasswordField id="password" className="field" autoComplete="current-password" required value={password}
             onChange={(e) => setPassword(e.target.value)} />
      {error && <p className="note note--warn" role="alert">{error}</p>}
      <button className="btn btn--primary" disabled={busy}>{busy ? t('accounts.working') : t('accounts.signIn')}</button>
    </form>
  );
}

function Handoff({ account, request, openKey, onNotMe }: {
  account: StoredAccount; request: HandoffRequest; openKey: Uint8Array | null; onNotMe: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const app = APPS[request.origin];
  async function go() {
    setBusy(true);
    // With biometrics on here, the face or the finger opens the key, and the
    // app opens without asking for the password at all. Declined or failed:
    // the sealed account travels alone and the app asks for the password.
    // Through the same guard as the held copy: after 'elsewhere' it is the
    // 32-byte key, never the dead seed.
    let key = openKey ? heldSecret(openKey) : null;
    if (!key && biometricsFor(account.address)) key = await unlockWithBiometrics(account.address);
    const back = request.returnUrl.split('#')[0];
    const fragment = sealForApp(account, request.appKey, request.origin, request.state, undefined, key);
    key?.fill(0);
    location.replace(`${back}#${fragment}`);
  }
  return (
    <div className="handoff">
      <p className="handoff__app">{t('accounts.continueTo', { app })}</p>
      <div className="handoff__who">
        <span className="handoff__avatar" aria-hidden="true">{account.email.charAt(0).toUpperCase()}</span>
        <div>
          <p className="handoff__email">{account.email}</p>
          <p className="handoff__origin">{request.origin.replace('https://', '')}</p>
        </div>
      </div>
      <p className="hint">{t('accounts.handoffExplain', { app })}</p>
      <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void go()}>{t('accounts.continue')}</button>
      <button type="button" className="btn btn--quiet" onClick={onNotMe}>{t('accounts.notMe')}</button>
    </div>
  );
}

/** Biometrics on this page: then "Continue" opens the asking app without any password. */
function AccountsBiometrics({ account }: { account: StoredAccount }) {
  const [can, setCan] = useState(false);
  const [mode, setMode] = useState<BiometricMode | null>(() => biometricsFor(account.address));
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { void biometricsAvailable().then(setCan); }, []);
  if (!can && !mode) return null;
  return (
    <section className="twostep">
      <h2 className="twostep__title">{t('account.bioTitle')}</h2>
      <p className="hint">{mode ? t(mode === 'prf' ? 'account.bioOnStrong' : 'account.bioOnWeak') : t('account.bioAccountsHint')}</p>
      {note && <p className="note note--warn" role="alert">{note}</p>}
      {mode ? (
        <button type="button" className="btn btn--quiet" onClick={async () => { await disableBiometrics(); setMode(null); }}>{t('account.bioTurnOff')}</button>
      ) : asking ? (
        <form className="stack" onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true); setNote('');
          let key: Uint8Array;
          try { key = await unlockAccount(account, password); } catch { setBusy(false); setNote(t('accounts.fail.wrong')); return; }
          const out = await enableBiometrics(account.address, account.email, 'Yamale account', key);
          key.fill(0);
          setBusy(false); setPassword('');
          if (out.ok) { setMode(out.mode); setAsking(false); } else setNote(t(out.reason === 'unavailable' ? 'account.bioUnavailable' : 'account.bioCancelled'));
        }}>
          <label className="y-label" htmlFor="bio-pw">{t('accounts.password')}</label>
          <PasswordField id="bio-pw" className="field" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          <button className="btn btn--primary" disabled={busy || !password}>{busy ? t('accounts.working') : t('account.bioTurnOn')}</button>
        </form>
      ) : (
        <button type="button" className="btn" onClick={() => setAsking(true)}>{t('account.bioTurnOn')}</button>
      )}
    </section>
  );
}

export function App() {
  useLocale();
  // Both the new (kem) and the old (pk) request are answered: decision C.
  const [request] = useState(() => readHandoffRequest(location.search));
  // Opened from an app's settings: the way back to it, on every screen of this page.
  const [from] = useState(() => returnFrom(location.search));
  // The notice's "stop it" link, and "forgot your password" from any app (#forgot).
  const [cancelLink] = useState(() => parseCancelLink(location.hash));
  const [forgot, setForgot] = useState(() => location.hash === '#forgot' || !!pendingReset());
  const [account, setAccount] = useState<StoredAccount | null>(() => readAccount());
  // The key of an account signed in on this page just now, for its hand-off only.
  const [openKey, setOpenKey] = useState<Uint8Array | null>(null);
  // The secret held for hand-offs. A version 2 secret whose seed lost (the
  // back-up ended 'elsewhere') is replaced by its 32-byte key and the old one
  // zeroed, so it is never handed on, resealed or enrolled with the dead seed.
  // Done outside a state updater, which React may run twice.
  const openKeyRef = useRef<Uint8Array | null>(null);
  useEffect(() => {
    openKeyRef.current = openKey;
    const settle = () => {
      const k = openKeyRef.current;
      if (!k) return;
      const next = heldSecret(k);
      if (next !== k) { openKeyRef.current = next; setOpenKey(next); }
    };
    settle();
    return subscribePq(settle);
  }, [openKey]);
  // A copy here sealed as version 1 while the account's binding is active is
  // older than the account: handing it on would give the app the old one.
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (!account || openKey) { setStale(false); return; }
    let live = true;
    void staleHere(pqContext(SERVICES)).then((s) => { if (live) setStale(s); });
    return () => { live = false; };
  }, [account, openKey]);

  function forget() {
    openKey?.fill(0);
    setOpenKey(null);
    forgetPq();
    forgetAccount();
    setAccount(null);
  }

  let body;
  if (cancelLink) {
    body = <CancelReset services={SERVICES} link={cancelLink} />;
  } else if (forgot && (!account || !openKey)) {
    body = <ForgotPassword services={SERVICES} onBack={() => setForgot(false)}
                           onDone={(a, k) => { setAccount(a); setOpenKey(k); setForgot(false); }} />;
  } else if (request === 'invalid') {
    body = <p className="note note--warn" role="alert">{t('accounts.invalidRequest')}</p>;
  } else if (!account) {
    body = (<>
      <p className="lede">{request ? t('accounts.signInFor', { app: APPS[request.origin] }) : t('accounts.signInLede')}</p>
      <SignIn onDone={(a, k) => { setAccount(a); setOpenKey(k); leaveResetCopy(SERVICES, a.email, k); }} />
      <button type="button" className="btn btn--quiet" onClick={() => setForgot(true)}>{t('reset.forgotLink')}</button>
      <p className="hint">{t('accounts.noAccountYet')}</p>
    </>);
  } else if (stale) {
    body = (<>
      <p className="note note--warn" role="status">{t('pq.staleHere')}</p>
      <button type="button" className="btn btn--primary" onClick={forget}>{t('pq.signInAgainHere')}</button>
    </>);
  } else if (request) {
    body = <Handoff account={account} request={request} openKey={openKey} onNotMe={forget} />;
  } else {
    body = (<>
      <p className="lede">{t('accounts.signedInHere', { email: account.email })}</p>
      <AccountsBiometrics account={account} />
      <TwoStep email={account.email} services={SERVICES} lang={lang()} />
      <ChangePassword services={SERVICES} account={account} />
      <button type="button" className="btn btn--quiet" onClick={forget}>{t('accounts.forgetHere')}</button>
    </>);
  }

  const back = from && request === null && (
    <a className="btn backlink" href={from.url}>{t('accounts.backTo', { app: from.app })}</a>
  );

  return (
    <div className="y-stage">
      <a className="skip" href="#main">{t('accounts.skip')}</a>
      <header className="y-stage__bar">
        <a className="stage__brand" href="https://yamaletech.com/"><img src={`${BASE}mark.png`} alt="" width={22} height={22} /><span>Yamale</span></a>
        <span className="y-stage__title">{t('accounts.title')}</span>
        <LanguagePicker className="stage__lang" />
      </header>
      <div className="y-phone">
        <div className="y-phone__notch" />
        {/* The frame clips; the screen inside it scrolls (yamale.css .y-screen). */}
        <div className="y-phone__screen">
        <main className="y-screen screen" id="main" tabIndex={-1}>
          <header className="mast">
            <img className="mast__mark" src={`${BASE}mark.png`} alt="" width={56} height={56} />
            <h1 className="mast__title">{t('accounts.heading')}</h1>
          </header>
          {back}
          <PqKeyBanner className="note note--warn" buttonClass="btn" fieldClass="field field--code" />
          <SelfCustodyBanner className="note note--warn" buttonClass="btn" />
          {body}
          {back}
        </main>
        </div>
      </div>
    </div>
  );
}
