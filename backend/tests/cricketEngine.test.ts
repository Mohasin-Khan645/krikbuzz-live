import { describe, expect, it } from 'vitest';
import { ExtraType, PredictionBucket } from '@prisma/client';
import {
  ballChipLabel,
  bucketFromRuns,
  calculateRequiredRunRate,
  calculateRunRate,
  computeInningsScorecard,
  formatOvers,
  getNextDeliverySlot,
  isLegalDelivery,
  scorePrediction,
  type BallRecord,
} from '../src/services/cricketEngine.js';

function makeBall(overrides: Partial<BallRecord> & { seq: number }): BallRecord {
  return {
    id: `b-${overrides.seq}`,
    matchId: 'demo',
    inningsNumber: 1,
    overNumber: 1,
    ballInOver: 1,
    isLegal: true,
    batterName: 'R. Sharma',
    nonStrikerName: 'Y. Jaiswal',
    bowlerName: 'M. Starc',
    runsOffBat: 0,
    extraRuns: 0,
    extraType: ExtraType.none,
    totalRuns: 0,
    isBoundary: false,
    isWicket: false,
    wicketType: null,
    dismissedBatter: null,
    scoreAfter: 0,
    wicketsAfter: 0,
    legalBallsAfter: 1,
    shortCommentary: 'dot ball',
    createdAt: new Date(),
    ...overrides,
  };
}

