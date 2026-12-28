import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  aggregateMatches,
  classifyCricsheetMatch,
  generateIdempotentSql,
  normalizePlayerName,
  parsePeopleCsv,
} from '../scripts/cricsheet-etl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HIST_MIGRATION = path.resolve(__dirname, '../history-migrations/0001_history_init.sql');

const SAMPLE_PEOPLE_CSV = `\uFEFFidentifier,name,unique_name,key_bcci
p_kohli,Virat Kohli,V Kohli,123
p_rohit,Rohit Sharma,RG Sharma,456
p_bumrah,Jasprit Bumrah,JJ Bumrah,789
p_smriti,Smriti Mandhana,S Mandhana,999
`;

function makeIplMatchCenturyAndBowling() {
  // Synthetic IPL 2024 match covering:
  // - Century (102* with non_boundary 4 counted accurately, wide excluded from balls faced, noball included)
  // - Byes/legbyes excluded from batter runs & bowler runsConceded
  // - Duck (0 off 1, dismissed)
  // - Retired hurt (NOT a dismissal, NOT a bowler wicket)
  // - Run out & obstructing the field (dismissals, NOT bowler wickets)
  // - 5-wicket haul vs 4-wicket haul & best bowling tie-break
  const over0 = {
    over: 0,
    deliveries: [
      // 100 runs via synthetic batter deliveries: 16x6 (96) + 1x4 (4) + 1x2 non_boundary (2) = 102*
      ...Array.from({ length: 16 }, () => ({
        batter: 'V Kohli',
        bowler: 'J Bumrah',
        non_striker: 'RG Sharma',
        runs: { batter: 6, extras: 0, total: 6 },
      })),
      // Boundary 4
      { batter: 'V Kohli', bowler: 'J Bumrah', non_striker: 'RG Sharma', runs: { batter: 4, extras: 0, total: 4 } },
      // Non-boundary 4 (all-run) -> counts as 4 runs, NOT a boundary four!
      // Use 2 runs + 2 non_boundary? Keep total 102*: 2 non-boundary? Wait: 96 + 4 + 4 = 104! Let's assert 104*.
      { batter: 'V Kohli', bowler: 'J Bumrah', non_striker: 'RG Sharma', runs: { batter: 4, extras: 0, total: 4, non_boundary: true } },
      // Wide: +1 extra to bowler, 0 balls faced, 0 legal balls
      { batter: 'V Kohli', bowler: 'J Bumrah', non_striker: 'RG Sharma', extras: { wides: 1 }, runs: { batter: 0, extras: 1, total: 1 } },
      // No-ball: +1 extra to bowler, 1 ball faced, 0 legal balls
      { batter: 'V Kohli', bowler: 'J Bumrah', non_striker: 'RG Sharma', extras: { noballs: 1 }, runs: { batter: 0, extras: 1, total: 1 } },
      // Bye: 0 batter runs, 0 bowler runsConceded, 1 legal ball, 1 ball faced
      { batter: 'V Kohli', bowler: 'J Bumrah', non_striker: 'RG Sharma', extras: { byes: 4 }, runs: { batter: 0, extras: 4, total: 4 } },
      // Leg-bye: 0 batter runs, 0 bowler runsConceded, 1 legal ball, 1 ball faced
      { batter: 'V Kohli', bowler: 'J Bumrah', non_striker: 'RG Sharma', extras: { legbyes: 2 }, runs: { batter: 0, extras: 2, total: 2 } },
      // Retired hurt -> NOT a dismissal, NOT a bowler wicket
      {
        batter: 'RG Sharma',
        bowler: 'J Bumrah',
        non_striker: 'V Kohli',
        runs: { batter: 0, extras: 0, total: 0 },
        wickets: [{ player_out: 'RG Sharma', kind: 'retired hurt' }],
      },
      // Duck dismissed (bowled) -> counts as bowler wicket #1 & batter duck
      {
        batter: 'Duck Batter',
        bowler: 'J Bumrah',
        non_striker: 'V Kohli',
        runs: { batter: 0, extras: 0, total: 0 },
        wickets: [{ player_out: 'Duck Batter', kind: 'bowled' }],
      },
      // Run out -> dismissal, NOT bowler wicket
      {
        batter: 'RunOut Batter',
        bowler: 'J Bumrah',
        non_striker: 'V Kohli',
        runs: { batter: 0, extras: 0, total: 0 },
        wickets: [{ player_out: 'RunOut Batter', kind: 'run out' }],
      },
      // Obstructing the field -> dismissal, NOT bowler wicket
      {
        batter: 'Obst Batter',
        bowler: 'J Bumrah',
        non_striker: 'V Kohli',
        runs: { batter: 0, extras: 0, total: 0 },
        wickets: [{ player_out: 'Obst Batter', kind: 'obstructing the field' }],
      },
      // 4 more bowler wickets for a 5-fer (total 5 bowler wickets!)
      ...['W2', 'W3', 'W4', 'W5'].map((name) => ({
        batter: name,
        bowler: 'J Bumrah',
        non_striker: 'V Kohli',
        runs: { batter: 0, extras: 0, total: 0 },
        wickets: [{ player_out: name, kind: 'caught' }],
      })),
    ],
  };

  return {
    matchId: 'ipl-2024-01',
    data: {
      meta: { data_version: '1.1.0' },
      info: {
        dates: ['2024-04-10'],
        gender: 'male',
        match_type: 'T20',
        team_type: 'club',
        event: { name: 'Indian Premier League' },
        players: {
          RCB: ['V Kohli', 'RG Sharma', 'Duck Batter', 'RunOut Batter', 'Obst Batter', 'W2', 'W3', 'W4', 'W5'],
          MI: ['J Bumrah'],
        },
        registry: {
          people: {
            'V Kohli': 'p_kohli',
            'RG Sharma': 'p_rohit',
            'J Bumrah': 'p_bumrah',
          },
        },
      },
      innings: [{ team: 'RCB', overs: [over0] }],
    },
  };
}

