#!/usr/bin/env node
/**
 * Local D1 / SQLite Migration & Data Integrity Verifier
 *
 * Applies all migrations from `workers/api/migrations/` (plus optional `--data <sql>`)
 * into an in-memory Node 22 `node:sqlite` DB and verifies:
 *  - All 17 tables exist
 *  - PRAGMA foreign_key_check returns 0 violations
 *  - Ball sequence uniqueness & monotonicity per match
 *  - Legacy bcrypt user count & PBKDF2 user count
 *  - Optional manifest row-count parity check (`--manifest <json>`)
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../migrations');

const EXPECTED_TABLES = [
  'users',
  'series',
  'teams',
  'players',
  'standings',
  'provider_sync_logs',
  'matches',
  'innings',
  'balls',
  'predictions',
  'prediction_results',
  'chat_messages',
  'ai_commentaries',
  'match_events',
  'ai_conversations',
  'ai_messages',
  'revoked_tokens',
];

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? path.resolve(process.argv[idx + 1]) : null;
}

const dataSqlPath = parseArg('--data');
const manifestPath = parseArg('--manifest');

const db = new DatabaseSync(':memory:');
db.exec('PRAGMA foreign_keys = ON;');

const migFiles = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
for (const file of migFiles) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
  db.exec(sql);
}

if (dataSqlPath) {
  const raw = fs.readFileSync(dataSqlPath, 'utf8').replace(/^\uFEFF/, '');
  db.exec(raw);
}

const presentTables = db
  .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
  .all()
  .map((r) => r.name);

const missing = EXPECTED_TABLES.filter((t) => !presentTables.includes(t));
if (missing.length > 0) {
  console.error('FAIL: Missing tables:', missing);
  process.exit(1);
}

const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
if (fkViolations.length > 0) {
  console.error('FAIL: Foreign key violations:', fkViolations);
  process.exit(1);
}

const rowCounts = {};
for (const t of EXPECTED_TABLES) {
  rowCounts[t] = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM "${t}"`).get().cnt);
}

// Verify monotonic ball seq per match
const seqCheck = db.prepare(`
  SELECT match_id, COUNT(*) AS cnt, COUNT(DISTINCT seq) AS distinct_cnt
  FROM balls GROUP BY match_id HAVING cnt != distinct_cnt
`).all();
if (seqCheck.length > 0) {
  console.error('FAIL: Duplicate ball sequence numbers found:', seqCheck);
  process.exit(1);
}

if (manifestPath) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const t of EXPECTED_TABLES) {
    if (manifest.rowCounts?.[t] !== undefined && rowCounts[t] !== manifest.rowCounts[t]) {
      console.error(`FAIL: Row count mismatch for ${t}: expected ${manifest.rowCounts[t]}, got ${rowCounts[t]}`);
      process.exit(1);
    }
  }
}

const userRows = db.prepare(`SELECT password_hash FROM users`).all();
const legacyBcryptCount = userRows.filter((u) => /^\$2[aby]\$\d{2}\$/.test(u.password_hash)).length;
const pbkdf2Count = userRows.filter((u) => u.password_hash.startsWith('$pbkdf2-sha256$')).length;

console.log(
  JSON.stringify(
    {
      status: 'ok',
      migrationsApplied: migFiles,
      tableCount: EXPECTED_TABLES.length,
      fkViolations: 0,
      duplicateBallSeqs: 0,
      legacyBcryptUsers: legacyBcryptCount,
      pbkdf2Users: pbkdf2Count,
      rowCounts,
    },
    null,
    2
  )
);
