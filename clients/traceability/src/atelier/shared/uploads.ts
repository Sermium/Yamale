import { t } from '@yamale/chain';

import { uploadFile } from '../../api.ts';
import { CHAIN_ID } from '../../config.ts';
import { preparePhoto } from './photo.ts';

/** `raw` is the API's own text: shown under Advanced, never inline. */
export type Up = { ok: true; hash: string } | { ok: false; text: string; raw: string };
type WithSecret = <T>(use: (secret: Uint8Array) => T | Promise<T>) => Promise<T>;

function failure(status: number, error: string): Up {
  // 503: traceability-api is busy with other uploads. It says nothing about this file.
  const raw = `${status} ${error}`.trim();
  return { ok: false, text: status === 503 ? t('traceability.uploadBusy') : t('traceability.uploadFailed'), raw };
}

/** Re-encode a photo on this device, then store it under its fingerprint. */
export async function uploadPhoto(file: Blob, withSecret: WithSecret, name = file instanceof File ? file.name : 'photo'): Promise<Up> {
  let bytes: Uint8Array;
  try {
    bytes = await preparePhoto(file);
  } catch (e) {
    return { ok: false, text: t('traceability.photoUnreadable', { name }), raw: e instanceof Error ? e.message : String(e) };
  }
  const up = await withSecret((s) => uploadFile(s, bytes, CHAIN_ID));
  return up.ok ? up : failure(up.status, up.error);
}

export async function uploadRecord(bytes: Uint8Array, withSecret: WithSecret): Promise<Up> {
  const up = await withSecret((s) => uploadFile(s, bytes, CHAIN_ID));
  return up.ok ? up : failure(up.status, up.error);
}

/** The jeweler's logo: smaller than a record photo, and kept sharp. */
export async function uploadLogo(file: File, withSecret: WithSecret): Promise<Up> {
  let bytes: Uint8Array;
  try {
    bytes = await preparePhoto(file, 600, 0.9);
  } catch (e) {
    return { ok: false, text: t('traceability.photoUnreadable', { name: file.name }), raw: e instanceof Error ? e.message : String(e) };
  }
  const up = await withSecret((s) => uploadFile(s, bytes, CHAIN_ID));
  return up.ok ? up : failure(up.status, up.error);
}
