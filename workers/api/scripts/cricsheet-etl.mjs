#!/usr/bin/env node
/**
 * Krikbuzz Live — Offline Cricsheet JSON -> Historical D1 SQL ETL
 *
 * Pure Node.js (>=22), zero external dependencies, zero network/credential access.
 * Produces deterministic, idempotent SQL targeting ONLY `krikbuzz-history-db`.
 *
 * Usage:
 *   node workers/api/scripts/cricsheet-etl.mjs \
 *     --input ./cricsheet-json-dir \
 *     --people ./people.csv \
 *     --out ./out/history-seed.sql \
 *     --dataset-version 2026-12-28 \
 *     [--top-n 25] \
 *     [--imported-at 2026-12-28T00:00:00.000Z]
 *
 * License / Attribution (Cricsheet):
 *   ODC-By 1.0 — Data provided by Cricsheet (https://cricsheet.org/).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const NON_BOWLER_WICKET_KINDS = new Set([
  'run out',
  'retired hurt',
  'retired out',
  'obstructing the field',
  'handled the ball',
  'timed out',
  'hit the ball twice',
]);

export const NON_DISMISSAL_KINDS = new Set(['retired hurt', 'retired not out']);

export const RECORD_METRICS = [
  'runs',
  'wickets',
  'hundreds',
  'fifties',
  'sixes',
  'fours',
  'high_score',
  'five_fers',
];

export const CRICSHEET_LICENSE = 'ODC-By 1.0';
export const CRICSHEET_ATTRIBUTION =
  'Historical cricket match data provided by Cricsheet (https://cricsheet.org/) under the Open Data Commons Attribution License (ODC-By 1.0).';

export function normalizePlayerName(raw) {
  return String(raw ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function sqlEsc(val) {
  if (val === null || val === undefined) return 'NULL';
  return `'${String(val).replace(/'/g, "''")}'`;
}

function sqlInt(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'NULL';
  return String(Math.trunc(val));
}

function scaleX100(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null;
  }
  return Math.round((numerator * 100) / denominator);
}

/**
 * Simple RFC-4180 CSV line parser supporting quoted fields with commas/quotes.
 */
function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

/**
 * Parses Cricsheet `people.csv` register into a Map<cricsheetId, { id, name, uniqueName }>.
 */
export function parsePeopleCsv(csvText) {
  const map = new Map();
  const clean = String(csvText ?? '').replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return map;

  const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const idIdx = header.indexOf('identifier');
  const nameIdx = header.indexOf('name');
  const uniqueIdx = header.indexOf('unique_name');
  if (idIdx < 0 || nameIdx < 0) return map;

  for (let i = 1; i < lines.length; i += 1) {
    const cols = parseCsvLine(lines[i]);
    const id = (cols[idIdx] ?? '').trim();
    const name = (cols[nameIdx] ?? '').trim();
    const uniqueName = uniqueIdx >= 0 ? (cols[uniqueIdx] ?? '').trim() : '';
    if (!id) continue;
    map.set(id, { id, name: name || uniqueName || id, uniqueName: uniqueName || name || id });
  }
  return map;
}

/**
 * Classifies a Cricsheet match's format, competitionScope, and competition label.
 * Strictly separates 'INTL', 'IPL', 'DOMESTIC_T20', and 'OTHER'.
 */
