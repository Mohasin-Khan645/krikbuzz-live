/**
 * Pure, deterministic cricket scoring engine ported verbatim from
 * backend/src/services/cricketEngine.ts (zero Node/Prisma dependencies).
 */
export const ExtraType = {
  none: 'none',
  wide: 'wide',
  noball: 'noball',
  bye: 'bye',
  legbye: 'legbye',
} as const;
export type ExtraType = (typeof ExtraType)[keyof typeof ExtraType];

export const PredictionBucket = {
  zero_five: '0-5',
  six_ten: '6-10',
  eleven_plus: '11+',
} as const;
export type PredictionBucket = (typeof PredictionBucket)[keyof typeof PredictionBucket];

export interface BallRecord {
  id: string;
  matchId: string;
  inningsNumber: number;
  seq: number;
  overNumber: number;
  ballInOver: number;
  isLegal: boolean;
  batterName: string;
  nonStrikerName: string;
  bowlerName: string;
  runsOffBat: number;
  extraRuns: number;
  extraType: ExtraType;
  totalRuns: number;
  isBoundary: boolean;
  isWicket: boolean;
  wicketType: string | null;
  dismissedBatter: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  legalBallsAfter: number;
  shortCommentary: string;
  createdAt: Date | string;
}

export interface BattingStat {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  isOut: boolean;
  dismissal: string;
  onCrease: boolean;
  isStriker: boolean;
}

export interface BowlingStat {
  name: string;
  legalBalls: number;
  overs: string;
  maidens: number;
  runs: number;
  wickets: number;
  economy: number;
  wides: number;
  noBalls: number;
  dots: number;
  isCurrent: boolean;
}

export interface PartnershipStat {
  wicketNumber: number;
  batterA: string;
  batterB: string;
  runs: number;
  balls: number;
  active: boolean;
}

export interface FallOfWicket {
  wicketNumber: number;
  score: number;
  overs: string;
  batter: string;
  dismissal: string;
  bowler: string;
}

export interface OverSummary {
  inningsNumber: number;
  overNumber: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  completed: boolean;
  balls: Array<{
    seq: number;
    label: string;
    totalRuns: number;
    isWicket: boolean;
    isBoundary: boolean;
    isLegal: boolean;
    extraType: ExtraType;
  }>;
}

export interface InningsScorecard {
  inningsNumber: number;
  battingTeam: string;
  bowlingTeam: string;
  totalRuns: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  extras: {
    total: number;
    wides: number;
    noBalls: number;
    byes: number;
    legByes: number;
  };
  runRate: number;
  batting: BattingStat[];
  bowling: BowlingStat[];
  partnerships: PartnershipStat[];
  fallOfWickets: FallOfWicket[];
  recentOvers: OverSummary[];
}

export function isLegalDelivery(extraType: ExtraType): boolean {
  return extraType !== ExtraType.wide && extraType !== ExtraType.noball;
}

export function formatOvers(legalBalls: number): string {
  const safeBalls = Math.max(0, Math.floor(legalBalls));
  const completedOvers = Math.floor(safeBalls / 6);
  const ballsInCurrentOver = safeBalls % 6;
  return `${completedOvers}.${ballsInCurrentOver}`;
}

export function calculateRunRate(totalRuns: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Number(((totalRuns * 6) / legalBalls).toFixed(2));
}

export function calculateRequiredRunRate(
  targetRuns: number,
  currentRuns: number,
  legalBallsBowled: number,
  oversLimit: number
): number {
  const remainingRuns = Math.max(0, targetRuns - currentRuns);
  const remainingBalls = Math.max(0, oversLimit * 6 - legalBallsBowled);
  if (remainingRuns === 0) return 0;
  if (remainingBalls === 0) return 0;
  return Number(((remainingRuns * 6) / remainingBalls).toFixed(2));
}

export function getNextDeliverySlot(legalBallsSoFar: number, isLegal: boolean): {
  overNumber: number;
  ballInOver: number;
  legalBallsAfter: number;
} {
  const overNumber = Math.floor(legalBallsSoFar / 6) + 1;
  const ballInOver = (legalBallsSoFar % 6) + 1;
  const legalBallsAfter = isLegal ? legalBallsSoFar + 1 : legalBallsSoFar;
  return { overNumber, ballInOver, legalBallsAfter };
}

export function bucketFromRuns(runs: number): PredictionBucket {
  if (runs <= 5) return PredictionBucket.zero_five;
  if (runs <= 10) return PredictionBucket.six_ten;
  return PredictionBucket.eleven_plus;
}

export function bucketLabelToEnum(bucket: '0-5' | '6-10' | '11+'): PredictionBucket {
  if (bucket === '0-5') return PredictionBucket.zero_five;
  if (bucket === '6-10') return PredictionBucket.six_ten;
  return PredictionBucket.eleven_plus;
}

