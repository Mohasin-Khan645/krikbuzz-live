import type { Env } from '../types/env.js';

/**
 * Optional Cloudflare Turnstile verification.
 * Gracefully returns `{ ok: true, skipped: true }` when `TURNSTILE_SECRET_KEY` is unset
 * so core flows work seamlessly without Turnstile configured.
 */
export async function verifyTurnstileIfConfigured(
  env: Env,
  token: string | undefined,
  remoteIp?: string
): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const secret = env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) {
    return { ok: true, skipped: true };
  }
  if (!token?.trim()) {
    return { ok: false, error: 'Security verification (Turnstile) token is required.' };
  }

  try {
    const body = new URLSearchParams({ secret, response: token.trim() });
    if (remoteIp && remoteIp !== 'unknown') {
      body.set('remoteip', remoteIp);
    }
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      return { ok: false, error: 'Turnstile verification service unavailable.' };
    }
    const data = (await res.json()) as { success?: boolean };
    if (data.success === true) {
      return { ok: true };
    }
    return { ok: false, error: 'Turnstile verification failed.' };
  } catch {
    return { ok: false, error: 'Turnstile verification failed.' };
  }
}