export function classifyCricsheetMatch(info) {
  const matchType = String(info?.match_type ?? '').trim().toUpperCase();
  const teamType = String(info?.team_type ?? '').trim().toLowerCase();
  const eventName = String(info?.event?.name ?? '').trim();
  const genderRaw = String(info?.gender ?? 'male').trim().toLowerCase();
  const gender = genderRaw === 'female' ? 'female' : 'male';

  let format = 'Other';
  if (matchType === 'TEST') format = 'Test';
  else if (matchType === 'ODI') format = 'ODI';
  else if (matchType === 'T20I' || matchType === 'IT20') format = 'T20I';
  else if (matchType === 'T20') format = 'T20';
  else if (matchType === 'ODM') format = 'ODM';
  else if (matchType === 'MDM') format = 'MDM';
  else if (matchType === 'LISTA' || matchType === 'LIST A') format = 'ListA';
  else if (matchType === 'FC') format = 'FC';

  const isIpl = /^indian premier league$/i.test(eventName) || /\bipl\b/i.test(eventName);
  // Cricsheet encodes most modern T20Is as match_type="T20" with team_type="international"
  // and older ones as match_type="IT20". Unify non-IPL international T20s into T20I.
  if (!isIpl && format === 'T20' && teamType === 'international') {
    format = 'T20I';
  }
  const isIntl =
    teamType === 'international' ||
    format === 'Test' ||
    format === 'ODI' ||
    format === 'T20I';

  let competitionScope = 'OTHER';
  let competition = format;

  if (isIpl) {
    competitionScope = 'IPL';
    competition = 'IPL';
    format = 'T20';
  } else if (isIntl) {
    competitionScope = 'INTL';
    competition = `INTL_${format}`;
  } else if (format === 'T20') {
    competitionScope = 'DOMESTIC_T20';
    competition = eventName ? normalizeCompetitionKey(eventName) : 'DOMESTIC_T20';
  } else {
    competitionScope = 'OTHER';
    competition = eventName ? normalizeCompetitionKey(eventName) : format;
  }

  return { format, competitionScope, competition, gender };
}

function normalizeCompetitionKey(name) {
  return String(name)
    .trim()
    .replace(/\s+\d{4}(?:\/\d{2,4}|-\d{2,4})?$/, '')
    .trim();
}

function createEmptyStatBucket() {
  return {
    matches: 0,
    innings: 0,
    notOuts: 0,
    dismissals: 0,
    runs: 0,
    ballsFaced: 0,
    highScore: 0,
    highScoreNotOut: false,
    hundreds: 0,
    fifties: 0,
    fours: 0,
    sixes: 0,
    ducks: 0,
    bowlInnings: 0,
    legalBalls: 0,
    runsConceded: 0,
    wickets: 0,
    fourFers: 0,
    fiveFers: 0,
    bestBowlingWkts: 0,
    bestBowlingRuns: 0,
  };
}

function computeDerivedRates(b) {
  return {
    ...b,
    battingAvgX100: b.dismissals > 0 ? scaleX100(b.runs, b.dismissals) : null,
    strikeRateX100: b.ballsFaced > 0 ? scaleX100(b.runs * 100, b.ballsFaced) : null,
    bowlingAvgX100: b.wickets > 0 ? scaleX100(b.runsConceded, b.wickets) : null,
    economyX100: b.legalBalls > 0 ? scaleX100(b.runsConceded * 6, b.legalBalls) : null,
    bowlingSrX100: b.wickets > 0 ? scaleX100(b.legalBalls, b.wickets) : null,
  };
}

function resolvePlayerIdentity(name, registryPeople, peopleCsvMap, teamByName) {
  const cleanName = String(name ?? '').trim();
  const regId = registryPeople?.[cleanName];
  if (regId) {
    const csvEntry = peopleCsvMap.get(regId);
    return {
      id: regId,
      name: csvEntry?.name || cleanName,
      normalizedName: normalizePlayerName(csvEntry?.name || cleanName),
      country: teamByName.get(cleanName) ?? null,
    };
  }
  // Fallback deterministic ID when canonical register ID is missing
  const fallbackHash = crypto
    .createHash('sha1')
    .update(`name:${normalizePlayerName(cleanName)}`)
    .digest('hex')
    .slice(0, 12);
  return {
    id: `anon-${fallbackHash}`,
    name: cleanName || 'Unknown Player',
    normalizedName: normalizePlayerName(cleanName || 'unknown'),
    country: teamByName.get(cleanName) ?? null,
  };
}

