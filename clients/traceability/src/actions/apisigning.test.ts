import assert from 'node:assert/strict';
import { test } from 'node:test';

import { secretV2 } from '../../../sdk/src/accountsecret.ts';
import { fetchDesignImage, putVault, readCatalogue, readVault, requestSponsorship, saveDesign, startImport, uploadFile } from '../api.ts';

// A version 1 secret has no post-quantum seed, so it cannot sign. None of the
// signing calls may throw for it (a throw out of a component's effect replaces
// the app): each answers the 401 the API would have given, and sends nothing.
const v1 = new Uint8Array(32).fill(0x11);
const design = { id: 'd1', key: 'k', sourceHash: 'h' } as never;

test('a secret without a seed is a 401 from every signing call, never a throw and never a request', async () => {
  const realFetch = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = (async () => { sent++; return new Response('{}'); }) as typeof fetch;
  try {
    const results = [
      await readCatalogue(v1, '1', 'c'),
      await startImport(v1, 'https://example.com', 'c'),
      await saveDesign(v1, design, 't', { metal: '', weightGrams: '', stones: [] } as never, 'c'),
      await fetchDesignImage(v1, '1', 'd1', 0, 'c'),
      await readVault(v1, '1', 'c'),
      await putVault(v1, '1', '2', { card_key: 'x', boxes: {} }, 'c'),
      await requestSponsorship(v1, 'yml1x', 'c'),
      await uploadFile(v1, new Uint8Array([1]), 'c'),
    ];
    for (const r of results) {
      assert.equal(r.ok, false);
      assert.equal((r as { status: number }).status, 401);
      assert.match((r as { error: string }).error, /no post-quantum key yet/);
    }
    assert.equal(sent, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('a sponsorship answer gives the list the API granted, and undefined when the API says none', async () => {
  const realFetch = globalThis.fetch;
  const v2 = secretV2(new Uint8Array(32).fill(7), new Uint8Array(32).fill(1));
  try {
    globalThis.fetch = (async () => Response.json({ granted: false, already: true, granter: 'yml1sponsor', list: 5 })) as typeof fetch;
    assert.deepEqual(await requestSponsorship(v2, 'yml1x', 'c'), { ok: true, granter: 'yml1sponsor', list: 5 });
    globalThis.fetch = (async () => Response.json({ granted: true, granter: 'yml1sponsor' })) as typeof fetch;
    assert.deepEqual(await requestSponsorship(v2, 'yml1x', 'c'), { ok: true, granter: 'yml1sponsor', list: undefined });
    globalThis.fetch = (async () => Response.json({ granted: true, granter: 'yml1sponsor', list: '5' })) as typeof fetch;
    assert.equal((await requestSponsorship(v2, 'yml1x', 'c') as { list?: number }).list, undefined, 'only a number counts');
  } finally {
    globalThis.fetch = realFetch;
  }
});
