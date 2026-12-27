import { logger } from '../lib/logger.js';

export interface HttpClientOptions {
  timeoutMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  headers?: Record<string, string>;
}

/**
 * Resilient HTTP client for authorized external cricket data APIs.
 * Handles timeouts, HTTP 429 rate limits (respecting Retry-After), and 5xx retries with backoff.
 */
export async function fetchJsonWithRetry<T>(
  url: string,
  options: HttpClientOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxRetries = options.maxRetries ?? 2;
  const baseBackoffMs = options.baseBackoffMs ?? 500;

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          ...(options.headers ?? {}),
        },
        signal: controller.signal,
      });

      if (res.ok) {
        return (await res.json()) as T;
      }

      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after') ?? 0);
        const waitMs =
          retryAfter > 0
            ? Math.min(retryAfter * 1000, 15_000)
            : baseBackoffMs * Math.pow(2, attempt);
        logger.warn('Provider API transient error, retrying', {
          status: res.status,
          attempt: attempt + 1,
          waitMs,
        });
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
      }

      throw new Error(`Provider HTTP ${res.status}: ${res.statusText}`);
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, baseBackoffMs * Math.pow(2, attempt)));
        continue;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error('Provider request failed');
}