function validateMatchRecord(match) {
  if (!match || typeof match !== 'object') return 'Root JSON is not an object';
  if (!match.info || typeof match.info !== 'object') return 'Missing info object';
  if (!Array.isArray(match.info.dates) || match.info.dates.length === 0) return 'Missing info.dates';
  const firstDate = String(match.info.dates[0]).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(firstDate)) return `Invalid info.dates[0]: ${firstDate}`;
  if (!Array.isArray(match.innings) || match.innings.length === 0) return 'Missing innings array';
  if (!match.info.match_type) return 'Missing info.match_type';
  return null;
}

function updateHighScore(bucket, runs, isNotOut) {
  if (runs > bucket.highScore || (runs === bucket.highScore && isNotOut && !bucket.highScoreNotOut && bucket.innings > 0)) {
    bucket.highScore = runs;
    bucket.highScoreNotOut = isNotOut;
  }
}

function updateBestBowling(bucket, wkts, runsConceded) {
  if (wkts <= 0) return;
  if (
    wkts > bucket.bestBowlingWkts ||
    (wkts === bucket.bestBowlingWkts && (bucket.bestBowlingRuns === 0 && bucket.wickets === wkts ? true : runsConceded < bucket.bestBowlingRuns))
  ) {
    bucket.bestBowlingWkts = wkts;
    bucket.bestBowlingRuns = runsConceded;
  }
}

/**
 * Pure aggregator over an array of `{ matchId, data }` Cricsheet JSON records.
 * Deduplicates matches by `matchId` (and content hash if matchId omitted).
 */
