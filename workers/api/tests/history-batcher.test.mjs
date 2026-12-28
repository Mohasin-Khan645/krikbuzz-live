import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  D1_DOCUMENTED_MAX_STATEMENT_BYTES,
  buildBatchedSql,
  parseInsertStatement,
  runLocalBatchesWithResume,
  verifyManifestAndBatches,
} from '../scripts/history-batcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HIST_MIGRATION = path.resolve(__dirname, '../history-migrations/0001_history_init.sql');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseInsertStatement preserves escaped quotes, NULLs, commas/semicolons/parens inside strings, and upsert clause', () => {
  const line =
    `INSERT INTO hist_players (cricsheet_id, name, normalized_name, country, formats, created_at, updated_at) VALUES ('id1', 'O''Brien, J (Jr); Test', 'o brien j jr test', NULL, 'ODI,T20I', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z') ON CONFLICT(cricsheet_id) DO UPDATE SET name = excluded.name, country = COALESCE(excluded.country, hist_players.country), updated_at = excluded.updated_at;`;
  const parsed = parseInsertStatement(line, 1);
  assert.equal(parsed.table, 'hist_players');
  assert.equal(parsed.columns.length, 7);
  assert.equal(
    parsed.valuesTuple,
    `('id1', 'O''Brien, J (Jr); Test', 'o brien j jr test', NULL, 'ODI,T20I', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z')`
  );
  assert.match(parsed.upsertClause, /^ON CONFLICT\(cricsheet_id\) DO UPDATE SET /);
});

test('parseInsertStatement rejects disallowed tables, dangerous keywords, multi-statements, and arity mismatch', () => {
  // Disallowed table (e.g., live DB table)
  assert.throws(() =>
    parseInsertStatement(
      `INSERT INTO users (id, email) VALUES ('u1', 'a@b.com');`
    )
  );
  // Dangerous statements
  assert.throws(() => parseInsertStatement(`DROP TABLE hist_players;`));
  assert.throws(() => parseInsertStatement(`DELETE FROM hist_players WHERE 1=1;`));
  assert.throws(() =>
    parseInsertStatement(
      `INSERT INTO hist_players (cricsheet_id, name) VALUES ('1', 'a'); DROP TABLE hist_players;`
    )
  );
  assert.throws(() => parseInsertStatement(`ATTACH DATABASE 'x.db' AS x;`));
  // Missing semicolon
  assert.throws(() =>
    parseInsertStatement(`INSERT INTO hist_players (cricsheet_id, name) VALUES ('1', 'a')`)
  );
  // Column/value count mismatch
  assert.throws(() =>
    parseInsertStatement(
      `INSERT INTO hist_players (cricsheet_id, name, normalized_name) VALUES ('1', 'a');`
    )
  );
});

