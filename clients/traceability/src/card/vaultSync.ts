/**
 * One round with the shop's card vault: fetch it, keep in this browser every
 * card this member's boxes open, and seal the cards held here for the members
 * who lack them. Run when the cards page opens and right after cards are
 * issued, so a card made on one device is on the others by the time they look.
 */

import { putVault, readVault } from '../api.ts';
import { CHAIN_ID } from '../config.ts';
import { keepCard, keptCard } from './cards.ts';
import { cardKeyOf, openCard, plan, reconcile, sealCard } from './vault.ts';
import { browserPins, recipientFor, type Pins, type PqNote, type Recipient } from './vaultpq.ts';
import { secretSeed } from '../../../sdk/src/accountsecret.ts';
import { bindingMatchesSeed, pqKeys } from '../../../sdk/src/pqbinding.ts';
import { openVaultBoxV2, sealVaultBoxV2, vaultBoxVersion } from '../../../sdk/src/vaultbox.ts';
import { readBinding, type BindingRead } from '../../../shared/account/pqclient.ts';

type WithKey = <T>(use: (key: Uint8Array) => T) => T;
type SignWith = <T>(use: (secret: Uint8Array) => T | Promise<T>) => Promise<T>;

export type VaultSync = { ok: true; received: number; shared: number; notes: PqNote[] } | { ok: false; detail: string };

/** Version 2 boxes need the whole account secret (session.withSecret); without it, version 1 only. */
export interface VaultPq {
  withSecret: WithKey;
  read?: (address: string) => Promise<BindingRead>;
  pins?: Pins;
}

export async function syncVault(withKey: WithKey, me: string, jewelerId: string, jewelIds: string[],
  fresh: ReadonlySet<string> = new Set(), pq?: VaultPq,
  // Signed requests wait for the first open (session.withSecret); the default is for tests.
  signWith: SignWith = async (use) => use(withKey((k) => k))): Promise<VaultSync> {
  try {
    // withKey hands out the account secret; requests are signed with its secp256k1 key.
    const read = await signWith((k) => readVault(k, jewelerId, CHAIN_ID));
    if (!read.ok) return { ok: false, detail: read.error || `HTTP ${read.status}` };
    const open = (box: string, id: string): Uint8Array | null => {
      if (vaultBoxVersion(box) === 2) {
        if (!pq) return null;
        return pq.withSecret((s) => {
          const seed = secretSeed(s);
          if (!seed) return null;
          const keys = pqKeys(seed);
          try {
            return openVaultBoxV2(box, keys.xwingSeed, id, me);
          } finally {
            keys.xwingSeed.fill(0); keys.mldsaSeed.fill(0); keys.mldsaSecretKey.fill(0);
          }
        });
      }
      return withKey((k) => openCard(box, k, id, me));
    };
    const cards = reconcile(read.value, jewelIds, (id) => keptCard(id), open, fresh);
    let received = 0;
    for (const [id, secret] of cards) {
      const local = keptCard(id);
      if (!local || cardKeyOf(local) !== cardKeyOf(secret)) {
        keepCard(id, secret);
        received++;
      }
    }
    // Each member's box this round, from their binding (vaultpq.ts).
    const notes = new Set<PqNote>();
    const recipients = new Map<string, Recipient>();
    let upgrade: { me: string; seal: (secret: Uint8Array, jewelId: string) => string } | undefined;
    if (pq) {
      const readOne = pq.read ?? ((a: string) => readBinding(a));
      const pins = pq.pins ?? browserPins();
      for (const m of read.value.members) {
        const b = await readOne(m.address);
        const r = recipientFor(m.address, b, pins);
        recipients.set(m.address, r.recipient);
        if (r.note) notes.add(r.note);
        // This member's own boxes go to version 2 once its own binding is
        // active and this copy holds the seed it binds.
        if (m.address === me && r.recipient.box === 'v2' && b.state === 'active') {
          const xwing = r.recipient.xwing;
          const holdsSeed = pq.withSecret((s) => { const seed = secretSeed(s); return !!seed && bindingMatchesSeed(b.binding, seed); });
          if (holdsSeed) upgrade = { me, seal: (secret, jewelId) => sealVaultBoxV2(secret, xwing, jewelId, me) };
        }
      }
    }
    const seal = (secret: Uint8Array, key: Uint8Array, jewelId: string, recipient: string): string | null => {
      const r = pq ? recipients.get(recipient) ?? { box: 'none' as const } : { box: 'v1' as const };
      if (r.box === 'v2') return sealVaultBoxV2(secret, r.xwing, jewelId, recipient);
      if (r.box === 'v1') return sealCard(secret, key, jewelId, recipient);
      return null;
    };
    let shared = 0;
    for (const u of plan(read.value, cards, seal, upgrade)) {
      const r = await signWith((k) => putVault(k, jewelerId, u.jewelId, u.body, CHAIN_ID));
      if (r.ok) shared += Object.keys(u.body.boxes).length;
    }
    return { ok: true, received, shared, notes: [...notes] };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e) };
  }
}