export function aggregateMatches(records, options = {}) {
  const peopleCsvMap = options.peopleMap instanceof Map ? options.peopleMap : new Map();
  const topN = Number.isInteger(options.topN) && options.topN > 0 ? options.topN : 25;
  const datasetVersion = String(options.datasetVersion || 'local-dev');
  const importedAt = String(options.importedAt || new Date().toISOString());

  const players = new Map(); // id -> { id, name, normalizedName, country, formats: Set }
  const career = new Map();  // key -> { playerId, format, competitionScope, gender, ...bucket }
  const season = new Map();  // key -> { playerId, seasonYear, format, competition, gender, ...bucket }
  const seenMatches = new Set();

  let matchesProcessed = 0;
  let duplicatesSkipped = 0;
  const skipped = [];
  let coverageFrom = null;
  let coverageTo = null;
  const scopeCounts = {};
  const genderCounts = {};

  // Sort deterministically by matchId before aggregation
  const sorted = [...records].sort((a, b) => String(a.matchId ?? '').localeCompare(String(b.matchId ?? '')));

  for (const item of sorted) {
    const matchId =
      item?.matchId && String(item.matchId).trim()
        ? String(item.matchId).trim()
        : crypto.createHash('sha1').update(JSON.stringify(item?.data ?? {})).digest('hex').slice(0, 16);

    if (seenMatches.has(matchId)) {
      duplicatesSkipped += 1;
      continue;
    }

    const err = validateMatchRecord(item?.data);
    if (err) {
      skipped.push({ matchId, reason: err });
      continue;
    }
    seenMatches.add(matchId);

    const data = item.data;
    const info = data.info;
    const matchDate = String(info.dates[0]).trim();
    const seasonYear = Number(matchDate.slice(0, 4));
    const { format, competitionScope, competition, gender } = classifyCricsheetMatch(info);
    const registryPeople = info.registry?.people ?? {};

    if (coverageFrom === null || matchDate < coverageFrom) coverageFrom = matchDate;
    if (coverageTo === null || matchDate > coverageTo) coverageTo = matchDate;
    scopeCounts[competitionScope] = (scopeCounts[competitionScope] ?? 0) + 1;
    genderCounts[gender] = (genderCounts[gender] ?? 0) + 1;
    matchesProcessed += 1;

    // Map squad player names to international country ONLY for international matches
    const teamByName = new Map();
    if (competitionScope === 'INTL' && info.players && typeof info.players === 'object') {
      for (const [teamName, squad] of Object.entries(info.players)) {
        if (Array.isArray(squad)) {
          for (const pName of squad) {
            teamByName.set(String(pName).trim(), teamName);
          }
        }
      }
    }

    const ensurePlayer = (rawName) => {
      const resolved = resolvePlayerIdentity(rawName, registryPeople, peopleCsvMap, teamByName);
      let existing = players.get(resolved.id);
      if (!existing) {
        existing = {
          cricsheetId: resolved.id,
          name: resolved.name,
          normalizedName: resolved.normalizedName,
          country: resolved.country,
          formats: new Set(),
        };
        players.set(resolved.id, existing);
      } else if (!existing.country && resolved.country) {
        existing.country = resolved.country;
      }
      existing.formats.add(format);
      return resolved.id;
    };

    const getCareerBucket = (playerId) => {
      const k = `${playerId}|${format}|${competitionScope}|${gender}`;
      let b = career.get(k);
      if (!b) {
        b = { playerId, format, competitionScope, gender, ...createEmptyStatBucket() };
        career.set(k, b);
      }
      return b;
    };

    const getSeasonBucket = (playerId) => {
      const k = `${playerId}|${seasonYear}|${format}|${competition}|${gender}`;
      let b = season.get(k);
      if (!b) {
        b = { playerId, seasonYear, format, competition, gender, ...createEmptyStatBucket() };
        season.set(k, b);
      }
      return b;
    };

    const playersInMatch = new Set();

    // Count squad appearances from info.players when present
    if (info.players && typeof info.players === 'object') {
      for (const squad of Object.values(info.players)) {
        if (Array.isArray(squad)) {
          for (const pName of squad) {
            playersInMatch.add(ensurePlayer(pName));
          }
        }
      }
    }

    for (const inn of data.innings) {
      if (!inn || !Array.isArray(inn.overs)) continue;
      // Skip super overs from career/season official totals per ICC statistical convention
      if (inn.super_over === true) continue;

      const innBatters = new Map(); // playerId -> { runs, balls, fours, sixes, dismissed }
      const innBowlers = new Map(); // playerId -> { legalBalls, runsConceded, wickets }

      const ensureInnBatter = (pid) => {
        playersInMatch.add(pid);
        let st = innBatters.get(pid);
        if (!st) {
          st = { runs: 0, balls: 0, fours: 0, sixes: 0, dismissed: false };
          innBatters.set(pid, st);
        }
        return st;
      };
      const ensureInnBowler = (pid) => {
        playersInMatch.add(pid);
        let st = innBowlers.get(pid);
        if (!st) {
          st = { legalBalls: 0, runsConceded: 0, wickets: 0 };
          innBowlers.set(pid, st);
        }
        return st;
      };

      for (const over of inn.overs) {
        if (!over || !Array.isArray(over.deliveries)) continue;
        for (const d of over.deliveries) {
          if (!d || typeof d !== 'object') continue;
          const extras = d.extras && typeof d.extras === 'object' ? d.extras : {};
          const wides = Number(extras.wides ?? 0);
          const noballs = Number(extras.noballs ?? 0);
          const batterRuns = Number(d.runs?.batter ?? 0);
          const isNonBoundary = d.runs?.non_boundary === true;

          const batterId = ensurePlayer(d.batter);
          const bowlerId = ensurePlayer(d.bowler);
          const bs = ensureInnBatter(batterId);
          const bws = ensureInnBowler(bowlerId);

          // Batting: batter runs exclude byes/legbyes/wides/noballs/penalties
          bs.runs += batterRuns;
          // Balls faced include legal balls + no-balls; exclude wides
          if (wides === 0) bs.balls += 1;
          if (!isNonBoundary && batterRuns === 4) bs.fours += 1;
          if (!isNonBoundary && batterRuns === 6) bs.sixes += 1;

          // Bowling: legal balls exclude wides & no-balls
          if (wides === 0 && noballs === 0) bws.legalBalls += 1;
          // Runs conceded = batter runs + wides + no-balls (excludes byes/legbyes/penalties)
          bws.runsConceded += batterRuns + wides + noballs;

          // Dismissals & bowler wickets
          if (Array.isArray(d.wickets)) {
            for (const w of d.wickets) {
              const kind = String(w?.kind ?? '').trim().toLowerCase();
              const outName = w?.player_out;
              if (outName && !NON_DISMISSAL_KINDS.has(kind)) {
                const outPid = ensurePlayer(outName);
                ensureInnBatter(outPid).dismissed = true;
              }
              if (kind && !NON_BOWLER_WICKET_KINDS.has(kind)) {
                bws.wickets += 1;
              }
            }
          }
        }
      }

      // Fold innings batting totals into career + season
      for (const [pid, st] of innBatters.entries()) {
        for (const bucket of [getCareerBucket(pid), getSeasonBucket(pid)]) {
          const isNotOut = !st.dismissed;
          bucket.innings += 1;
          if (st.dismissed) {
            bucket.dismissals += 1;
            if (st.runs === 0) bucket.ducks += 1;
          } else {
            bucket.notOuts += 1;
          }
          bucket.runs += st.runs;
          bucket.ballsFaced += st.balls;
          bucket.fours += st.fours;
          bucket.sixes += st.sixes;
          if (st.runs >= 100) bucket.hundreds += 1;
          else if (st.runs >= 50) bucket.fifties += 1;
          updateHighScore(bucket, st.runs, isNotOut);
        }
      }

      // Fold innings bowling totals into career + season
      for (const [pid, st] of innBowlers.entries()) {
        for (const bucket of [getCareerBucket(pid), getSeasonBucket(pid)]) {
          bucket.bowlInnings += 1;
          bucket.legalBalls += st.legalBalls;
          bucket.runsConceded += st.runsConceded;
          bucket.wickets += st.wickets;
          if (st.wickets === 4) bucket.fourFers += 1;
          else if (st.wickets >= 5) bucket.fiveFers += 1;
          updateBestBowling(bucket, st.wickets, st.runsConceded);
        }
      }
    }

    // Count match appearance once per player in this match
    for (const pid of playersInMatch) {
      getCareerBucket(pid).matches += 1;
      getSeasonBucket(pid).matches += 1;
    }
  }

  // Finalize deterministic sorted arrays & fixed-point rates
  const playerRows = [...players.values()]
    .sort((a, b) => a.cricsheetId.localeCompare(b.cricsheetId))
    .map((p) => ({
      cricsheetId: p.cricsheetId,
      name: p.name,
      normalizedName: p.normalizedName,
      country: p.country,
      formats: [...p.formats].sort().join(','),
    }));

  const careerRows = [...career.values()]
    .map(computeDerivedRates)
    .sort((a, b) =>
      `${a.playerId}|${a.format}|${a.competitionScope}|${a.gender}`.localeCompare(
        `${b.playerId}|${b.format}|${b.competitionScope}|${b.gender}`
      )
    );

  const seasonRows = [...season.values()]
    .map(computeDerivedRates)
    .sort((a, b) =>
      `${a.seasonYear}|${a.competition}|${a.format}|${a.gender}|${a.playerId}`.localeCompare(
        `${b.seasonYear}|${b.competition}|${b.format}|${b.gender}|${b.playerId}`
      )
    );

  // Build precomputed competition leaderboards (top N per competition/gender/metric)
  const compGroups = new Map(); // `${competition}|${gender}` -> Map<playerId, agg>
  for (const row of seasonRows) {
    const gk = `${row.competition}|${row.gender}`;
    let pMap = compGroups.get(gk);
    if (!pMap) {
      pMap = new Map();
      compGroups.set(gk, pMap);
    }
    let agg = pMap.get(row.playerId);
    if (!agg) {
      agg = {
        playerId: row.playerId,
        runs: 0,
        wickets: 0,
        hundreds: 0,
        fifties: 0,
        sixes: 0,
        fours: 0,
        high_score: 0,
        five_fers: 0,
      };
      pMap.set(row.playerId, agg);
    }
    agg.runs += row.runs;
    agg.wickets += row.wickets;
    agg.hundreds += row.hundreds;
    agg.fifties += row.fifties;
    agg.sixes += row.sixes;
    agg.fours += row.fours;
    if (row.highScore > agg.high_score) agg.high_score = row.highScore;
    agg.five_fers += row.fiveFers;
  }

  const recordRows = [];
  for (const gk of [...compGroups.keys()].sort()) {
    const [competition, gender] = gk.split('|');
    const items = [...compGroups.get(gk).values()];
    for (const metric of RECORD_METRICS) {
      const top = items
        .filter((x) => x[metric] > 0)
        .sort((a, b) => b[metric] - a[metric] || a.playerId.localeCompare(b.playerId))
        .slice(0, topN);
      for (let i = 0; i < top.length; i += 1) {
        recordRows.push({
          competition,
          gender,
          metric,
          rank: i + 1,
          playerId: top[i].playerId,
          value: top[i][metric],
          seasonYear: null,
        });
      }
    }
  }

  const metadata = {
    datasetName: 'cricsheet-historical',
    license: CRICSHEET_LICENSE,
    attribution: CRICSHEET_ATTRIBUTION,
    coverageFrom,
    coverageTo,
    importedAt,
    datasetVersion,
    sourceDetails: {
      matchesProcessed,
      duplicatesSkipped,
      malformedSkipped: skipped.length,
      scopeCounts,
      genderCounts,
      playersCount: playerRows.length,
      careerRowsCount: careerRows.length,
      seasonRowsCount: seasonRows.length,
      recordRowsCount: recordRows.length,
      seasonYearBasis: 'info.dates[0] calendar year (never import timestamp)',
    },
  };

  return {
    playerRows,
    careerRows,
    seasonRows,
    recordRows,
    metadata,
    report: { matchesProcessed, duplicatesSkipped, skipped },
  };
}

