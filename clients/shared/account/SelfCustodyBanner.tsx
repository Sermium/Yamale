/**
 * Said at the top of every Yamale app while a request for the account's private
 * key is open on chain (selfcustody.ts): the owner may not be the one who asked,
 * and the waiting period only helps somebody who hears of it.
 *
 * The chain is read rather than this device, so a request made anywhere shows
 * everywhere. A chain that does not answer shows nothing: a warning about a
 * request nobody could check would teach people to ignore this one.
 */

import { useEffect, useState } from 'react';
import { getLocale, t } from '@yamale/chain';

import { readAccount } from './device.ts';
import { readStanding, type Standing } from './selfcustody.ts';

export const TAKE_KEY_URL = 'https://pay.yamaletech.com/app/';
/** Pay's own screen says when a request was made or cancelled, so the banner looks again. */
export const SELF_CUSTODY_CHANGED = 'yamale:selfcustody';

export const longDate = (seconds: number): string =>
  new Date(seconds * 1000).toLocaleString(getLocale(), { dateStyle: 'full', timeStyle: 'short' });

export function SelfCustodyBanner({ className, buttonClass, onOpen }: {
  className: string; buttonClass: string;
  /** Pay opens its own screen; the other apps send people to Pay. */
  onOpen?: () => void;
}) {
  const [standing, setStanding] = useState<Standing | null>(null);
  useEffect(() => {
    let live = true;
    const look = () => {
      const address = readAccount()?.address;
      if (!address) { setStanding(null); return; }
      void readStanding(address).then((s) => { if (live && s.ok) setStanding(s.value); });
    };
    look();
    window.addEventListener(SELF_CUSTODY_CHANGED, look);
    return () => { live = false; window.removeEventListener(SELF_CUSTODY_CHANGED, look); };
  }, []);
  if (standing?.step !== 'waiting' && standing?.step !== 'ready') return null;
  return (
    <div className={className} role="alert">
      <span>{standing.step === 'waiting'
        ? t('key.bannerWaiting', { from: longDate(standing.eligibleAt) })
        : t('key.bannerReady')}</span>
      {onOpen
        ? <button type="button" className={buttonClass} onClick={onOpen}>{t('key.bannerOpen')}</button>
        : <a className={buttonClass} href={TAKE_KEY_URL}>{t('key.bannerOpenPay')}</a>}
    </div>
  );
}