export function bucketEnumToLabel(bucket: string): '0-5' | '6-10' | '11+' {
  if (bucket === '0-5' || bucket === 'zero_five') return '0-5';
  if (bucket === '6-10' || bucket === 'six_ten') return '6-10';
  return '11+';
}

const BUCKET_ORDER: PredictionBucket[] = [
  PredictionBucket.zero_five,
  PredictionBucket.six_ten,
  PredictionBucket.eleven_plus,
];

export function scorePrediction(predicted: string, actualRuns: number): {
  actualBucket: PredictionBucket;
  points: number;
} {
  const normalizedPredicted = bucketEnumToLabel(predicted);
  const actualBucket = bucketFromRuns(actualRuns);
  const diff = Math.abs(
    BUCKET_ORDER.indexOf(normalizedPredicted) - BUCKET_ORDER.indexOf(actualBucket)
  );
  if (diff === 0) return { actualBucket, points: 10 };
  if (diff === 1) return { actualBucket, points: 3 };
  return { actualBucket, points: 0 };
}

export function ballChipLabel(
  ball: Pick<BallRecord, 'runsOffBat' | 'extraRuns' | 'extraType' | 'isWicket' | 'totalRuns'>
): string {
  if (ball.isWicket) {
    if (ball.extraType === ExtraType.noball) return 'NB+W';
    if (ball.extraType === ExtraType.wide) return 'Wd+W';
    return 'W';
  }
  if (ball.extraType === ExtraType.wide) {
    return ball.totalRuns > 1 ? `${ball.totalRuns}Wd` : 'Wd';
  }
  if (ball.extraType === ExtraType.noball) {
    return ball.runsOffBat > 0 ? `${ball.totalRuns}Nb` : 'Nb';
  }
  if (ball.extraType === ExtraType.bye) return `${ball.extraRuns}B`;
  if (ball.extraType === ExtraType.legbye) return `${ball.extraRuns}Lb`;
  return String(ball.runsOffBat);
}

