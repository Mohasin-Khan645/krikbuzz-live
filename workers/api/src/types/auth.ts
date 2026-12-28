/**
 * Backward-compatible password hash formats for PostgreSQL -> D1 migration.
 *
 * IMPORTANT:
 * PBKDF2-SHA256 CANNOT verify legacy bcrypt ($2a$/$2b$/$2y$) hashes.
 * All new signups and resets hash with Web Crypto PBKDF2-SHA256.
 * Legacy bcrypt accounts follow the strategy documented in docs/DATABASE_MIGRATION.md:
 *   - Workers Paid: optional bcrypt verify + immediate progressive rehash to PBKDF2 on login.
 *   - Workers Free (10ms CPU cap): one-time password reset required for legacy bcrypt accounts.
 */
export type PasswordHashScheme = 'pbkdf2-sha256' | 'bcrypt-legacy' | 'unknown';

export const PBKDF2_PREFIX = '$pbkdf2-sha256$';
export const PBKDF2_DEFAULT_ITERATIONS = 100_000;

export function detectPasswordHashScheme(storedHash: string): PasswordHashScheme {
  if (storedHash.startsWith(PBKDF2_PREFIX)) {
    return 'pbkdf2-sha256';
  }
  if (/^\$2[aby]\$\d{2}\$/.test(storedHash)) {
    return 'bcrypt-legacy';
  }
  return 'unknown';
}

export interface PasswordVerifyResult {
  valid: boolean;
  needsRehash: boolean;
  scheme: PasswordHashScheme;
  /** True when a legacy bcrypt hash could not be checked under CPU constraints (requires password reset). */
  requiresReset?: boolean;
}