function makeIntlAndFiftyMatch() {
  return {
    matchId: 't20i-2025-01',
    data: {
      meta: { data_version: '1.1.0' },
      info: {
        dates: ['2025-02-15'],
        gender: 'male',
        match_type: 'T20I',
        team_type: 'international',
        players: { India: ['V Kohli'], Australia: ['Bowler X'] },
        registry: { people: { 'V Kohli': 'p_kohli' } },
      },
      innings: [
        {
          team: 'India',
          overs: [
            {
              over: 0,
              deliveries: [
                ...Array.from({ length: 12 }, () => ({
                  batter: 'V Kohli',
                  bowler: 'Bowler X',
                  non_striker: 'Non S',
                  runs: { batter: 4, extras: 0, total: 4 },
                })),
                {
                  batter: 'V Kohli',
                  bowler: 'Bowler X',
                  non_striker: 'Non S',
                  runs: { batter: 2, extras: 0, total: 2 },
                  wickets: [{ player_out: 'V Kohli', kind: 'lbw' }],
                },
              ],
            },
            // Super over MUST be ignored in career/season stats
            {
              over: 0,
              deliveries: [],
            },
          ],
        },
        {
          team: 'India',
          super_over: true,
          overs: [
            {
              over: 0,
              deliveries: [
                { batter: 'V Kohli', bowler: 'Bowler X', non_striker: 'Non S', runs: { batter: 6, extras: 0, total: 6 } },
              ],
            },
          ],
        },
      ],
    },
  };
}

function makeWomensMatch() {
  return {
    matchId: 'wt20i-2025-01',
    data: {
      meta: { data_version: '1.1.0' },
      info: {
        dates: ['2025-03-01'],
        gender: 'female',
        match_type: 'T20I',
        team_type: 'international',
        players: { India: ['S Mandhana'], England: ['Eng Bowl'] },
        registry: { people: { 'S Mandhana': 'p_smriti' } },
      },
      innings: [
        {
          team: 'India',
          overs: [
            {
              over: 0,
              deliveries: Array.from({ length: 4 }, () => ({
                batter: 'S Mandhana',
                bowler: 'Eng Bowl',
                non_striker: 'Partner',
                runs: { batter: 4, extras: 0, total: 4 },
              })),
            },
          ],
        },
      ],
    },
  };
}

