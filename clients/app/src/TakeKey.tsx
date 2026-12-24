/**
 * Taking the account's own private key (shared/account/selfcustody.ts): ask,
 * wait, confirm, and only then see it.
 *
 * The terms are the file the chain's own source ships, and this screen offers
 * nothing unless the chain publishes that very text. They are in English because
 * the chain records the fingerprint of one exact text; the points that matter
 * are said in the person's language above it.
 */

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { getLocale, t } from '@yamale/chain';

import terms from '../../../x/selfcustody/types/acknowledgement-v2.md?raw';
import { readAccount } from '../../shared/account/device.ts';
import { PasswordField } from '../../shared/account/PasswordField.tsx';
import { selfCustodyNotice } from '../../shared/account/reset.ts';
import {
  ask, cancel, confirm, isPublished, keyToShow, readStanding, readTerms, type Standing, type StepResult, type Steps, type Terms,
} from '../../shared/account/selfcustody.ts';
import { longDate, SELF_CUSTODY_CHANGED } from '../../shared/account/SelfCustodyBanner.tsx';
import { checkPassword, SERVICES, type Signer } from './account.ts';
import { submitStep } from './chain.ts';

const POINTS = ['owns', 'cancel', 'pq', 'undo', 'marked', 'responsible'] as const;

/** Bold, and nothing else, inside a line of the terms. */
function inline(text: string): ReactNode[] {
  return text.split('**').map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part));
}

/** The terms, laid out. Only the Markdown that file uses: headings, paragraphs and two kinds of list. */
function TermsText({ text }: { text: string }) {
  const blocks = text.replace(/\r\n/g, '\n').trim().split(/\n\n+/);
  return (
    <div className="terms" lang="en" dir="ltr" tabIndex={0} role="document" aria-label={t('key.termsLabel')}>
      {blocks.map((block, i) => {
        if (block.startsWith('# ')) return <h4 key={i}>{block.slice(2)}</h4>;
        if (block.startsWith('## ')) return <h5 key={i}>{block.slice(3)}</h5>;
        const items = block.split(/\n(?=(?:- |\d+\. ))/);
        if (/^(- |\d+\. )/.test(block)) {
          const rows = items.map((row, n) => <li key={n}>{inline(row.replace(/^(- |\d+\. )/, '').replace(/\s*\n\s*/g, ' '))}</li>);
          return block.startsWith('- ') ? <ul key={i}>{rows}</ul> : <ol key={i}>{rows}</ol>;
        }
        return <p key={i}>{inline(block.replace(/\n/g, ' '))}</p>;
      })}
    </div>
  );
}

/** Read, agree, prove it is you: the same before asking and before confirming. */
function Agree({ delay, action, busy, danger, onAgree }: {
  delay: string; action: string; busy: boolean; danger?: boolean; onAgree: (password: string) => void;
}) {
  const [read, setRead] = useState(false);
  const [password, setPassword] = useState('');
  return (
    <form className="form" onSubmit={(e: FormEvent) => { e.preventDefault(); onAgree(password); setPassword(''); }}>
      <ul className="terms__points">
        {POINTS.map((p) => <li key={p}>{t(`key.point_${p}`)}</li>)}
        <li>{t('key.point_wait', { delay })}</li>
      </ul>
      <p className="muted">{t('key.termsNote')}</p>
      <TermsText text={terms} />
      <label className="check">
        <input type="checkbox" checked={read} onChange={(e) => setRead(e.target.checked)} />
        <span>{t('key.iAgree')}</span>
      </label>
      <label>
        <span>{t('app.confirmPassword')}</span>
        <PasswordField value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} />
      </label>
      <button className={danger ? 'danger-solid' : 'primary'} disabled={busy || !read || !password}>
        {busy ? t('app.checking') : action}
      </button>
    </form>
  );
}

