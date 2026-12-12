/**
 * The card vault, version 2 (docs/superpowers/specs/2026-12-12-pq-step4-account-secret-design.md,
 * section 5): to whom a card is sealed with X-Wing, to whom it stays sealed the
 * old way, and to whom it is not sealed at all this round.
 *
 * A member's X-Wing key comes from their binding at the traceability API, and
 * is used only when the binding is active and both of its signatures check
 * out for that member's address. The first such key seen for a colleague is
 * remembered (pinned) in this browser; a server that later shows another key,
 * or none, for the same colleague is not believed, and nothing is sealed to
 * that colleague until a person looks into it.
 */

import { bindingDigest, verifyBinding } from '../../../sdk/src/pqbinding.ts';
import type { BindingRead } from '../../../shared/account/pqclient.ts';

/** How one member's box is sealed this round. */
export type Recipient =
  | { box: 'v2'; xwing: Uint8Array }
  | { box: 'v1' }
  /** Not sealed this round: the binding could not be read, or the pinned key is gone. */
  | { box: 'none' };

export type PqNote = 'unchecked' | 'withdrawn';

/** The colleagues' keys this browser has trusted: address to binding digest. */
export interface Pins {
  get(address: string): string | null;
  set(address: string, digest: string): void;
}

const PINS = 'yamale.pq.pins';

export function browserPins(storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage): Pins {
  const all = (): Record<string, string> => {
    try {
      const v = JSON.parse(storage.getItem(PINS) ?? '{}');
      return v && typeof v === 'object' ? v as Record<string, string> : {};
    } catch {
      return {};
    }
  };
  return {
    get: (a) => all()[a] ?? null,
    set: (a, d) => { storage.setItem(PINS, JSON.stringify({ ...all(), [a]: d })); },
  };
}

/** One member's box, from what the API says of their binding and what this browser pinned. */
export function recipientFor(address: string, read: BindingRead, pins: Pins): { recipient: Recipient; note?: PqNote } {
  const pinned = pins.get(address);
  if (read.state === 'unreachable') return { recipient: { box: 'none' } };
  if (read.state === 'active') {
    const check = verifyBinding(read.binding, address);
    const digest = bindingDigest(read.binding);
    if (check.ok && digest) {
      if (pinned && pinned !== digest) return { recipient: { box: 'none' }, note: 'withdrawn' };
      if (!pinned) pins.set(address, digest);
      return { recipient: { box: 'v2', xwing: check.xwingPublicKey } };
    }
    if (pinned) return { recipient: { box: 'none' }, note: 'withdrawn' };
    return { recipient: { box: 'v1' }, note: 'unchecked' };
  }
  // None, or pending: the old box, unless this browser had trusted a key for them.
  if (pinned) return { recipient: { box: 'none' }, note: 'withdrawn' };
  return { recipient: { box: 'v1' } };
}
