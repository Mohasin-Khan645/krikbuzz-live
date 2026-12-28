#!/usr/bin/env node
/**
 * Idempotent D1 Production/Staging Seed Generator
 *
 * SAFETY RULES:
 * - NEVER hardcodes passwords or secrets.
 * - NEVER creates sample fan accounts in production.
 * - Reads ADMIN_PASSWORD strictly from process environment (`ADMIN_PASSWORD`).
 * - Generates PBKDF2-SHA256 (`$pbkdf2-sha256$100000$...`) compatible with Worker auth.
 *
 * Usage:
 *   ADMIN_EMAIL=admin@krikbuzz.live ADMIN_PASSWORD="<strong-secret>" node workers/api/scripts/seed-d1.mjs > seed.sql
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function hashPbkdf2Node(password, iterations = 100_000) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  return `$pbkdf2-sha256$${iterations}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function esc(v) {
  return String(v).replace(/'/g, "''");
}

const now = new Date().toISOString();
const demoId = process.env.DEMO_MATCH_ID?.trim() || 'demo';
const adminEmail = (process.env.ADMIN_EMAIL?.trim() || '').toLowerCase();
const adminName = process.env.ADMIN_NAME?.trim() || 'Match Admin';
const adminPassword = process.env.ADMIN_PASSWORD || '';

const lines = [
  '-- Krikbuzz Live Idempotent D1 Seed',
  `-- Generated: ${now}`,
  'PRAGMA foreign_keys = ON;',
  '',
  `INSERT OR IGNORE INTO teams (id, name, short_name, flag_code, country, is_international, provider_name, provider_id, created_at, updated_at) VALUES ('team-ind', 'India', 'IND', 'IN', 'India', 1, 'demo-simulator', 'ind', '${now}', '${now}');`,
  `INSERT OR IGNORE INTO teams (id, name, short_name, flag_code, country, is_international, provider_name, provider_id, created_at, updated_at) VALUES ('team-aus', 'Australia', 'AUS', 'AU', 'Australia', 1, 'demo-simulator', 'aus', '${now}', '${now}');`,
  `INSERT OR IGNORE INTO matches (id, title, series_name, category, venue, format, overs_limit, is_demo, status, team_a_name, team_a_short, team_a_flag, team_b_name, team_b_short, team_b_flag, toss_winner, toss_decision, current_seq, current_innings, provider_name, provider_id, created_at, updated_at) VALUES ('${esc(demoId)}', 'India vs Australia — Demo', 'Simulated Match Centre', 'demo', 'Melbourne Cricket Ground', 'T20', 20, 1, 'live', 'India', 'IND', 'IN', 'Australia', 'AUS', 'AU', 'India', 'bat', 0, 1, 'demo-simulator', '${esc(demoId)}', '${now}', '${now}');`,
  `INSERT OR IGNORE INTO innings (id, match_id, innings_number, batting_team, bowling_team, status, started_at) VALUES ('inn-${esc(demoId)}-1', '${esc(demoId)}', 1, 'IND', 'AUS', 'active', '${now}');`,
];

if (adminEmail && adminPassword) {
  if (adminPassword.length < 12) {
    console.error('ERROR: ADMIN_PASSWORD must be at least 12 characters.');
    process.exit(1);
  }
  const hash = hashPbkdf2Node(adminPassword);
  lines.push('');
  lines.push(`INSERT OR IGNORE INTO users (id, name, email, password_hash, role, created_at, updated_at) VALUES ('admin-primary', '${esc(adminName)}', '${esc(adminEmail)}', '${hash}', 'admin', '${now}', '${now}');`);
} else {
  lines.push('');
  lines.push('-- Skipped admin creation (set ADMIN_EMAIL and ADMIN_PASSWORD to include idempotent admin account).');
}

const outText = lines.join('\n');
const outIdx = process.argv.indexOf('--out');
if (outIdx >= 0 && process.argv[outIdx + 1]) {
  const outPath = path.resolve(process.argv[outIdx + 1]);
  fs.writeFileSync(outPath, outText, 'utf8');
  console.log('Seed SQL written (UTF-8):', outPath);
} else {
  console.log(outText);
}