/**
 * Generates deterministic, idempotent SQL targeting `krikbuzz-history-db`.
 */
export function generateIdempotentSql(result) {
  const ts = result.metadata.importedAt;
  const lines = [
    '-- Krikbuzz Live Historical Cricket Database Import Artifact',
    `-- Dataset: ${result.metadata.datasetName} (${result.metadata.datasetVersion})`,
    `-- License: ${result.metadata.license}`,
    `-- Attribution: ${result.metadata.attribution}`,
    `-- Coverage: ${result.metadata.coverageFrom ?? 'N/A'} .. ${result.metadata.coverageTo ?? 'N/A'}`,
    'PRAGMA foreign_keys = ON;',
    '',
  ];

  for (const p of result.playerRows) {
    lines.push(
      `INSERT INTO hist_players (cricsheet_id, name, normalized_name, country, formats, created_at, updated_at) VALUES (${sqlEsc(p.cricsheetId)}, ${sqlEsc(p.name)}, ${sqlEsc(p.normalizedName)}, ${sqlEsc(p.country)}, ${sqlEsc(p.formats)}, ${sqlEsc(ts)}, ${sqlEsc(ts)}) ON CONFLICT(cricsheet_id) DO UPDATE SET name = excluded.name, normalized_name = excluded.normalized_name, country = COALESCE(excluded.country, hist_players.country), formats = excluded.formats, updated_at = excluded.updated_at;`
    );
  }
  lines.push('');

  for (const c of result.careerRows) {
    lines.push(
      `INSERT INTO hist_career_stats (player_id, format, competition_scope, gender, matches, innings, not_outs, dismissals, runs, balls_faced, high_score, high_score_not_out, hundreds, fifties, fours, sixes, ducks, batting_avg_x100, strike_rate_x100, bowl_innings, legal_balls, runs_conceded, wickets, four_fers, five_fers, best_bowling_wkts, best_bowling_runs, bowling_avg_x100, economy_x100, bowling_sr_x100, updated_at) VALUES (${sqlEsc(c.playerId)}, ${sqlEsc(c.format)}, ${sqlEsc(c.competitionScope)}, ${sqlEsc(c.gender)}, ${c.matches}, ${c.innings}, ${c.notOuts}, ${c.dismissals}, ${c.runs}, ${c.ballsFaced}, ${c.highScore}, ${c.highScoreNotOut ? 1 : 0}, ${c.hundreds}, ${c.fifties}, ${c.fours}, ${c.sixes}, ${c.ducks}, ${sqlInt(c.battingAvgX100)}, ${sqlInt(c.strikeRateX100)}, ${c.bowlInnings}, ${c.legalBalls}, ${c.runsConceded}, ${c.wickets}, ${c.fourFers}, ${c.fiveFers}, ${c.bestBowlingWkts}, ${c.bestBowlingRuns}, ${sqlInt(c.bowlingAvgX100)}, ${sqlInt(c.economyX100)}, ${sqlInt(c.bowlingSrX100)}, ${sqlEsc(ts)}) ON CONFLICT(player_id, format, competition_scope, gender) DO UPDATE SET matches = excluded.matches, innings = excluded.innings, not_outs = excluded.not_outs, dismissals = excluded.dismissals, runs = excluded.runs, balls_faced = excluded.balls_faced, high_score = excluded.high_score, high_score_not_out = excluded.high_score_not_out, hundreds = excluded.hundreds, fifties = excluded.fifties, fours = excluded.fours, sixes = excluded.sixes, ducks = excluded.ducks, batting_avg_x100 = excluded.batting_avg_x100, strike_rate_x100 = excluded.strike_rate_x100, bowl_innings = excluded.bowl_innings, legal_balls = excluded.legal_balls, runs_conceded = excluded.runs_conceded, wickets = excluded.wickets, four_fers = excluded.four_fers, five_fers = excluded.five_fers, best_bowling_wkts = excluded.best_bowling_wkts, best_bowling_runs = excluded.best_bowling_runs, bowling_avg_x100 = excluded.bowling_avg_x100, economy_x100 = excluded.economy_x100, bowling_sr_x100 = excluded.bowling_sr_x100, updated_at = excluded.updated_at;`
    );
  }
  lines.push('');

  for (const s of result.seasonRows) {
    lines.push(
      `INSERT INTO hist_season_stats (player_id, season_year, format, competition, gender, matches, innings, not_outs, dismissals, runs, balls_faced, high_score, high_score_not_out, hundreds, fifties, fours, sixes, ducks, batting_avg_x100, strike_rate_x100, bowl_innings, legal_balls, runs_conceded, wickets, four_fers, five_fers, best_bowling_wkts, best_bowling_runs, bowling_avg_x100, economy_x100, bowling_sr_x100, updated_at) VALUES (${sqlEsc(s.playerId)}, ${s.seasonYear}, ${sqlEsc(s.format)}, ${sqlEsc(s.competition)}, ${sqlEsc(s.gender)}, ${s.matches}, ${s.innings}, ${s.notOuts}, ${s.dismissals}, ${s.runs}, ${s.ballsFaced}, ${s.highScore}, ${s.highScoreNotOut ? 1 : 0}, ${s.hundreds}, ${s.fifties}, ${s.fours}, ${s.sixes}, ${s.ducks}, ${sqlInt(s.battingAvgX100)}, ${sqlInt(s.strikeRateX100)}, ${s.bowlInnings}, ${s.legalBalls}, ${s.runsConceded}, ${s.wickets}, ${s.fourFers}, ${s.fiveFers}, ${s.bestBowlingWkts}, ${s.bestBowlingRuns}, ${sqlInt(s.bowlingAvgX100)}, ${sqlInt(s.economyX100)}, ${sqlInt(s.bowlingSrX100)}, ${sqlEsc(ts)}) ON CONFLICT(player_id, season_year, format, competition, gender) DO UPDATE SET matches = excluded.matches, innings = excluded.innings, not_outs = excluded.not_outs, dismissals = excluded.dismissals, runs = excluded.runs, balls_faced = excluded.balls_faced, high_score = excluded.high_score, high_score_not_out = excluded.high_score_not_out, hundreds = excluded.hundreds, fifties = excluded.fifties, fours = excluded.fours, sixes = excluded.sixes, ducks = excluded.ducks, batting_avg_x100 = excluded.batting_avg_x100, strike_rate_x100 = excluded.strike_rate_x100, bowl_innings = excluded.bowl_innings, legal_balls = excluded.legal_balls, runs_conceded = excluded.runs_conceded, wickets = excluded.wickets, four_fers = excluded.four_fers, five_fers = excluded.five_fers, best_bowling_wkts = excluded.best_bowling_wkts, best_bowling_runs = excluded.best_bowling_runs, bowling_avg_x100 = excluded.bowling_avg_x100, economy_x100 = excluded.economy_x100, bowling_sr_x100 = excluded.bowling_sr_x100, updated_at = excluded.updated_at;`
    );
  }
  lines.push('');

  for (const r of result.recordRows) {
    lines.push(
      `INSERT INTO hist_competition_records (competition, gender, metric, rank, player_id, value, season_year, updated_at) VALUES (${sqlEsc(r.competition)}, ${sqlEsc(r.gender)}, ${sqlEsc(r.metric)}, ${r.rank}, ${sqlEsc(r.playerId)}, ${r.value}, ${sqlInt(r.seasonYear)}, ${sqlEsc(ts)}) ON CONFLICT(competition, gender, metric, rank) DO UPDATE SET player_id = excluded.player_id, value = excluded.value, season_year = excluded.season_year, updated_at = excluded.updated_at;`
    );
  }
  lines.push('');

  const m = result.metadata;
  lines.push(
    `INSERT INTO hist_metadata (dataset_name, license, attribution, coverage_from, coverage_to, imported_at, dataset_version, source_details) VALUES (${sqlEsc(m.datasetName)}, ${sqlEsc(m.license)}, ${sqlEsc(m.attribution)}, ${sqlEsc(m.coverageFrom)}, ${sqlEsc(m.coverageTo)}, ${sqlEsc(m.importedAt)}, ${sqlEsc(m.datasetVersion)}, ${sqlEsc(JSON.stringify(m.sourceDetails))}) ON CONFLICT(dataset_name) DO UPDATE SET license = excluded.license, attribution = excluded.attribution, coverage_from = excluded.coverage_from, coverage_to = excluded.coverage_to, imported_at = excluded.imported_at, dataset_version = excluded.dataset_version, source_details = excluded.source_details;`
  );

  return lines.join('\n') + '\n';
}

function getArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : null;
}

function runCli() {
  const inputDir = getArg('--input');
  const outPath = getArg('--out');
  const peoplePath = getArg('--people');
  const datasetVersion = getArg('--dataset-version') || new Date().toISOString().slice(0, 10);
  const importedAt = getArg('--imported-at') || new Date().toISOString();
  const topN = Number(getArg('--top-n') || 25);

  if (!inputDir || !outPath) {
    console.error(
      'Usage: node workers/api/scripts/cricsheet-etl.mjs --input <json-dir> --out <output.sql> [--people <people.csv>] [--dataset-version <ver>] [--top-n 25] [--imported-at <iso>]'
    );
    process.exit(1);
  }

  const resolvedInput = path.resolve(inputDir);
  const files = fs.readdirSync(resolvedInput).filter((f) => f.endsWith('.json')).sort();
  const records = [];
  const parseErrors = [];

  for (const file of files) {
    const matchId = path.basename(file, '.json');
    try {
      const raw = fs.readFileSync(path.join(resolvedInput, file), 'utf8').replace(/^\uFEFF/, '');
      records.push({ matchId, data: JSON.parse(raw) });
    } catch (err) {
      parseErrors.push({ matchId, reason: err instanceof Error ? err.message : 'Invalid JSON' });
    }
  }

  const peopleMap = peoplePath ? parsePeopleCsv(fs.readFileSync(path.resolve(peoplePath), 'utf8')) : new Map();
  const agg = aggregateMatches(records, { peopleMap, topN, datasetVersion, importedAt });
  agg.report.skipped.push(...parseErrors);

  const sql = generateIdempotentSql(agg);
  const resolvedOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, sql, 'utf8');

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        output: resolvedOut,
        bytes: Buffer.byteLength(sql, 'utf8'),
        ...agg.metadata.sourceDetails,
        parseErrors: parseErrors.length,
        skippedSample: agg.report.skipped.slice(0, 10),
      },
      null,
      2
    )
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
