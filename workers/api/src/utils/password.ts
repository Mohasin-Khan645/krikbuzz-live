import {
  detectPasswordHashScheme,
  PBKDF2_DEFAULT_ITERATIONS,
  PBKDF2_PREFIX,
  type PasswordVerifyResult,
} from '../types/auth.js';

const PBKDF2_KEY_BITS = 256;
const SALT_BYTES = 16;

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Constant-time byte comparison to prevent timing side-channels. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Hashes a password with native Web Crypto PBKDF2-SHA256.
 * Format: `$pbkdf2-sha256$<iterations>$<saltHex>$<hashHex>`
 * Runs in <2ms on Cloudflare Workers runtime (well inside Free 10ms CPU limit).
 */
export async function hashPasswordPbkdf2(
  password: string,
  iterations = PBKDF2_DEFAULT_ITERATIONS
): Promise<string> {
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial,
    PBKDF2_KEY_BITS
  );
  return `${PBKDF2_PREFIX}${iterations}$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

export async function verifyPbkdf2(password: string, storedHash: string): Promise<boolean> {
  if (!storedHash.startsWith(PBKDF2_PREFIX)) return false;
  const rest = storedHash.slice(PBKDF2_PREFIX.length).split('$');
  if (rest.length !== 3) return false;
  const iterations = Number(rest[0]);
  if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 500_000) return false;
  const salt = hexToBytes(rest[1]);
  const expected = hexToBytes(rest[2]);
  if (!salt || !expected) return false;

  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    keyMaterial,
    expected.length * 8
  );
  return constantTimeEqual(new Uint8Array(bits), expected);
}

// Pre-computed PBKDF2 dummy hash for timing equalization when an email does not exist.
const DUMMY_PBKDF2_HASH =
  `${PBKDF2_PREFIX}${PBKDF2_DEFAULT_ITERATIONS}$00112233445566778899aabbccddeeff$0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20`;

export async function equalizeLoginTiming(password: string): Promise<void> {
  await verifyPbkdf2(password, DUMMY_PBKDF2_HASH).catch(() => {});
}

export type LegacyBcryptVerifier = (password: string, hash: string) => Promise<boolean>;

let legacyVerifierHook: LegacyBcryptVerifier | null = null;

/**
 * Optional hook for tests or Workers Paid deployments that bundle a pure-JS bcrypt verifier.
 * On Workers Free (10ms CPU limit), cost-12 bcrypt exceeds CPU budgets, so legacy accounts
 * are detected explicitly and directed to a secure password reset when verification is disabled.
 */
export function setLegacyBcryptVerifier(fn: LegacyBcryptVerifier | null): void {
  legacyVerifierHook = fn;
}

export async function verifyPasswordWithMigration(
  password: string,
  storedHash: string,
  options?: { allowLegacyBcrypt?: boolean }
): Promise<PasswordVerifyResult & { legacyUnsupported?: boolean }> {
  const scheme = detectPasswordHashScheme(storedHash);

  if (scheme === 'pbkdf2-sha256') {
    const valid = await verifyPbkdf2(password, storedHash);
    return { valid, scheme, needsRehash: false };
  }

  if (scheme === 'bcrypt-legacy') {
    if (options?.allowLegacyBcrypt && legacyVerifierHook) {
      const valid = await legacyVerifierHook(password, storedHash);
      return { valid, scheme, needsRehash: valid };
    }
    // Never silently pretend a bcrypt hash passed or failed as wrong password without flag.
    return { valid: false, scheme, needsRehash: false, legacyUnsupported: true };
  }

  return { valid: false, scheme: 'unknown', needsRehash: false };
}