test('buildBatchedSql respects row & byte limits, groups in FK order, is deterministic, and never touches source', async () => {
  const dir = makeTempDir('kb-batch-test-');
  try {
    const src = path.join(dir, 'source.sql');
    const out1 = path.join(dir, 'out1');
    const out2 = path.join(dir, 'out2');

    // Intentionally write players AFTER records in source to verify FK-ordered output
    const lines = [
      '-- Dataset: cricsheet-historical (test-v1)',
      'PRAGMA foreign_keys = ON;',
      `INSERT INTO hist_metadata (dataset_name, license, attribution, coverage_from, coverage_to, imported_at, dataset_version, source_details) VALUES ('cricsheet-historical', 'ODC-By 1.0', 'Cricsheet', '2024-01-01', '2024-12-31', '2026-12-28T00:00:00.000Z', 'test-v1', '{"ok":true}') ON CONFLICT(dataset_name) DO UPDATE SET license = excluded.license;`,
      `INSERT INTO hist_competition_records (competition, gender, metric, rank, player_id, value, season_year, updated_at) VALUES ('IPL', 'male', 'runs', 1, 'p1', 100, NULL, '2026-12-28T00:00:00.000Z') ON CONFLICT(competition, gender, metric, rank) DO UPDATE SET player_id = excluded.player_id, value = excluded.value;`,
    ];
    for (let i = 1; i <= 7; i += 1) {
      lines.push(
        `INSERT INTO hist_players (cricsheet_id, name, normalized_name, country, formats, created_at, updated_at) VALUES ('p${i}', 'Player ''${i}'' ${'X'.repeat(80)}', 'player ${i}', ${i % 2 === 0 ? 'NULL' : `'India'`}, 'T20I', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z') ON CONFLICT(cricsheet_id) DO UPDATE SET name = excluded.name, country = COALESCE(excluded.country, hist_players.country);`
      );
    }
    const srcContent = lines.join('\n') + '\n';
    fs.writeFileSync(src, srcContent, 'utf8');

    const opts = { maxStatementBytes: 900, maxRowsPerStatement: 3, maxRowsPerBatch: 3 };
    const m1 = await buildBatchedSql(src, out1, opts);
    const m2 = await buildBatchedSql(src, out2, opts);

    // Source completely untouched
    assert.equal(fs.readFileSync(src, 'utf8'), srcContent);
    // Deterministic manifests & batch files
    assert.deepEqual(m1.batches, m2.batches);
    for (const b of m1.batches) {
      assert.equal(
        fs.readFileSync(path.join(out1, b.filename), 'utf8'),
        fs.readFileSync(path.join(out2, b.filename), 'utf8')
      );
      assert.ok(b.maxStatementBytes <= 900);
      assert.ok(b.maxStatementBytes <= D1_DOCUMENTED_MAX_STATEMENT_BYTES);
    }

    // Strict FK dependency ordering: hist_players before hist_competition_records
    const firstRecordIdx = m1.batches.findIndex((b) => b.table === 'hist_competition_records');
    const lastPlayerIdx = m1.batches.map((b) => b.table).lastIndexOf('hist_players');
    assert.ok(lastPlayerIdx >= 0 && firstRecordIdx > lastPlayerIdx);
    assert.equal(m1.batches.at(-1).table, 'hist_metadata');
    assert.equal(m1.totalRows, 9);
    // hist_players (7 rows / 3 per batch = 3 batches) + records (1) + metadata (1) = 5 batches
    assert.equal(m1.totalBatches, 5);

    // Interruption, failure, corruption detection, resume & idempotency
    const db = new DatabaseSync(':memory:');
    db.exec(fs.readFileSync(HIST_MIGRATION, 'utf8'));
    const statePath = path.join(dir, 'resume-state.json');

    // 1. Stop after batch 2 -> incomplete
    const r1 = await runLocalBatchesWithResume({ db, batchDir: out1, statePath, stopAfterBatch: 2 });
    assert.equal(r1.complete, false);
    assert.equal(r1.interrupted, true);
    assert.equal(r1.completedCount, 2);
    assert.equal(r1.remainingBatches.length, 3);

    // 2. Simulated failure on batch 3 -> not marked complete
    await assert.rejects(() =>
      runLocalBatchesWithResume({ db, batchDir: out1, statePath, failOnBatch: 3 })
    );
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(Object.keys(saved.completed).length, 2);

    // 3. Corrupted batch detected by checksum
    const b3File = path.join(out1, m1.batches[2].filename);
    const b3Orig = fs.readFileSync(b3File, 'utf8');
    fs.writeFileSync(b3File, b3Orig + '-- tampered\n', 'utf8');
    const badCheck = await verifyManifestAndBatches(out1);
    assert.equal(badCheck.ok, false);
    await assert.rejects(() => runLocalBatchesWithResume({ db, batchDir: out1, statePath }));
    // Restore original batch 3
    fs.writeFileSync(b3File, b3Orig, 'utf8');

    // 4. Missing batch detected
    fs.unlinkSync(b3File);
    const missCheck = await verifyManifestAndBatches(out1);
    assert.equal(missCheck.ok, false);
    fs.writeFileSync(b3File, b3Orig, 'utf8');

    // 5. Resume completes cleanly from batch 3
    const r2 = await runLocalBatchesWithResume({ db, batchDir: out1, statePath });
    assert.equal(r2.complete, true);
    assert.deepEqual(r2.skipped, [m1.batches[0].filename, m1.batches[1].filename]);
    assert.equal(r2.executed.length, 3);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_players').get().c, 7);
    assert.equal(db.prepare('SELECT name, country FROM hist_players WHERE cricsheet_id = ?').get('p1').name.includes("Player '1'"), true);
    assert.equal(db.prepare('SELECT country FROM hist_players WHERE cricsheet_id = ?').get('p2').country, null);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

    // 6. Re-running when complete skips everything cleanly
    const r3 = await runLocalBatchesWithResume({ db, batchDir: out1, statePath });
    assert.equal(r3.complete, true);
    assert.equal(r3.executed.length, 0);
    assert.equal(r3.skipped.length, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