export function computeInningsScorecard(
  inningsNumber: number,
  battingTeam: string,
  bowlingTeam: string,
  balls: BallRecord[],
  activeState?: { striker?: string; nonStriker?: string; bowler?: string }
): InningsScorecard {
  const sorted = [...balls]
    .filter((b) => b.inningsNumber === inningsNumber)
    .sort((a, b) => a.seq - b.seq);

  let totalRuns = 0;
  let wickets = 0;
  let legalBalls = 0;
  let wides = 0;
  let noBalls = 0;
  let byes = 0;
  let legByes = 0;

  const battersMap = new Map<string, BattingStat>();
  const bowlersMap = new Map<string, BowlingStat & { overRuns: Map<number, { runs: number; legal: number }> }>();
  const fallOfWickets: FallOfWicket[] = [];
  const partnerships: PartnershipStat[] = [];
  const oversMap = new Map<number, OverSummary>();

  let currentPartnerRuns = 0;
  let currentPartnerBalls = 0;
  let currentPair: [string, string] | null = null;

  const ensureBatter = (name: string): BattingStat => {
    let stat = battersMap.get(name);
    if (!stat) {
      stat = {
        name,
        runs: 0,
        balls: 0,
        fours: 0,
        sixes: 0,
        strikeRate: 0,
        isOut: false,
        dismissal: 'not out',
        onCrease: false,
        isStriker: false,
      };
      battersMap.set(name, stat);
    }
    return stat;
  };

  const ensureBowler = (name: string) => {
    let stat = bowlersMap.get(name);
    if (!stat) {
      stat = {
        name,
        legalBalls: 0,
        overs: '0.0',
        maidens: 0,
        runs: 0,
        wickets: 0,
        economy: 0,
        wides: 0,
        noBalls: 0,
        dots: 0,
        isCurrent: false,
        overRuns: new Map(),
      };
      bowlersMap.set(name, stat);
    }
    return stat;
  };

  for (const ball of sorted) {
    totalRuns += ball.totalRuns;
    if (ball.isLegal) legalBalls += 1;

    if (ball.extraType === ExtraType.wide) wides += ball.extraRuns;
    if (ball.extraType === ExtraType.noball) noBalls += ball.extraRuns;
    if (ball.extraType === ExtraType.bye) byes += ball.extraRuns;
    if (ball.extraType === ExtraType.legbye) legByes += ball.extraRuns;

    const batter = ensureBatter(ball.batterName);
    ensureBatter(ball.nonStrikerName);
    if (ball.extraType !== ExtraType.wide) {
      batter.balls += 1;
    }
    batter.runs += ball.runsOffBat;
    if (ball.runsOffBat === 4 && ball.isBoundary) batter.fours += 1;
    if (ball.runsOffBat === 6 && ball.isBoundary) batter.sixes += 1;

    const bowler = ensureBowler(ball.bowlerName);
    if (ball.isLegal) bowler.legalBalls += 1;
    const runsChargedToBowler =
      ball.extraType === ExtraType.bye || ball.extraType === ExtraType.legbye
        ? 0
        : ball.totalRuns;
    bowler.runs += runsChargedToBowler;
    if (ball.extraType === ExtraType.wide) bowler.wides += 1;
    if (ball.extraType === ExtraType.noball) bowler.noBalls += 1;
    if (runsChargedToBowler === 0 && ball.isLegal) bowler.dots += 1;

    const ovTrack = bowler.overRuns.get(ball.overNumber) ?? { runs: 0, legal: 0 };
    ovTrack.runs += runsChargedToBowler;
    if (ball.isLegal) ovTrack.legal += 1;
    bowler.overRuns.set(ball.overNumber, ovTrack);

    if (!currentPair) {
      currentPair = [ball.batterName, ball.nonStrikerName];
    }
    currentPartnerRuns += ball.totalRuns;
    if (ball.isLegal) currentPartnerBalls += 1;

    let overSummary = oversMap.get(ball.overNumber);
    if (!overSummary) {
      overSummary = {
        inningsNumber,
        overNumber: ball.overNumber,
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        completed: false,
        balls: [],
      };
      oversMap.set(ball.overNumber, overSummary);
    }
    overSummary.runs += ball.totalRuns;
    if (ball.isWicket) overSummary.wickets += 1;
    if (ball.isLegal) overSummary.legalBalls += 1;
    if (overSummary.legalBalls >= 6) overSummary.completed = true;
    overSummary.balls.push({
      seq: ball.seq,
      label: ballChipLabel(ball),
      totalRuns: ball.totalRuns,
      isWicket: ball.isWicket,
      isBoundary: ball.isBoundary,
      isLegal: ball.isLegal,
      extraType: ball.extraType,
    });

    if (ball.isWicket) {
      wickets += 1;
      const dismissedName = ball.dismissedBatter || ball.batterName;
      const dismissedStat = ensureBatter(dismissedName);
      dismissedStat.isOut = true;
      const dismissalDesc = ball.wicketType === 'run out'
        ? 'run out'
        : `${ball.wicketType || 'b'} b ${ball.bowlerName}`;
      dismissedStat.dismissal = dismissalDesc;

      if (ball.wicketType !== 'run out' && ball.extraType !== ExtraType.noball) {
        bowler.wickets += 1;
      }

      fallOfWickets.push({
        wicketNumber: wickets,
        score: totalRuns,
        overs: formatOvers(legalBalls),
        batter: dismissedName,
        dismissal: dismissalDesc,
        bowler: ball.bowlerName,
      });

      partnerships.push({
        wicketNumber: wickets,
        batterA: currentPair[0],
        batterB: currentPair[1],
        runs: currentPartnerRuns,
        balls: currentPartnerBalls,
        active: false,
      });

      currentPartnerRuns = 0;
      currentPartnerBalls = 0;
      currentPair = null;
    }
  }

  if (currentPair && (currentPartnerRuns > 0 || currentPartnerBalls > 0 || wickets < 10)) {
    partnerships.push({
      wicketNumber: wickets + 1,
      batterA: currentPair[0],
      batterB: currentPair[1],
      runs: currentPartnerRuns,
      balls: currentPartnerBalls,
      active: true,
    });
  }

  const lastBall = sorted[sorted.length - 1];
  const strikerName = activeState?.striker ?? lastBall?.batterName;
  const nonStrikerName = activeState?.nonStriker ?? lastBall?.nonStrikerName;
  const currentBowlerName = activeState?.bowler ?? lastBall?.bowlerName;

  const batting = Array.from(battersMap.values()).map((b) => ({
    ...b,
    strikeRate: b.balls > 0 ? Number(((b.runs * 100) / b.balls).toFixed(2)) : 0,
    onCrease: !b.isOut && (b.name === strikerName || b.name === nonStrikerName),
    isStriker: !b.isOut && b.name === strikerName,
  }));

  const bowling = Array.from(bowlersMap.values()).map(({ overRuns, ...stat }) => {
    let maidens = 0;
    for (const track of overRuns.values()) {
      if (track.legal >= 6 && track.runs === 0) maidens += 1;
    }
    return {
      ...stat,
      overs: formatOvers(stat.legalBalls),
      maidens,
      economy: stat.legalBalls > 0 ? Number(((stat.runs * 6) / stat.legalBalls).toFixed(2)) : 0,
      isCurrent: stat.name === currentBowlerName,
    };
  });

  const recentOvers = Array.from(oversMap.values()).sort((a, b) => b.overNumber - a.overNumber);

  return {
    inningsNumber,
    battingTeam,
    bowlingTeam,
    totalRuns,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    extras: {
      total: wides + noBalls + byes + legByes,
      wides,
      noBalls,
      byes,
      legByes,
    },
    runRate: calculateRunRate(totalRuns, legalBalls),
    batting,
    bowling,
    partnerships,
    fallOfWickets,
    recentOvers,
  };
}
