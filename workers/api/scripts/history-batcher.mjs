#!/usr/bin/env node
/**
 * Krikbuzz Live — Phase 3 Local SQL-Aware Batching & Resume Utility
 *
 * Pure Node.js (>=22), zero external dependencies, zero network/Cloudflare access.
 * Converts single-row deterministic Cricsheet historical SQL INSERT...ON CONFLICT
 * statements into safe, size-bounded multi-row batch files targeting ONLY the five
 * `hist_*` tables, plus checksummed `manifest.json` and atomic resume helpers.
 *
 * Usage:
 *   node workers/api/scripts/history-batcher.mjs \
 *     --input "C:\Users\Mohasin khan\cricsheet-data\output\history-seed-v2.sql" \
 *     --out-dir "C:\Users\Mohasin khan\cricsheet-data\output\phase3-batches" \
 *     [--dataset-version 2026-12-28-t20i-fix] \
 *     [--max-stmt-bytes 65536] \
 *     [--max-rows-per-stmt 50] \
 *     [--max-rows-per-batch 2000]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

export const ALLOWED_TABLES = new Set([
  'hist_players',
  'hist_career_stats',
  'hist_season_stats',
  'hist_competition_records',
  'hist_metadata',
]);

export const EXECUTION_ORDER = [
  'hist_players',
  'hist_career_stats',
  'hist_season_stats',
  'hist_competition_records',
  'hist_metadata',
];

export const TABLE_DEPENDENCIES = {
  hist_players: [],
  hist_career_stats: ['hist_players'],
  hist_season_stats: ['hist_players'],
  hist_competition_records: ['hist_players'],
  hist_metadata: [],
};

// Conservative defaults strictly below Cloudflare D1's documented 100,000-byte statement limit.
export const D1_DOCUMENTED_MAX_STATEMENT_BYTES = 100_000;
export const DEFAULT_MAX_STATEMENT_BYTES = 65_536; // 64 KiB
export const DEFAULT_MAX_ROWS_PER_STATEMENT = 50;
export const DEFAULT_MAX_ROWS_PER_BATCH = 2_000;

const DANGEROUS_KEYWORD_RE = /\b(DROP|DELETE|ALTER|ATTACH|DETACH|CREATE|REPLACE|TRUNCATE|VACUUM|REINDEX|ANALYZE|GRANT|REVOKE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Splits a SQL VALUES tuple string into top-level comma-separated expressions,
 * respecting single-quoted string literals (with '' escaping) and nested parens.
 */
