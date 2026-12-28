import type { Env } from '../types/env.js';

/**
 * Optional Cloudflare R2 storage helper (`ASSETS_BUCKET`).
 * Core match scoring/API features NEVER fail when R2 is unbound.
 */
export async function putJsonSnapshot(
  env: Env,
  key: string,
  payload: unknown
): Promise<{ stored: boolean; key?: string; reason?: string }> {
  if (!env.ASSETS_BUCKET) {
    return { stored: false, reason: 'R2 ASSETS_BUCKET binding not configured' };
  }
  const safeKey = key.replace(/[^a-zA-Z0-9._/-]/g, '-').replace(/^\/+/, '');
  await env.ASSETS_BUCKET.put(safeKey, JSON.stringify(payload), {
    httpMetadata: { contentType: 'application/json' },
  });
  return { stored: true, key: safeKey };
}

export async function getJsonSnapshot<T>(env: Env, key: string): Promise<T | null> {
  if (!env.ASSETS_BUCKET) return null;
  const obj = await env.ASSETS_BUCKET.get(key);
  if (!obj) return null;
  return (await obj.json()) as T;
}
