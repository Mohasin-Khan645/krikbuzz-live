#!/usr/bin/env node
/**
 * READ-ONLY PostgreSQL -> Cloudflare D1 Data Exporter
 *
 * SAFETY GUARANTEES:
 * - Opens PostgreSQL strictly for SELECT reads (zero INSERT/UPDATE/DELETE/DDL).
 * - Exports all 17 tables in foreign-key-safe topological order.
 * - Converts PostgreSQL booleans -> 0/1, TIMESTAMPTZ -> ISO-8601 UTC, JSON -> JSON text.
 * - Writes `d1-data.sql` (INSERT OR IGNORE) + `export-manifest.json` (row counts, SHA-256,
 *   and count of legacy `$2a$/$2b$/$2y$` bcrypt accounts needing migration/reset).
 * - Never prints passwords, hashes, JWTs, or database credentials.
 *
 * Usage:
 *   DATABASE_URL="postgres://..." node workers/api/scripts/export-pg-to-d1.mjs --out ./tmp-export
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Topological FK-safe order across all 17 tables
export const EXPORT_TABLES = [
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

function sqlLiteral(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (val instanceof Date) return `'${val.toISOString().replace(/'/g, "''")}'`;
  if (typeof val === 'object') return `'${JSON.stringify(val).replace(/'/g, "''")}'`;
  return `'${String(val).replace(/'/g, "''")}'`;
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const outDir = path.resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : './d1-export');

  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!dbUrl) {
    console.error('ERROR: DATABASE_URL is required (read-only connection string recommended).');
    process.exit(1);
  }

  let pg;
  try {
    pg = require(path.resolve(process.cwd(), 'backend/node_modules/pg'));
  } catch {
    pg = require('pg');
  }

  fs.mkdirSync(outDir, { recursive: true });
  const client = new pg.Client({ connectionString: dbUrl });
  await client.connect();

  const lines = [
    '-- Krikbuzz Live PostgreSQL -> D1 Data Export',
    `-- Generated at: ${new Date().toISOString()}`,
    '-- Source tables: 17 (read-only export, INSERT OR IGNORE)',
    'PRAGMA foreign_keys = ON;',
    '',
  ];
  const counts = {};
  let legacyBcryptUsers = 0;

  try {
    await client.query('BEGIN READ ONLY');
    for (const table of EXPORT_TABLES) {
      const res = await client.query(`SELECT * FROM "${table}"`);
      counts[table] = res.rows.length;
      lines.push(`-- Table: ${table} (${res.rows.length} rows)`);
      for (const row of res.rows) {
        if (table === 'users' && typeof row.password_hash === 'string' && /^\$2[aby]\$\d{2}\$/.test(row.password_hash)) {
          legacyBcryptUsers += 1;
        }
        const cols = Object.keys(row);
        const colList = cols.map((c) => `"${c}"`).join(', ');
        const valList = cols.map((c) => sqlLiteral(row[c])).join(', ');
        lines.push(`INSERT OR IGNORE INTO "${table}" (${colList}) VALUES (${valList});`);
      }
      lines.push('');
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end();
  }

  const sqlText = lines.join('\n');
  const sqlPath = path.join(outDir, 'd1-data.sql');
  fs.writeFileSync(sqlPath, sqlText, 'utf8');

  const manifest = {
    generatedAt: new Date().toISOString(),
    tableCount: EXPORT_TABLES.length,
    rowCounts: counts,
    totalRows: Object.values(counts).reduce((a, b) => a + b, 0),
    legacyBcryptUsers,
    sha256: crypto.createHash('sha256').update(sqlText).digest('hex'),
    sqlFile: 'd1-data.sql',
  };
  fs.writeFileSync(path.join(outDir, 'export-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  console.log('Export complete:', { outDir, totalRows: manifest.totalRows, legacyBcryptUsers });
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('export-pg-to-d1.mjs')) {
  main().catch((err) => {
    console.error('Export failed:', err.message);
    process.exit(1);
  });
}
