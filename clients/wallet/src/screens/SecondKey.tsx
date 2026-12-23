/**
 * "Your second key": the post-quantum key of an account this device holds by
 * its phrase.
 *
 * Shown only to somebody it concerns, which is an account the chain holds a
 * post-quantum key for. Everybody else has one key and nothing to do, so for
 * them there is no panel at all.
 */
import { useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { readBoundKeys, t } from '@yamale/chain';

import { canSignInWithYamale, signInWithYamale } from '../../../shared/account/handoff.ts';
import { dropArrival, keepsKeyOf, keepSeed, secondKeyArrival, seedFrom, type Refusal } from '../account/secondkey.ts';
import { openVault, unlock } from '../vault.ts';
import { Field, Note } from '../ui.tsx';

/** null: nothing bound, or not known; otherwise the binding and whether this device can sign for it. */
export function useSecondKey(address: string | undefined) {
  const bound = useQuery({
    queryKey: ['boundKeys', address],
    queryFn: async () => {
      const read = await readBoundKeys(address!);
      if (!read.ok) throw new Error(read.detail);
      return read.value;
    },
    enabled: Boolean(address),
    // Changes once in an account's life, and never while a screen is watched.
    refetchInterval: false,
    staleTime: 60_000,
  });
  return bound.data ? { binding: bound.data, here: keepsKeyOf(bound.data) } : null;
}

const REFUSED: Record<Exclude<Refusal, 'password'>, string> = {
  'other-account': 'wal.pqOtherAccount',
  'no-key': 'wal.pqNoKey',
  'other-key': 'wal.pqOtherKey',
};

export function SecondKey({ address }: { address: string }) {
  const second = useSecondKey(address);
  const queries = useQueryClient();
  const [{ outcome, arrival }, setArrived] = useState(secondKeyArrival);
  const [password, setPassword] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  // The two passwords are usually one: the account was protected from this very
  // Wallet, with this password. The other field appears only once it is needed.
  const [askAccount, setAskAccount] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!second) return null;
  const { binding, here } = second;

  function forget() {
    dropArrival();
    setArrived(secondKeyArrival());
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      await openVault(password); // the Wallet's own password first: the seed is about to be sealed under it
      const got = await seedFrom(arrival!, binding, askAccount ? accountPassword : password);
      if ('refused' in got) {
        if (got.refused === 'password') {
          if (askAccount) setProblem(t('wal.pqWrongAccountPassword'));
          setAskAccount(true);
          return;
        }
        setProblem(t(REFUSED[got.refused]));
        forget();
        return;
      }
      await keepSeed(binding, got.seed, password);
      got.seed.fill(0);
      await unlock(password);
      forget();
      setPassword('');
      setAccountPassword('');
      void queries.invalidateQueries({ queryKey: ['boundKeys', address] });
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="y-card">
      <h2 className="wal-cardTitle">{t('wal.pqTitle')}</h2>
      {here ? (
        <Note tone="ok">{t('wal.pqReady')}</Note>
      ) : (
        <>
          <Note tone="warn">{t('wal.pqMissing')}</Note>
          {arrival ? (
            <form className="wal-form" onSubmit={(e) => void add(e)}>
              <p className="wal-small wal-muted">{t('wal.pqArrived', { email: arrival.account.email })}</p>
              <Field label={t('wal.pqWalletPassword')}>
                <input className="wal-input" type="password" autoComplete="current-password" required
                       value={password} onChange={(e) => setPassword(e.target.value)} />
              </Field>
              {askAccount && (
                <Field label={t('wal.pqAccountPassword', { email: arrival.account.email })}>
                  <input className="wal-input" type="password" autoComplete="off" required autoFocus
                         value={accountPassword} onChange={(e) => setAccountPassword(e.target.value)} />
                </Field>
              )}
              <button type="submit" className="wal-btn" disabled={busy}>
                {busy ? t('wal.protWorking') : t('wal.pqAdd')}
              </button>
            </form>
          ) : canSignInWithYamale() ? (
            <>
              <button type="button" className="wal-btn" onClick={() => signInWithYamale('/wallet/account')}>
                {t('wal.pqGet')}
              </button>
              <p className="wal-small wal-muted">{t('wal.pqHow')}</p>
            </>
          ) : (
            <p className="wal-small wal-muted">{t('wal.pqElsewhere')}</p>
          )}
          {outcome === 'failed' && !problem && <Note tone="bad">{t('wal.pqFailed')}</Note>}
          {problem && <Note tone="bad">{problem}</Note>}
        </>
      )}
    </section>
  );
}

/** One line where something is about to be signed with the usual key alone. */
export function SecondKeyMissing({ address }: { address: string | undefined }) {
  const second = useSecondKey(address);
  return second && !second.here ? <Note tone="warn">{t('wal.pqMissingShort')}</Note> : null;
}