test('Historical 5-table migration applies cleanly with strict constraints and zero FK violations', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(HIST_MIGRATION, 'utf8'));

  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'hist_%' ORDER BY name`)
    .all()
    .map((r) => r.name);
  assert.deepEqual(tables, [
    'hist_career_stats',
    'hist_competition_records',
    'hist_metadata',
    'hist_players',
    'hist_season_stats',
  ]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // CHECK constraint rejects invalid competition_scope
  db.prepare(`INSERT INTO hist_players (cricsheet_id, name, normalized_name) VALUES ('p1', 'Test', 'test')`).run();
  assert.throws(() =>
    db.prepare(
      `INSERT INTO hist_career_stats (player_id, format, competition_scope, gender) VALUES ('p1', 'T20', 'BAD_SCOPE', 'male')`
    ).run()
  );
});

test('Cricsheet ETL accurately computes batting, bowling, extras, dismissals, scopes, gender & season grouping', () => {
  const peopleMap = parsePeopleCsv(SAMPLE_PEOPLE_CSV);
  assert.equal(peopleMap.get('p_kohli').name, 'Virat Kohli');
  assert.equal(normalizePlayerName('José Álvarez'), 'jose alvarez');

  const records = [
    makeIplMatchCenturyAndBowling(),
    makeIplMatchCenturyAndBowling(), // duplicate matchId must be skipped!
    makeIntlAndFiftyMatch(),
    makeWomensMatch(),
    { matchId: 'bad-1', data: { info: { dates: ['not-a-date'] } } }, // malformed must be skipped!
    { matchId: 'bad-2', data: null },
  ];

  const agg = aggregateMatches(records, {
    peopleMap,
    datasetVersion: 'test-v1',
    importedAt: '2026-12-28T00:00:00.000Z',
    topN: 10,
  });

  assert.equal(agg.report.matchesProcessed, 3);
  assert.equal(agg.report.duplicatesSkipped, 1);
  assert.equal(agg.report.skipped.length, 2);

  // Coverage uses match dates (never import timestamp!)
  assert.equal(agg.metadata.coverageFrom, '2024-04-10');
  assert.equal(agg.metadata.coverageTo, '2025-03-01');
  assert.equal(agg.metadata.license, 'ODC-By 1.0');
  assert.match(agg.metadata.attribution, /Cricsheet/);

  // Kohli IPL career (separated strictly from INTL!)
  const kohliIpl = agg.careerRows.find((r) => r.playerId === 'p_kohli' && r.competitionScope === 'IPL');
  assert.ok(kohliIpl);
  assert.equal(kohliIpl.matches, 1);
  assert.equal(kohliIpl.innings, 1);
  assert.equal(kohliIpl.notOuts, 1);
  assert.equal(kohliIpl.dismissals, 0);
  assert.equal(kohliIpl.runs, 104); // 16*6 + 4 + 4 (byes/legbyes/wides/noballs excluded!)
  assert.equal(kohliIpl.ballsFaced, 21); // 16 + 1 + 1 + 1(noball) + 1(bye) + 1(legbye); wide excluded!
  assert.equal(kohliIpl.fours, 1); // non_boundary 4 NOT counted as boundary four
  assert.equal(kohliIpl.sixes, 16);
  assert.equal(kohliIpl.hundreds, 1);
  assert.equal(kohliIpl.fifties, 0);
  assert.equal(kohliIpl.highScore, 104);
  assert.equal(kohliIpl.highScoreNotOut, true);
  assert.equal(kohliIpl.battingAvgX100, null); // 0 dismissals -> undefined average!
  assert.equal(kohliIpl.strikeRateX100, Math.round((104 * 100 * 100) / 21));

  // Rohit retired hurt -> NOT a dismissal, NOT a duck!
  const rohitIpl = agg.careerRows.find((r) => r.playerId === 'p_rohit' && r.competitionScope === 'IPL');
  assert.equal(rohitIpl.dismissals, 0);
  assert.equal(rohitIpl.notOuts, 1);
  assert.equal(rohitIpl.ducks, 0);

  // Bumrah IPL bowling:
  // runsConceded = 104 (batter) + 1 (wide) + 1 (noball) = 106 (byes/legbyes excluded!)
  // wickets = 5 (bowled + 4 caught; retired hurt, run out, obstructing the field excluded!)
  // legalBalls = 16+1+1 (sixes/fours) + 1(bye) + 1(legbye) + 1(retired hurt) + 1(bowled) + 1(run out) + 1(obst) + 4(caught) = 28
  const bumrahIpl = agg.careerRows.find((r) => r.playerId === 'p_bumrah' && r.competitionScope === 'IPL');
  assert.equal(bumrahIpl.runsConceded, 106);
  assert.equal(bumrahIpl.wickets, 5);
  assert.equal(bumrahIpl.fourFers, 0);
  assert.equal(bumrahIpl.fiveFers, 1); // 5 wickets counts as five_fer, NOT four_fer
  assert.equal(bumrahIpl.bestBowlingWkts, 5);
  assert.equal(bumrahIpl.bestBowlingRuns, 106);
  assert.equal(bumrahIpl.legalBalls, 28);
  assert.equal(bumrahIpl.bowlingAvgX100, Math.round((106 * 100) / 5));
  assert.equal(bumrahIpl.economyX100, Math.round((106 * 6 * 100) / 28));
  assert.equal(bumrahIpl.bowlingSrX100, Math.round((28 * 100) / 5));

  // Kohli INTL career: 50 off 13 (super over ignored!)
  const kohliIntl = agg.careerRows.find((r) => r.playerId === 'p_kohli' && r.competitionScope === 'INTL');
  assert.equal(kohliIntl.runs, 50);
  assert.equal(kohliIntl.fifties, 1);
  assert.equal(kohliIntl.dismissals, 1);
  assert.equal(kohliIntl.battingAvgX100, 5000);

  // Season year uses match date (2024 for IPL, 2025 for T20I), NOT 2026 import date!
  assert.ok(agg.seasonRows.some((r) => r.playerId === 'p_kohli' && r.seasonYear === 2024 && r.competition === 'IPL'));
  assert.ok(agg.seasonRows.some((r) => r.playerId === 'p_kohli' && r.seasonYear === 2025 && r.competition === 'INTL_T20I'));

  // Women's match kept strictly separated by gender='female'
  const smriti = agg.careerRows.find((r) => r.playerId === 'p_smriti');
  assert.equal(smriti.gender, 'female');
  assert.equal(smriti.competitionScope, 'INTL');
  assert.equal(smriti.runs, 16);

  // Competition leaderboards generated
  const iplTopRuns = agg.recordRows.find((r) => r.competition === 'IPL' && r.metric === 'runs' && r.rank === 1);
  assert.equal(iplTopRuns.playerId, 'p_kohli');
  assert.equal(iplTopRuns.value, 104);

  // Classification check
  assert.equal(classifyCricsheetMatch({ match_type: 'T20', event: { name: 'Big Bash League' }, team_type: 'club' }).competitionScope, 'DOMESTIC_T20');
  assert.equal(classifyCricsheetMatch({ match_type: 'ODI', team_type: 'international' }).competitionScope, 'INTL');
});

test('classifyCricsheetMatch unifies international T20 and IT20 into T20I while preserving IPL, domestic T20, gender, ODM, and MDM', () => {
  // Men's international T20 -> T20I
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'T20', team_type: 'international', gender: 'male' }),
    { format: 'T20I', competitionScope: 'INTL', competition: 'INTL_T20I', gender: 'male' }
  );
  // Women's international T20 -> T20I
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'T20', team_type: 'international', gender: 'female' }),
    { format: 'T20I', competitionScope: 'INTL', competition: 'INTL_T20I', gender: 'female' }
  );
  // Men's & women's IT20 -> T20I
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'IT20', team_type: 'international', gender: 'male' }),
    { format: 'T20I', competitionScope: 'INTL', competition: 'INTL_T20I', gender: 'male' }
  );
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'IT20', team_type: 'international', gender: 'female' }),
    { format: 'T20I', competitionScope: 'INTL', competition: 'INTL_T20I', gender: 'female' }
  );
  // Domestic T20 preserved
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'T20', team_type: 'club', gender: 'male', event: { name: 'Big Bash League 2025/26' } }),
    { format: 'T20', competitionScope: 'DOMESTIC_T20', competition: 'Big Bash League', gender: 'male' }
  );
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'T20', team_type: 'club', gender: 'female', event: { name: "Women's Premier League" } }),
    { format: 'T20', competitionScope: 'DOMESTIC_T20', competition: "Women's Premier League", gender: 'female' }
  );
  // IPL preserved
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'T20', team_type: 'club', gender: 'male', event: { name: 'Indian Premier League' } }),
    { format: 'T20', competitionScope: 'IPL', competition: 'IPL', gender: 'male' }
  );
  // ODM & MDM remain distinct (never merged into ODI/Test)
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'ODM', team_type: 'international', gender: 'male' }),
    { format: 'ODM', competitionScope: 'INTL', competition: 'INTL_ODM', gender: 'male' }
  );
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'ODM', team_type: 'international', gender: 'female' }),
    { format: 'ODM', competitionScope: 'INTL', competition: 'INTL_ODM', gender: 'female' }
  );
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'MDM', team_type: 'international', gender: 'male' }),
    { format: 'MDM', competitionScope: 'INTL', competition: 'INTL_MDM', gender: 'male' }
  );
  assert.deepEqual(
    classifyCricsheetMatch({ match_type: 'MDM', team_type: 'club', gender: 'male', event: { name: 'Ranji Trophy' } }),
    { format: 'MDM', competitionScope: 'OTHER', competition: 'Ranji Trophy', gender: 'male' }
  );
});

test('International T20 career, season, and leaderboard aggregates combine T20 and IT20 without splitting or mixing gender/IPL', () => {
  const peopleMap = parsePeopleCsv(SAMPLE_PEOPLE_CSV);
  const intlT20Match = {
    matchId: 'intl-t20-1',
    data: {
      meta: { data_version: '1.1.0' },
      info: {
        dates: ['2024-06-01'],
        gender: 'male',
        match_type: 'T20',
        team_type: 'international',
        players: { India: ['V Kohli'], Australia: ['Bowler X'] },
        registry: { people: { 'V Kohli': 'p_kohli' } },
      },
      innings: [{
        team: 'India',
        overs: [{
          over: 0,
          deliveries: [
            { batter: 'V Kohli', bowler: 'Bowler X', non_striker: 'Partner', runs: { batter: 6, extras: 0, total: 6 } },
            { batter: 'V Kohli', bowler: 'Bowler X', non_striker: 'Partner', runs: { batter: 4, extras: 0, total: 4 } },
          ],
        }],
      }],
    },
  };
  const intlIt20Match = {
    matchId: 'intl-it20-1',
    data: {
      meta: { data_version: '1.1.0' },
      info: {
        dates: ['2024-06-15'],
        gender: 'male',
        match_type: 'IT20',
        team_type: 'international',
        players: { India: ['V Kohli'], England: ['Bowler Y'] },
        registry: { people: { 'V Kohli': 'p_kohli' } },
      },
      innings: [{
        team: 'India',
        overs: [{
          over: 0,
          deliveries: [
            { batter: 'V Kohli', bowler: 'Bowler Y', non_striker: 'Partner', runs: { batter: 4, extras: 0, total: 4 }, wickets: [{ player_out: 'V Kohli', kind: 'caught' }] },
          ],
        }],
      }],
    },
  };
  const womensIntlT20 = {
    matchId: 'w-intl-t20-1',
    data: {
      meta: { data_version: '1.1.0' },
      info: {
        dates: ['2024-07-01'],
        gender: 'female',
        match_type: 'T20',
        team_type: 'international',
        players: { India: ['S Mandhana'], England: ['Eng Bowl'] },
        registry: { people: { 'S Mandhana': 'p_smriti' } },
      },
      innings: [{
        team: 'India',
        overs: [{
          over: 0,
          deliveries: [
            { batter: 'S Mandhana', bowler: 'Eng Bowl', non_striker: 'Partner', runs: { batter: 6, extras: 0, total: 6 } },
          ],
        }],
      }],
    },
  };
  const womensIntlIt20 = {
    matchId: 'w-intl-it20-1',
    data: {
      meta: { data_version: '1.1.0' },
      info: {
        dates: ['2024-07-05'],
        gender: 'female',
        match_type: 'IT20',
        team_type: 'international',
        players: { India: ['S Mandhana'], Australia: ['Aus Bowl'] },
        registry: { people: { 'S Mandhana': 'p_smriti' } },
      },
      innings: [{
        team: 'India',
        overs: [{
          over: 0,
          deliveries: [
            { batter: 'S Mandhana', bowler: 'Aus Bowl', non_striker: 'Partner', runs: { batter: 4, extras: 0, total: 4 } },
          ],
        }],
      }],
    },
  };

  const agg = aggregateMatches(
    [intlT20Match, intlIt20Match, womensIntlT20, womensIntlIt20, makeIplMatchCenturyAndBowling()],
    { peopleMap, datasetVersion: 't20i-fix-test', importedAt: '2026-12-28T00:00:00.000Z', topN: 5 }
  );

  // Zero INTL/T20 career rows remain — all merged into INTL/T20I
  assert.equal(agg.careerRows.filter((r) => r.competitionScope === 'INTL' && r.format === 'T20').length, 0);
  assert.equal(agg.seasonRows.filter((r) => r.competition === 'INTL_T20').length, 0);
  assert.equal(agg.recordRows.filter((r) => r.competition === 'INTL_T20').length, 0);

  // Kohli male T20I combines both T20 (10*) and IT20 (4 out) => 2 matches, 14 runs, 1 dismissal, 1 NO
  const kohliT20i = agg.careerRows.find((r) => r.playerId === 'p_kohli' && r.competitionScope === 'INTL' && r.format === 'T20I' && r.gender === 'male');
  assert.ok(kohliT20i);
  assert.equal(kohliT20i.matches, 2);
  assert.equal(kohliT20i.innings, 2);
  assert.equal(kohliT20i.notOuts, 1);
  assert.equal(kohliT20i.dismissals, 1);
  assert.equal(kohliT20i.runs, 14);
  assert.equal(kohliT20i.ballsFaced, 3);
  assert.equal(kohliT20i.fours, 2);
  assert.equal(kohliT20i.sixes, 1);
  assert.equal(kohliT20i.highScore, 10);
  assert.equal(kohliT20i.highScoreNotOut, true);
  assert.equal(kohliT20i.battingAvgX100, 1400);

  // Kohli IPL stays strictly separate
  const kohliIpl = agg.careerRows.find((r) => r.playerId === 'p_kohli' && r.competitionScope === 'IPL');
  assert.equal(kohliIpl.format, 'T20');
  assert.equal(kohliIpl.runs, 104);

  // Smriti female T20I combines both T20 (6*) and IT20 (4*) => 2 matches, 10 runs
  const smritiT20i = agg.careerRows.find((r) => r.playerId === 'p_smriti' && r.competitionScope === 'INTL' && r.format === 'T20I' && r.gender === 'female');
  assert.ok(smritiT20i);
  assert.equal(smritiT20i.matches, 2);
  assert.equal(smritiT20i.runs, 10);
  assert.equal(smritiT20i.notOuts, 2);
  assert.equal(smritiT20i.battingAvgX100, null);

  // Normalized leaderboards under INTL_T20I per gender
  const maleLb = agg.recordRows.find((r) => r.competition === 'INTL_T20I' && r.gender === 'male' && r.metric === 'runs' && r.rank === 1);
  assert.equal(maleLb.playerId, 'p_kohli');
  assert.equal(maleLb.value, 14);

  const femaleLb = agg.recordRows.find((r) => r.competition === 'INTL_T20I' && r.gender === 'female' && r.metric === 'runs' && r.rank === 1);
  assert.equal(femaleLb.playerId, 'p_smriti');
  assert.equal(femaleLb.value, 10);

  // Player formats list reflects unified T20I alongside IPL T20
  const kohliPlayer = agg.playerRows.find((p) => p.cricsheetId === 'p_kohli');
  assert.equal(kohliPlayer.formats, 'T20,T20I');
  const smritiPlayer = agg.playerRows.find((p) => p.cricsheetId === 'p_smriti');
  assert.equal(smritiPlayer.formats, 'T20I');
});

test('Generated SQL is byte-for-byte deterministic and idempotent on double import', () => {
  const peopleMap = parsePeopleCsv(SAMPLE_PEOPLE_CSV);
  const a = [makeIplMatchCenturyAndBowling(), makeIntlAndFiftyMatch()];
  const b = [makeIntlAndFiftyMatch(), makeIplMatchCenturyAndBowling()]; // reversed input order!

  const sql1 = generateIdempotentSql(aggregateMatches(a, { peopleMap, datasetVersion: 'v1', importedAt: '2026-12-28T00:00:00.000Z' }));
  const sql2 = generateIdempotentSql(aggregateMatches(b, { peopleMap, datasetVersion: 'v1', importedAt: '2026-12-28T00:00:00.000Z' }));
  assert.equal(sql1, sql2);

  // Double-apply into fresh SQLite DB -> identical row counts, 0 FK violations
  const db = new DatabaseSync(':memory:');
  db.exec(fs.readFileSync(HIST_MIGRATION, 'utf8'));
  db.exec(sql1);
  const firstCounts = {
    players: db.prepare('SELECT COUNT(*) AS c FROM hist_players').get().c,
    career: db.prepare('SELECT COUNT(*) AS c FROM hist_career_stats').get().c,
    season: db.prepare('SELECT COUNT(*) AS c FROM hist_season_stats').get().c,
    records: db.prepare('SELECT COUNT(*) AS c FROM hist_competition_records').get().c,
    meta: db.prepare('SELECT COUNT(*) AS c FROM hist_metadata').get().c,
  };
  db.exec(sql1); // second apply must be idempotent!
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_players').get().c, firstCounts.players);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_career_stats').get().c, firstCounts.career);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_season_stats').get().c, firstCounts.season);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_competition_records').get().c, firstCounts.records);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM hist_metadata').get().c, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