function splitSqlTuple(tupleBody) {
  const items = [];
  let cur = '';
  let inSingle = false;
  let depth = 0;

  for (let i = 0; i < tupleBody.length; i += 1) {
    const ch = tupleBody[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'") {
        if (tupleBody[i + 1] === "'") {
          cur += "'";
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === '(') {
      depth += 1;
      cur += ch;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) {
        throw new Error('Unbalanced closing parenthesis inside VALUES tuple');
      }
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      items.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }

  if (inSingle) throw new Error('Unterminated single-quoted string inside VALUES tuple');
  if (depth !== 0) throw new Error('Unbalanced opening parenthesis inside VALUES tuple');
  const last = cur.trim();
  if (last.length > 0) items.push(last);
  return items;
}

/**
 * Strips single-quoted SQL literals for keyword/semicolon safety inspection.
 */
export function stripSqlStrings(sql) {
  let out = '';
  let inSingle = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (inSingle) {
      if (ch === "'") {
        if (sql[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
          out += "''";
        }
      }
    } else if (ch === "'") {
      inSingle = true;
    } else {
      out += ch;
    }
  }
  if (inSingle) throw new Error('Unterminated single-quoted string literal');
  return out;
}

/**
 * SQL-aware parser for a single-row deterministic INSERT ... VALUES (...) [ON CONFLICT ...];
 * Strictly allows ONLY the 5 `hist_*` tables and rejects multi-statement/dangerous SQL.
 */
export function parseInsertStatement(rawLine, lineNumber = 0) {
  const line = String(rawLine ?? '').trim();
  const ctx = lineNumber > 0 ? ` (line ${lineNumber})` : '';

  if (!line.endsWith(';')) {
    throw new Error(`Statement must end with semicolon${ctx}`);
  }

  const stripped = stripSqlStrings(line);
  const semiCount = (stripped.match(/;/g) ?? []).length;
  if (semiCount !== 1) {
    throw new Error(`Multiple or misplaced semicolons detected${ctx}`);
  }

  if (DANGEROUS_KEYWORD_RE.test(stripped)) {
    throw new Error(`Disallowed SQL keyword detected${ctx}: ${stripped.slice(0, 120)}`);
  }

  // Extract: INSERT INTO <table> (<columns>) VALUES (<values>) [ON CONFLICT ...];
  const headerMatch = line.match(/^INSERT\s+INTO\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]+)\)\s+VALUES\s*\(/i);
  if (!headerMatch) {
    throw new Error(`Unsupported SQL statement syntax${ctx}: ${line.slice(0, 140)}`);
  }

  const table = headerMatch[1];
  if (!ALLOWED_TABLES.has(table)) {
    throw new Error(`Disallowed target table '${table}'${ctx}. Only the 5 hist_* tables are permitted.`);
  }

  const columnsRaw = headerMatch[2].trim();
  const columns = columnsRaw.split(',').map((c) => c.trim()).filter(Boolean);
  if (columns.length === 0) {
    throw new Error(`Empty column list${ctx}`);
  }

  // Find matching closing paren for VALUES ( ... ) using quote-aware scan
  const bodyStart = headerMatch[0].length;
  let inSingle = false;
  let depth = 1;
  let bodyEnd = -1;

  for (let i = bodyStart; i < line.length; i += 1) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        bodyEnd = i;
        break;
      }
    }
  }

  if (inSingle) throw new Error(`Unterminated string literal in VALUES${ctx}`);
  if (bodyEnd < 0) throw new Error(`Unbalanced parentheses in VALUES${ctx}`);

  const valuesBody = line.slice(bodyStart, bodyEnd);
  const values = splitSqlTuple(valuesBody);
  if (values.length !== columns.length) {
    throw new Error(
      `Column/value count mismatch for '${table}'${ctx}: expected ${columns.length}, got ${values.length}`
    );
  }

  // Remainder after closing paren (excluding final semicolon) is optional ON CONFLICT clause
  const tail = line.slice(bodyEnd + 1, -1).trim();
  if (tail.length > 0 && !/^ON\s+CONFLICT\b/i.test(tail)) {
    throw new Error(`Unsupported trailing clause after VALUES${ctx}: ${tail.slice(0, 120)}`);
  }

  // Reject bare UPDATE statements outside ON CONFLICT ... DO UPDATE
  if (/\bUPDATE\b/i.test(stripSqlStrings(tail)) && !/^ON\s+CONFLICT\s*\([^)]+\)\s+DO\s+UPDATE\s+SET\s+/i.test(tail)) {
    throw new Error(`Unsupported UPDATE clause${ctx}`);
  }

  return {
    table,
    columnsRaw,
    columns,
    valuesTuple: `(${valuesBody})`,
    upsertClause: tail,
  };
}

function buildMultiRowStatement(table, columnsRaw, tuples, upsertClause) {
  const prefix = `INSERT INTO ${table} (${columnsRaw}) VALUES `;
  const suffix = upsertClause ? ` ${upsertClause};` : ';';
  return `${prefix}${tuples.join(', ')}${suffix}`;
}

/**
 * Generates deterministic sequential SQL batch files grouped by table in FK order,
 * plus `manifest.json` with SHA-256 checksums, sizes, row counts, and dependencies.
 */