export function TakeKey({ signer, show }: { signer: Signer; /** Bring the card into view: the banner sent the person here. */ show: boolean }) {
  const card = useRef<HTMLDivElement>(null);
  const [published, setPublished] = useState<Terms | null>(null);
  const [standing, setStanding] = useState<Standing | null>(null);
  const [unread, setUnread] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [key, setKey] = useState('');
  const [password, setPassword] = useState('');

  const look = useCallback(async () => {
    const [termsNow, where] = await Promise.all([readTerms(), signer.internalAddress().then(readStanding)]);
    setUnread(!termsNow.ok || !where.ok);
    if (termsNow.ok) setPublished(termsNow.value);
    if (where.ok) setStanding(where.value);
  }, [signer]);
  useEffect(() => { void look().then(() => { if (show) card.current?.scrollIntoView({ block: 'center' }); }); }, [look, show]);

  const account = readAccount();
  // The services can write only to an email they have registered.
  const registered = account?.protection === 'enrolled';

  async function run(step: (s: Steps) => Promise<StepResult>) {
    if (!published) return;
    setBusy(true); setError('');
    try {
      const out = await step({
        address: await signer.internalAddress(),
        terms: published,
        now: () => Math.floor(Date.now() / 1000),
        notify: registered
          ? (stage, eligibleAt) => signer.withSecret((secret) =>
              selfCustodyNotice(SERVICES, signer.profile.email, secret, stage, eligibleAt, getLocale())).catch(() => 'failed' as const)
          : null,
        submit: (message) => submitStep(signer, message),
      });
      if (out.ok) {
        setOpen(false);
      } else if (out.why === 'chain') {
        setError([out.message ?? t('key.notSent'), out.next].filter(Boolean).join(' '));
      } else {
        setError(t(out.why === 'notice-too-soon' ? 'key.noticeTooSoon' : 'key.noticeFailed'));
      }
    } catch {
      setError(t('key.notSent'));
    }
    await look();
    window.dispatchEvent(new Event(SELF_CUSTODY_CHANGED));
    setBusy(false);
  }

  /** The password again, because the person holding this phone may not be its owner. */
  async function withPassword(entered: string, then: () => Promise<void>) {
    setBusy(true); setError('');
    if (!(await checkPassword(signer.profile.email, entered))) { setBusy(false); setError(t('app.wrongPassword')); return; }
    await then();
    setBusy(false);
  }

  const days = published ? Math.round(published.delaySeconds / 3600) : 0;
  const delay = t('key.hours', { n: days });

  let body: ReactNode;
  if (!standing || !published) {
    body = <p className="muted">{t(unread ? 'key.unread' : 'app.checking')}</p>;
  } else if (standing.step === 'taken') {
    body = (<>
      <p className="notice notice--bad">{t('key.taken', { when: longDate(standing.at) })}</p>
      {key ? (<>
        <p className="code phrase" dir="ltr">{key}</p>
        <p className="muted">{t('key.keyNote')}</p>
        <div className="row-actions">
          <button type="button" className="ghost" onClick={() => setKey('')}>{t('app.hidePhrase')}</button>
        </div>
      </>) : (
        <form className="form" onSubmit={(e) => {
          e.preventDefault();
          void withPassword(password, async () => { setKey(await signer.withSecret(keyToShow)); });
          setPassword('');
        }}>
          <label>
            <span>{t('app.confirmPassword')}</span>
            <PasswordField value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} />
          </label>
          <button className="ghost" disabled={busy || !password}>{t('key.show')}</button>
        </form>
      )}
    </>);
  } else if (standing.step === 'waiting' || standing.step === 'ready') {
    body = (<>
      <p className="notice notice--bad">
        {t(standing.step === 'waiting' ? 'key.waiting' : 'key.ready',
          { from: longDate(standing.eligibleAt), until: longDate(standing.expiresAt) })}
      </p>
      <button type="button" className="primary" disabled={busy} onClick={() => void run(cancel)}>{t('key.cancel')}</button>
      {standing.step === 'ready' && (isPublished(terms, published)
        ? open
          ? <Agree delay={delay} action={t('key.confirm')} busy={busy} danger
                   onAgree={(p) => void withPassword(p, () => run(confirm))} />
          : <button type="button" className="ghost" onClick={() => setOpen(true)}>{t('key.goOn')}</button>
        : <p className="muted">{t('key.notPublished')}</p>)}
    </>);
  } else if (!isPublished(terms, published)) {
    body = <p className="muted">{t('key.notPublished')}</p>;
  } else {
    body = (<>
      <p className="muted">{t('key.lede')}</p>
      {!registered && <p className="muted">{t('key.noEmail')}</p>}
      {open ? (<>
        <Agree delay={delay} action={t('key.ask')} busy={busy} onAgree={(p) => void withPassword(p, () => run(ask))} />
        <button type="button" className="ghost" disabled={busy} onClick={() => { setOpen(false); setError(''); }}>{t('app.cancel')}</button>
      </>) : (
        <button type="button" className="ghost" onClick={() => setOpen(true)}>{t('key.read')}</button>
      )}
    </>);
  }

  return (
    <div className="card takekey" id="take-key" ref={card}>
      <strong>{t('key.title')}</strong>
      {body}
      {error && <p className="notice notice--bad" role="alert">{error}</p>}
    </div>
  );
}
