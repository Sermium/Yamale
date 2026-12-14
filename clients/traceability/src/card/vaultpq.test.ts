import assert from 'node:assert/strict';
import { test } from 'node:test';
import { secp256k1 } from '@noble/curves/secp256k1';

import { addressOfPublicKey } from '../../../sdk/src/jewel.ts';
import { pqKeys, signBinding, type Binding } from '../../../sdk/src/pqbinding.ts';
import { openVaultBoxV2, sealVaultBoxV2, VAULT_BOX_V1_CHARS, VAULT_BOX_V2_CHARS } from '../../../sdk/src/vaultbox.ts';
import type { BindingRead } from '../../../shared/account/pqclient.ts';
import { cardKeyOf, openCard, plan, reconcile, sealCard, type VaultRead } from './vault.ts';
import { recipientFor, type Pins } from './vaultpq.ts';

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
function account(n: number) {
  const priv = new Uint8Array(32).fill(n);
  const pub = secp256k1.getPublicKey(priv, true);
  const seed = new Uint8Array(32).fill(n + 100);
  const address = addressOfPublicKey(pub);
  return { priv, pub, seed, address, member: { address, key: b64(pub) }, binding: signBinding(priv, seed) };
}
function pins(): Pins & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, get: (a) => map.get(a) ?? null, set: (a, d) => { map.set(a, d); } };
}
const active = (b: Binding): BindingRead => ({ state: 'active', binding: b, expiresAt: 0, onChain: true });
const card = new Uint8Array(32).fill(9);

const shop = account(1);
const staff = account(2);

test('an active binding that checks out gets a version 2 box, and is pinned', () => {
  const p = pins();
  const r = recipientFor(staff.address, active(staff.binding), p);
  assert.equal(r.recipient.box, 'v2');
  assert.equal(r.note, undefined);
  assert.equal(p.map.size, 1);
  const box = sealVaultBoxV2(card, (r.recipient as { xwing: Uint8Array }).xwing, '7', staff.address);
  assert.equal(box.length, VAULT_BOX_V2_CHARS);
  assert.deepEqual(openVaultBoxV2(box, pqKeys(staff.seed).xwingSeed, '7', staff.address), card);
});

test('no binding, or a pending one, keeps the old box', () => {
  assert.deepEqual(recipientFor(staff.address, { state: 'none' }, pins()), { recipient: { box: 'v1' } });
  assert.deepEqual(recipientFor(staff.address, { state: 'pending', binding: staff.binding, expiresAt: 0, onChain: false }, pins()), { recipient: { box: 'v1' } });
  assert.deepEqual(recipientFor(staff.address, { state: 'unreachable', detail: 'x' }, pins()), { recipient: { box: 'none' } });
});

test('a binding that does not check out keeps the old box and says so', () => {
  const forged = { ...staff.binding, xwing_public_key: shop.binding.xwing_public_key };
  assert.deepEqual(recipientFor(staff.address, active(forged), pins()), { recipient: { box: 'v1' }, note: 'unchecked' });
  // Another member's binding presented for this one.
  assert.deepEqual(recipientFor(staff.address, active(shop.binding), pins()), { recipient: { box: 'v1' }, note: 'unchecked' });
});

test('a pinned key the server stops showing, or swaps, seals nothing', () => {
  const p = pins();
  recipientFor(staff.address, active(staff.binding), p);
  const other = signBinding(staff.priv, new Uint8Array(32).fill(77));
  assert.deepEqual(recipientFor(staff.address, active(other), p), { recipient: { box: 'none' }, note: 'withdrawn' });
  assert.deepEqual(recipientFor(staff.address, { state: 'none' }, p), { recipient: { box: 'none' }, note: 'withdrawn' });
  assert.equal(recipientFor(staff.address, active(staff.binding), p).recipient.box, 'v2', 'the pinned one is still fine');
});

test('a member nothing is sealed to is left out, and the others still get theirs', () => {
  const read: VaultRead = { members: [shop.member, staff.member], cards: {} };
  const up = plan(read, new Map([['7', card]]), (s, k, id, who) => (who === staff.address ? null : sealCard(s, k, id, who)));
  assert.deepEqual(Object.keys(up[0].body.boxes), [shop.address]);
});

test('this member\'s own version 1 box is upgraded, and only its own', () => {
  const v1 = sealCard(card, shop.pub, '7', shop.address);
  assert.equal(v1.length, VAULT_BOX_V1_CHARS);
  const read: VaultRead = { members: [shop.member, staff.member],
    cards: { '7': { card_key: cardKeyOf(card), box: v1, holders: [shop.address, staff.address] } } };
  const xwing = pqKeys(shop.seed).xwingPublicKey;
  const up = plan(read, new Map([['7', card]]), () => 'never', { me: shop.address, seal: (s, id) => sealVaultBoxV2(s, xwing, id, shop.address) });
  assert.equal(up.length, 1);
  assert.deepEqual(Object.keys(up[0].body.boxes), [shop.address]);
  assert.equal(up[0].body.boxes[shop.address].length, VAULT_BOX_V2_CHARS);
  // Already version 2: nothing to send.
  const done: VaultRead = { ...read, cards: { '7': { ...read.cards['7'], box: up[0].body.boxes[shop.address] } } };
  assert.deepEqual(plan(done, new Map([['7', card]]), () => 'never', { me: shop.address, seal: () => 'never' }), []);
});

test('a version 2 box from the vault is kept when it opens to its recorded key', () => {
  const box = sealVaultBoxV2(card, pqKeys(shop.seed).xwingPublicKey, '7', shop.address);
  const read: VaultRead = { members: [], cards: { '7': { card_key: cardKeyOf(card), box, holders: [shop.address] } } };
  const open = (b: string, id: string) => openVaultBoxV2(b, pqKeys(shop.seed).xwingSeed, id, shop.address);
  assert.deepEqual(reconcile(read, ['7'], () => null, open).get('7'), card);
  // The old opener does not open it, and the result is simply no card.
  assert.equal(reconcile(read, ['7'], () => null, (b, id) => openCard(b, shop.priv, id, shop.address)).size, 0);
});

test('openCard opens a version 1 box with a version 2 account secret', () => {
  const v1 = sealCard(card, shop.pub, '7', shop.address);
  const secret = new Uint8Array(65); secret[0] = 2; secret.set(shop.priv, 1); secret.set(shop.seed, 33);
  assert.deepEqual(openCard(v1, secret, '7', shop.address), card);
});