export async function buildBatchedSql(sourcePath, outDir, options = {}) {
  const maxStatementBytes = Number(options.maxStatementBytes ?? DEFAULT_MAX_STATEMENT_BYTES);
  const maxRowsPerStatement = Number(options.maxRowsPerStatement ?? DEFAULT_MAX_ROWS_PER_STATEMENT);
  const maxRowsPerBatch = Number(options.maxRowsPerBatch ?? DEFAULT_MAX_ROWS_PER_BATCH);

  if (!Number.isInteger(maxStatementBytes) || maxStatementBytes < 512 || maxStatementBytes > D1_DOCUMENTED_MAX_STATEMENT_BYTES) {
    throw new Error(`maxStatementBytes must be between 512 and ${D1_DOCUMENTED_MAX_STATEMENT_BYTES}`);
  }
  if (!Number.isInteger(maxRowsPerStatement) || maxRowsPerStatement < 1 || maxRowsPerStatement > 500) {
    throw new Error('maxRowsPerStatement must be between 1 and 500');
  }
  if (!Number.isInteger(maxRowsPerBatch) || maxRowsPerBatch < 1) {
    throw new Error('maxRowsPerBatch must be >= 1');
  }

  const resolvedSource = path.resolve(sourcePath);
  const resolvedOut = path.resolve(outDir);

  // Never allow overwriting the source SQL file
  if (resolvedOut === resolvedSource || path.resolve(resolvedOut, 'manifest.json') === resolvedSource) {
    throw new Error('Output directory must not overwrite the source SQL file');
  }

  const sourceStat = fs.statSync(resolvedSource);
  const sourceSha256 = await sha256File(resolvedSource);

  // Collect parsed rows per table & assert single consistent template per table
  const rowsByTable = new Map(EXECUTION_ORDER.map((t) => [t, []]));
  const templateByTable = new Map();
  let detectedDatasetVersion = options.datasetVersion || null;
  let lineNumber = 0;

  const rl = readline.createInterface({
    input: fs.createReadStream(resolvedSource, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const rawLine of rl) {
    lineNumber += 1;
    const line = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, '').trim() : rawLine.trim();
    if (!line) continue;
    if (line.startsWith('--')) {
      if (!detectedDatasetVersion) {
        const vm = line.match(/^--\s*Dataset:\s*[^(]+\(([^)]+)\)/i);
        if (vm) detectedDatasetVersion = vm[1].trim();
      }
      continue;
    }
    if (/^PRAGMA\s+foreign_keys\s*=\s*ON\s*;$/i.test(line)) {
      continue;
    }

    const parsed = parseInsertStatement(line, lineNumber);
    const sig = `${parsed.columnsRaw}|${parsed.upsertClause}`;
    const existing = templateByTable.get(parsed.table);
    if (!existing) {
      templateByTable.set(parsed.table, {
        columnsRaw: parsed.columnsRaw,
        upsertClause: parsed.upsertClause,
        sig,
      });
    } else if (existing.sig !== sig) {
      throw new Error(
        `Inconsistent column/upsert template for '${parsed.table}' at line ${lineNumber}`
      );
    }

    // Ensure even a single-row statement obeys maxStatementBytes
    const singleStmt = buildMultiRowStatement(
      parsed.table,
      parsed.columnsRaw,
      [parsed.valuesTuple],
      parsed.upsertClause
    );
    const singleBytes = Buffer.byteLength(singleStmt, 'utf8');
    if (singleBytes > maxStatementBytes) {
      throw new Error(
        `Single row for '${parsed.table}' at line ${lineNumber} exceeds maxStatementBytes (${singleBytes} > ${maxStatementBytes})`
      );
    }

    rowsByTable.get(parsed.table).push(parsed.valuesTuple);
  }

  // Write deterministic sequential batch files cleanly
  fs.mkdirSync(resolvedOut, { recursive: true });
  for (const entry of fs.readdirSync(resolvedOut)) {
    if (/^\d{3}-hist_[a-z_]+-\d{4}\.sql$/.test(entry) || entry === 'manifest.json') {
      fs.unlinkSync(path.join(resolvedOut, entry));
    }
  }

  const datasetVersion = detectedDatasetVersion || 'unknown';
  const batches = [];
  const tableSummaries = {};
  let globalOrder = 0;
  let totalStatements = 0;
  let totalRows = 0;
  let totalBytes = 0;

  for (const table of EXECUTION_ORDER) {
    const tuples = rowsByTable.get(table);
    const tpl = templateByTable.get(table);
    if (!tuples || tuples.length === 0 || !tpl) {
      tableSummaries[table] = {
        rowCount: 0,
        batchCount: 0,
        statementCount: 0,
        bytes: 0,
        maxStatementBytesUsed: 0,
        dependsOn: TABLE_DEPENDENCIES[table],
      };
      continue;
    }

    const prefixBytes = Buffer.byteLength(`INSERT INTO ${table} (${tpl.columnsRaw}) VALUES `, 'utf8');
    const suffixBytes = Buffer.byteLength(tpl.upsertClause ? ` ${tpl.upsertClause};` : ';', 'utf8');

    let tableBatchIndex = 0;
    let tableStatements = 0;
    let tableBytes = 0;
    let tableMaxStmtBytes = 0;

    for (let offset = 0; offset < tuples.length; offset += maxRowsPerBatch) {
      const slice = tuples.slice(offset, offset + maxRowsPerBatch);
      const statements = [];
      let curTuples = [];
      let curBytes = prefixBytes + suffixBytes;
      let batchMaxStmtBytes = 0;

      const flush = () => {
        if (curTuples.length === 0) return;
        const stmt = buildMultiRowStatement(table, tpl.columnsRaw, curTuples, tpl.upsertClause);
        const stmtBytes = Buffer.byteLength(stmt, 'utf8');
        if (stmtBytes > maxStatementBytes) {
          throw new Error(`Internal guard: generated statement (${stmtBytes} B) exceeded ${maxStatementBytes} B`);
        }
        statements.push(stmt);
        if (stmtBytes > batchMaxStmtBytes) batchMaxStmtBytes = stmtBytes;
        curTuples = [];
        curBytes = prefixBytes + suffixBytes;
      };

      for (const tuple of slice) {
        const tupleBytes = Buffer.byteLength(tuple, 'utf8');
        const sepBytes = curTuples.length > 0 ? 2 : 0; // ", "
        if (
          curTuples.length > 0 &&
          (curTuples.length >= maxRowsPerStatement || curBytes + sepBytes + tupleBytes > maxStatementBytes)
        ) {
          flush();
        }
        curTuples.push(tuple);
        curBytes += (curTuples.length > 1 ? 2 : 0) + tupleBytes;
      }
      flush();

      globalOrder += 1;
      tableBatchIndex += 1;
      const filename = `${String(globalOrder).padStart(3, '0')}-${table}-${String(tableBatchIndex).padStart(4, '0')}.sql`;
      const header = [
        `-- Krikbuzz Live Phase 3 Historical Batch ${globalOrder}: ${table} (part ${tableBatchIndex})`,
        `-- Dataset version: ${datasetVersion}`,
        `-- Rows: ${slice.length} | Statements: ${statements.length} | Max stmt bytes: ${batchMaxStmtBytes}`,
        `-- Dependencies: ${TABLE_DEPENDENCIES[table].length ? TABLE_DEPENDENCIES[table].join(', ') : 'none'}`,
        'PRAGMA foreign_keys = ON;',
        '',
      ];
      const content = `${header.join('\n')}${statements.join('\n')}\n`;
      const buf = Buffer.from(content, 'utf8');
      const fullPath = path.join(resolvedOut, filename);
      fs.writeFileSync(fullPath, buf);

      const sha256 = sha256Buffer(buf);
      batches.push({
        order: globalOrder,
        filename,
        table,
        dependsOn: TABLE_DEPENDENCIES[table],
        rowCount: slice.length,
        statementCount: statements.length,
        bytes: buf.length,
        maxStatementBytes: batchMaxStmtBytes,
        sha256,
      });

      tableStatements += statements.length;
      tableBytes += buf.length;
      if (batchMaxStmtBytes > tableMaxStmtBytes) tableMaxStmtBytes = batchMaxStmtBytes;
      totalStatements += statements.length;
      totalRows += slice.length;
      totalBytes += buf.length;
    }

    tableSummaries[table] = {
      rowCount: tuples.length,
      batchCount: tableBatchIndex,
      statementCount: tableStatements,
      bytes: tableBytes,
      maxStatementBytesUsed: tableMaxStmtBytes,
      dependsOn: TABLE_DEPENDENCIES[table],
    };
  }

  const manifest = {
    schemaVersion: 1,
    datasetVersion,
    sourceFile: resolvedSource,
    sourceBytes: sourceStat.size,
    sourceSha256,
    limits: {
      d1DocumentedMaxStatementBytes: D1_DOCUMENTED_MAX_STATEMENT_BYTES,
      maxStatementBytes,
      maxRowsPerStatement,
      maxRowsPerBatch,
    },
    executionOrder: EXECUTION_ORDER,
    tableDependencies: TABLE_DEPENDENCIES,
    tables: tableSummaries,
    totalBatches: batches.length,
    totalRows,
    totalStatements,
    totalBytes,
    validationStatus: 'generated',
    batches,
  };

  const manifestPath = path.join(resolvedOut, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/**
 * Verifies manifest integrity and checks every batch file exists with matching size & SHA-256.
 */
export async function verifyManifestAndBatches(batchDir) {
  const resolvedDir = path.resolve(batchDir);
  const manifestPath = path.join(resolvedDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${resolvedDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const errors = [];
  let sumRows = 0;

  for (const b of manifest.batches ?? []) {
    if (!ALLOWED_TABLES.has(b.table)) {
      errors.push({ filename: b.filename, error: `Disallowed table '${b.table}' in manifest` });
      continue;
    }
    const p = path.join(resolvedDir, b.filename);
    if (!fs.existsSync(p)) {
      errors.push({ filename: b.filename, error: 'Missing batch file' });
      continue;
    }
    const stat = fs.statSync(p);
    if (stat.size !== b.bytes) {
      errors.push({ filename: b.filename, error: `Size mismatch: expected ${b.bytes}, got ${stat.size}` });
      continue;
    }
    const actualSha = await sha256File(p);
    if (actualSha !== b.sha256) {
      errors.push({ filename: b.filename, error: `SHA-256 mismatch: expected ${b.sha256}, got ${actualSha}` });
      continue;
    }
    sumRows += b.rowCount;
  }

  if (errors.length === 0 && sumRows !== manifest.totalRows) {
    errors.push({ filename: 'manifest.json', error: `Row count sum mismatch: expected ${manifest.totalRows}, got ${sumRows}` });
  }

  return {
    ok: errors.length === 0,
    manifest,
    errors,
  };
}

export function loadResumeState(statePath, manifest) {
  if (!fs.existsSync(statePath)) {
    return {
      sourceSha256: manifest.sourceSha256,
      datasetVersion: manifest.datasetVersion,
      completed: {}, // filename -> { order, table, rowCount, sha256, completedAt }
    };
  }
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (state.sourceSha256 !== manifest.sourceSha256) {
    throw new Error(
      `Resume state sourceSha256 mismatch (${state.sourceSha256} != ${manifest.sourceSha256})`
    );
  }
  return state;
}

export function saveResumeStateAtomic(statePath, state) {
  const dir = path.dirname(path.resolve(statePath));
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

/**
 * Executes verified SQL batch files against a local `node:sqlite` DatabaseSync handle
 * with checksum validation, per-batch transactions, atomic resume state, and
 * final completeness verification.
 */
export async function runLocalBatchesWithResume({
  db,
  batchDir,
  statePath,
  stopAfterBatch = null,
  failOnBatch = null,
}) {
  const verification = await verifyManifestAndBatches(batchDir);
  if (!verification.ok) {
    const err = new Error(`Batch integrity verification failed: ${JSON.stringify(verification.errors)}`);
    err.details = verification.errors;
    throw err;
  }
  const { manifest } = verification;
  const state = loadResumeState(statePath, manifest);

  const skipped = [];
  const executed = [];
  let interrupted = false;

  for (const batch of manifest.batches) {
    const prev = state.completed[batch.filename];
    if (prev) {
      if (prev.sha256 !== batch.sha256) {
        throw new Error(
          `Completed batch '${batch.filename}' checksum drift detected in resume state (${prev.sha256} != ${batch.sha256})`
        );
      }
      skipped.push(batch.filename);
      continue;
    }

    if (failOnBatch !== null && batch.order === failOnBatch) {
      throw new Error(`Simulated failure on batch #${batch.order} (${batch.filename})`);
    }

    const sql = fs.readFileSync(path.join(path.resolve(batchDir), batch.filename), 'utf8');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('BEGIN TRANSACTION;');
    try {
      db.exec(sql);
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {}
      throw err;
    }

    state.completed[batch.filename] = {
      order: batch.order,
      table: batch.table,
      rowCount: batch.rowCount,
      sha256: batch.sha256,
      completedAt: new Date().toISOString(),
    };
    saveResumeStateAtomic(statePath, state);
    executed.push(batch.filename);

    if (stopAfterBatch !== null && batch.order === stopAfterBatch) {
      interrupted = true;
      break;
    }
  }

  const completedCount = manifest.batches.filter((b) => state.completed[b.filename]?.sha256 === b.sha256).length;
  const complete = completedCount === manifest.totalBatches;

  return {
    complete,
    interrupted,
    completedCount,
    totalBatches: manifest.totalBatches,
    executed,
    skipped,
    remainingBatches: manifest.batches
      .filter((b) => !state.completed[b.filename])
      .map((b) => b.filename),
  };
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

async function runCli() {
  const inputPath = getArg('--input');
  const outDir = getArg('--out-dir');
  if (!inputPath || !outDir) {
    console.error(
      'Usage: node workers/api/scripts/history-batcher.mjs --input <history-seed.sql> --out-dir <dir> [--dataset-version <ver>] [--max-stmt-bytes 65536] [--max-rows-per-stmt 50] [--max-rows-per-batch 2000]'
    );
    process.exit(1);
  }

  const manifest = await buildBatchedSql(inputPath, outDir, {
    datasetVersion: getArg('--dataset-version') || undefined,
    maxStatementBytes: getArg('--max-stmt-bytes') ? Number(getArg('--max-stmt-bytes')) : undefined,
    maxRowsPerStatement: getArg('--max-rows-per-stmt') ? Number(getArg('--max-rows-per-stmt')) : undefined,
    maxRowsPerBatch: getArg('--max-rows-per-batch') ? Number(getArg('--max-rows-per-batch')) : undefined,
  });

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        datasetVersion: manifest.datasetVersion,
        sourceBytes: manifest.sourceBytes,
        sourceSha256: manifest.sourceSha256,
        totalBatches: manifest.totalBatches,
        totalRows: manifest.totalRows,
        totalStatements: manifest.totalStatements,
        totalBytes: manifest.totalBytes,
        compressionPct: Number((((manifest.sourceBytes - manifest.totalBytes) / manifest.sourceBytes) * 100).toFixed(2)),
        limits: manifest.limits,
        tables: manifest.tables,
      },
      null,
      2
    )
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