describe('cricketEngine', () => {
  it('distinguishes legal vs illegal deliveries accurately', () => {
    expect(isLegalDelivery(ExtraType.none)).toBe(true);
    expect(isLegalDelivery(ExtraType.bye)).toBe(true);
    expect(isLegalDelivery(ExtraType.legbye)).toBe(true);
    expect(isLegalDelivery(ExtraType.wide)).toBe(false);
    expect(isLegalDelivery(ExtraType.noball)).toBe(false);
  });

  it('formats overs using legal balls only', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(13)).toBe('2.1');
    expect(formatOvers(120)).toBe('20.0');
  });

  it('calculates delivery slots without advancing over on wides/no-balls', () => {
    expect(getNextDeliverySlot(0, true)).toEqual({ overNumber: 1, ballInOver: 1, legalBallsAfter: 1 });
    expect(getNextDeliverySlot(5, false)).toEqual({ overNumber: 1, ballInOver: 6, legalBallsAfter: 5 });
    expect(getNextDeliverySlot(5, true)).toEqual({ overNumber: 1, ballInOver: 6, legalBallsAfter: 6 });
    expect(getNextDeliverySlot(6, true)).toEqual({ overNumber: 2, ballInOver: 1, legalBallsAfter: 7 });
  });

  it('calculates run rate and required run rate accurately', () => {
    expect(calculateRunRate(0, 0)).toBe(0);
    expect(calculateRunRate(12, 6)).toBe(12);
    expect(calculateRunRate(45, 30)).toBe(9);
    expect(calculateRequiredRunRate(181, 121, 90, 20)).toBe(12);
  });

  it('reconciles scorecard totals strictly from persisted deliveries including extras and wickets', () => {
    const balls: BallRecord[] = [
      makeBall({ seq: 1, overNumber: 1, ballInOver: 1, runsOffBat: 4, totalRuns: 4, isBoundary: true, scoreAfter: 4, legalBallsAfter: 1 }),
      makeBall({ seq: 2, overNumber: 1, ballInOver: 2, extraType: ExtraType.wide, extraRuns: 1, totalRuns: 1, isLegal: false, scoreAfter: 5, legalBallsAfter: 1 }),
      makeBall({ seq: 3, overNumber: 1, ballInOver: 2, extraType: ExtraType.noball, extraRuns: 1, totalRuns: 1, isLegal: false, scoreAfter: 6, legalBallsAfter: 1 }),
      makeBall({ seq: 4, overNumber: 1, ballInOver: 2, runsOffBat: 6, totalRuns: 6, isBoundary: true, scoreAfter: 12, legalBallsAfter: 2 }),
      makeBall({ seq: 5, overNumber: 1, ballInOver: 3, isWicket: true, wicketType: 'bowled', dismissedBatter: 'R. Sharma', scoreAfter: 12, wicketsAfter: 1, legalBallsAfter: 3 }),
    ];

    const sc = computeInningsScorecard(1, 'IND', 'AUS', balls, {
      striker: 'V. Kohli',
      nonStriker: 'Y. Jaiswal',
      bowler: 'M. Starc',
    });

    expect(sc.totalRuns).toBe(12);
    expect(sc.wickets).toBe(1);
    expect(sc.legalBalls).toBe(3); // Wide + No-ball excluded!
    expect(sc.overs).toBe('0.3');
    expect(sc.extras).toEqual({ total: 2, wides: 1, noBalls: 1, byes: 0, legByes: 0 });
    expect(sc.runRate).toBe(24);
    expect(sc.fallOfWickets).toHaveLength(1);
    expect(sc.fallOfWickets[0].batter).toBe('R. Sharma');
    expect(sc.batting[0].runs).toBe(10);
    expect(sc.batting[0].balls).toBe(4); // wide excluded from batter balls faced
    expect(sc.batting[0].fours).toBe(1);
    expect(sc.batting[0].sixes).toBe(1);
    expect(sc.bowling[0].wickets).toBe(1);
    expect(sc.bowling[0].wides).toBe(1);
    expect(sc.bowling[0].noBalls).toBe(1);
  });

  it('scores predictions with exact 10 / adjacent 3 / far 0 rules', () => {
    expect(bucketFromRuns(0)).toBe(PredictionBucket.zero_five);
    expect(bucketFromRuns(5)).toBe(PredictionBucket.zero_five);
    expect(bucketFromRuns(6)).toBe(PredictionBucket.six_ten);
    expect(bucketFromRuns(10)).toBe(PredictionBucket.six_ten);
    expect(bucketFromRuns(11)).toBe(PredictionBucket.eleven_plus);

    expect(scorePrediction(PredictionBucket.zero_five, 4).points).toBe(10);
    expect(scorePrediction(PredictionBucket.zero_five, 8).points).toBe(3);
    expect(scorePrediction(PredictionBucket.zero_five, 14).points).toBe(0);
    expect(scorePrediction(PredictionBucket.six_ten, 2).points).toBe(3);
    expect(scorePrediction(PredictionBucket.six_ten, 15).points).toBe(3);
    expect(scorePrediction(PredictionBucket.eleven_plus, 12).points).toBe(10);
    expect(scorePrediction(PredictionBucket.eleven_plus, 3).points).toBe(0);
  });

  it('renders readable chip labels', () => {
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 1, extraType: ExtraType.wide, isWicket: false, totalRuns: 1 })).toBe('Wd');
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 5, extraType: ExtraType.wide, isWicket: false, totalRuns: 5 })).toBe('5Wd');
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 1, extraType: ExtraType.noball, isWicket: false, totalRuns: 1 })).toBe('Nb');
    expect(ballChipLabel({ runsOffBat: 4, extraRuns: 1, extraType: ExtraType.noball, isWicket: false, totalRuns: 5 })).toBe('5Nb');
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 1, extraType: ExtraType.noball, isWicket: true, totalRuns: 1 })).toBe('NB+W');
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 1, extraType: ExtraType.wide, isWicket: true, totalRuns: 1 })).toBe('Wd+W');
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 0, extraType: ExtraType.none, isWicket: true, totalRuns: 0 })).toBe('W');
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 2, extraType: ExtraType.bye, isWicket: false, totalRuns: 2 })).toBe('2B');
    expect(ballChipLabel({ runsOffBat: 0, extraRuns: 1, extraType: ExtraType.legbye, isWicket: false, totalRuns: 1 })).toBe('1Lb');
    expect(ballChipLabel({ runsOffBat: 4, extraRuns: 0, extraType: ExtraType.none, isWicket: false, totalRuns: 4 })).toBe('4');
  });

  it('handles table-driven delivery combinations accurately (extras, bowler charges, batter balls, wickets)', () => {
    const cases: Array<{
      name: string;
      ball: Partial<BallRecord>;
      expectLegal: boolean;
      expectTeamRuns: number;
      expectBowlerRuns: number;
      expectBowlerWickets: number;
      expectBatterBalls: number;
      expectBatterRuns: number;
      expectChip: string;
    }> = [
      { name: 'dot', ball: { runsOffBat: 0, extraRuns: 0, extraType: ExtraType.none, totalRuns: 0 }, expectLegal: true, expectTeamRuns: 0, expectBowlerRuns: 0, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 0, expectChip: '0' },
      { name: 'single', ball: { runsOffBat: 1, extraRuns: 0, extraType: ExtraType.none, totalRuns: 1 }, expectLegal: true, expectTeamRuns: 1, expectBowlerRuns: 1, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 1, expectChip: '1' },
      { name: 'two', ball: { runsOffBat: 2, extraRuns: 0, extraType: ExtraType.none, totalRuns: 2 }, expectLegal: true, expectTeamRuns: 2, expectBowlerRuns: 2, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 2, expectChip: '2' },
      { name: 'three', ball: { runsOffBat: 3, extraRuns: 0, extraType: ExtraType.none, totalRuns: 3 }, expectLegal: true, expectTeamRuns: 3, expectBowlerRuns: 3, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 3, expectChip: '3' },
      { name: 'four', ball: { runsOffBat: 4, extraRuns: 0, extraType: ExtraType.none, totalRuns: 4, isBoundary: true }, expectLegal: true, expectTeamRuns: 4, expectBowlerRuns: 4, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 4, expectChip: '4' },
      { name: 'six', ball: { runsOffBat: 6, extraRuns: 0, extraType: ExtraType.none, totalRuns: 6, isBoundary: true }, expectLegal: true, expectTeamRuns: 6, expectBowlerRuns: 6, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 6, expectChip: '6' },
      { name: 'bowled wicket', ball: { runsOffBat: 0, extraRuns: 0, extraType: ExtraType.none, totalRuns: 0, isWicket: true, wicketType: 'bowled' }, expectLegal: true, expectTeamRuns: 0, expectBowlerRuns: 0, expectBowlerWickets: 1, expectBatterBalls: 1, expectBatterRuns: 0, expectChip: 'W' },
      { name: 'run out wicket', ball: { runsOffBat: 1, extraRuns: 0, extraType: ExtraType.none, totalRuns: 1, isWicket: true, wicketType: 'run out' }, expectLegal: true, expectTeamRuns: 1, expectBowlerRuns: 1, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 1, expectChip: 'W' },
      { name: 'wide', ball: { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.wide, totalRuns: 1, isLegal: false }, expectLegal: false, expectTeamRuns: 1, expectBowlerRuns: 1, expectBowlerWickets: 0, expectBatterBalls: 0, expectBatterRuns: 0, expectChip: 'Wd' },
      { name: 'wide + 4 overthrows', ball: { runsOffBat: 0, extraRuns: 5, extraType: ExtraType.wide, totalRuns: 5, isLegal: false }, expectLegal: false, expectTeamRuns: 5, expectBowlerRuns: 5, expectBowlerWickets: 0, expectBatterBalls: 0, expectBatterRuns: 0, expectChip: '5Wd' },
      { name: 'wide + stumped', ball: { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.wide, totalRuns: 1, isLegal: false, isWicket: true, wicketType: 'stumped' }, expectLegal: false, expectTeamRuns: 1, expectBowlerRuns: 1, expectBowlerWickets: 1, expectBatterBalls: 0, expectBatterRuns: 0, expectChip: 'Wd+W' },
      { name: 'no-ball', ball: { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.noball, totalRuns: 1, isLegal: false }, expectLegal: false, expectTeamRuns: 1, expectBowlerRuns: 1, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 0, expectChip: 'Nb' },
      { name: 'no-ball + 4 off bat', ball: { runsOffBat: 4, extraRuns: 1, extraType: ExtraType.noball, totalRuns: 5, isLegal: false, isBoundary: true }, expectLegal: false, expectTeamRuns: 5, expectBowlerRuns: 5, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 4, expectChip: '5Nb' },
      { name: 'no-ball + wicket (not credited to bowler)', ball: { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.noball, totalRuns: 1, isLegal: false, isWicket: true, wicketType: 'caught' }, expectLegal: false, expectTeamRuns: 1, expectBowlerRuns: 1, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 0, expectChip: 'NB+W' },
      { name: 'bye', ball: { runsOffBat: 0, extraRuns: 2, extraType: ExtraType.bye, totalRuns: 2, isLegal: true }, expectLegal: true, expectTeamRuns: 2, expectBowlerRuns: 0, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 0, expectChip: '2B' },
      { name: 'leg-bye', ball: { runsOffBat: 0, extraRuns: 1, extraType: ExtraType.legbye, totalRuns: 1, isLegal: true }, expectLegal: true, expectTeamRuns: 1, expectBowlerRuns: 0, expectBowlerWickets: 0, expectBatterBalls: 1, expectBatterRuns: 0, expectChip: '1Lb' },
    ];

    for (const c of cases) {
      const record = makeBall({ seq: 1, ...c.ball });
      expect(isLegalDelivery(record.extraType), c.name).toBe(c.expectLegal);
      expect(ballChipLabel(record), c.name).toBe(c.expectChip);

      const sc = computeInningsScorecard(1, 'IND', 'AUS', [record]);
      expect(sc.totalRuns, `${c.name}: totalRuns`).toBe(c.expectTeamRuns);
      expect(sc.legalBalls, `${c.name}: legalBalls`).toBe(c.expectLegal ? 1 : 0);
      expect(sc.bowling[0].runs, `${c.name}: bowler.runs`).toBe(c.expectBowlerRuns);
      expect(sc.bowling[0].wickets, `${c.name}: bowler.wickets`).toBe(c.expectBowlerWickets);
      expect(sc.batting[0].balls, `${c.name}: batter.balls`).toBe(c.expectBatterBalls);
      expect(sc.batting[0].runs, `${c.name}: batter.runs`).toBe(c.expectBatterRuns);
    }
  });

  it('tracks maiden overs, consecutive illegal deliveries, partnerships, and all-out accurately', () => {
    // 6 legal dots + 2 wides = NOT a maiden (2 runs conceded to bowler), over still completes at 6 legal balls.
    const mixedOver: BallRecord[] = [
      makeBall({ seq: 1, overNumber: 1, ballInOver: 1, legalBallsAfter: 1 }),
      makeBall({ seq: 2, overNumber: 1, ballInOver: 2, extraType: ExtraType.wide, extraRuns: 1, totalRuns: 1, isLegal: false, legalBallsAfter: 1 }),
      makeBall({ seq: 3, overNumber: 1, ballInOver: 2, extraType: ExtraType.wide, extraRuns: 1, totalRuns: 1, isLegal: false, legalBallsAfter: 1 }),
      makeBall({ seq: 4, overNumber: 1, ballInOver: 2, legalBallsAfter: 2 }),
      makeBall({ seq: 5, overNumber: 1, ballInOver: 3, legalBallsAfter: 3 }),
      makeBall({ seq: 6, overNumber: 1, ballInOver: 4, legalBallsAfter: 4 }),
      makeBall({ seq: 7, overNumber: 1, ballInOver: 5, legalBallsAfter: 5 }),
      makeBall({ seq: 8, overNumber: 1, ballInOver: 6, legalBallsAfter: 6 }),
    ];
    const mixedSc = computeInningsScorecard(1, 'IND', 'AUS', mixedOver);
    expect(mixedSc.overs).toBe('1.0');
    expect(mixedSc.bowling[0].maidens).toBe(0);
    expect(mixedSc.recentOvers[0].completed).toBe(true);

    // 6 legal dots with a bye = STILL a maiden for bowler!
    const maidenOver: BallRecord[] = Array.from({ length: 6 }, (_, idx) =>
      makeBall({
        seq: idx + 1,
        overNumber: 1,
        ballInOver: idx + 1,
        extraType: idx === 2 ? ExtraType.bye : ExtraType.none,
        extraRuns: idx === 2 ? 1 : 0,
        totalRuns: idx === 2 ? 1 : 0,
        legalBallsAfter: idx + 1,
      })
    );
    const maidenSc = computeInningsScorecard(1, 'IND', 'AUS', maidenOver);
    expect(maidenSc.totalRuns).toBe(1);
    expect(maidenSc.bowling[0].runs).toBe(0);
    expect(maidenSc.bowling[0].maidens).toBe(1);

    // Edge case: 0 remaining balls with runs still needed returns 0 (never Infinity/NaN)
    expect(calculateRequiredRunRate(150, 140, 120, 20)).toBe(0);
    expect(calculateRequiredRunRate(150, 155, 110, 20)).toBe(0);

    // All-out (10 wickets): active partnership is NOT appended after 10th wicket
    const tenWickets: BallRecord[] = Array.from({ length: 10 }, (_, idx) =>
      makeBall({
        seq: idx + 1,
        overNumber: Math.floor(idx / 6) + 1,
        ballInOver: (idx % 6) + 1,
        batterName: `Batter ${idx + 1}`,
        nonStrikerName: 'Anchor',
        isWicket: true,
        wicketType: 'bowled',
        dismissedBatter: `Batter ${idx + 1}`,
        wicketsAfter: idx + 1,
        legalBallsAfter: idx + 1,
      })
    );
    const allOutSc = computeInningsScorecard(1, 'IND', 'AUS', tenWickets);
    expect(allOutSc.wickets).toBe(10);
    expect(allOutSc.fallOfWickets).toHaveLength(10);
    expect(allOutSc.partnerships).toHaveLength(10);
    expect(allOutSc.partnerships.every((p) => !p.active)).toBe(true);
  });
});
