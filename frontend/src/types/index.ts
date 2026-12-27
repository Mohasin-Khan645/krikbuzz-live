export type Role = 'fan' | 'admin';

export interface User {
  id: string;
  name: string;
  email: string;
  role: Role;
  createdAt?: string;
}

export interface TeamInfo {
  name: string;
  short: string;
  flag: string;
}

export interface AICommentary {
  text: string;
  status: 'pending' | 'generated' | 'fallback' | 'unavailable';
  provider: string;
  error?: string | null;
}

export interface BallEvent {
  id: string;
  matchId: string;
  inningsNumber: number;
  seq: number;
  overNumber: number;
  ballInOver: number;
  overLabel: string;
  oversAfter: string;
  isLegal: boolean;
  batterName: string;
  nonStrikerName: string;
  bowlerName: string;
  runsOffBat: number;
  extraRuns: number;
  extraType: 'none' | 'wide' | 'noball' | 'bye' | 'legbye';
  totalRuns: number;
  isBoundary: boolean;
  isWicket: boolean;
  wicketType: string | null;
  dismissedBatter: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  legalBallsAfter: number;
  chipLabel: string;
  shortCommentary: string;
  aiCommentary?: AICommentary | null;
  createdAt: string;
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
    extraType: string;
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

export type DataSourceType = 'CRICKETDATA' | 'ADMIN_MANAGED' | 'SIMULATED_DEMO';

export type MatchStatusValue = 'upcoming' | 'live' | 'completed' | 'abandoned' | 'cancelled' | 'postponed';

export interface ScoreSummaryItem {
  inningLabel: string;
  runs: number;
  wickets: number;
  overs: number;
  legalBalls?: number | null;
}

export interface MatchListItem {
  id: string;
  title: string;
  seriesId?: string | null;
  seriesName: string;
  category?: string;
  matchNumber?: string | null;
  venue: string;
  format: string;
  oversLimit: number;
  isDemo: boolean;
  sourceType?: DataSourceType;
  bbbEnabled?: boolean;
  providerAttribution?: string | null;
  status: MatchStatusValue;
  statusText?: string | null;
  scoreSummary?: ScoreSummaryItem[];
  scheduledAt?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  teamA: TeamInfo;
  teamB: TeamInfo;
  tossWinner: string;
  tossDecision: string;
  resultText: string | null;
  currentSeq: number;
  currentInnings: number;
  targetRuns: number | null;
  cycleCount: number;
  providerName?: string | null;
  lastSyncedAt?: string | null;
  updatedAt: string;
  liveScore: string | null;
}

export interface SeriesItem {
  id: string;
  name: string;
  shortName: string;
  category: string;
  format: string;
  status: 'upcoming' | 'live' | 'completed' | string;
  isPopular: boolean;
  isDemo: boolean;
  startDate: string | null;
  endDate: string | null;
  matchCount: number;
  hasStandings: boolean;
  lastSyncedAt: string | null;
}

export interface StandingItem {
  id?: string;
  groupName: string;
  position: number;
  team: {
    id: string;
    name: string;
    shortName: string;
    flagCode: string;
  };
  played: number;
  won: number;
  lost: number;
  tied: number;
  noResult: number;
  points: number;
  netRunRate: number;
}

export interface SeriesDetail extends Omit<SeriesItem, 'matchCount' | 'hasStandings'> {
  matches: Array<{
    id: string;
    title: string;
    matchNumber: string | null;
    venue: string;
    format: string;
    status: MatchStatusValue;
    statusText?: string | null;
    isDemo: boolean;
    sourceType?: DataSourceType;
    providerAttribution?: string | null;
    scheduledAt: string | null;
    resultText: string | null;
    teamA: TeamInfo;
    teamB: TeamInfo;
    liveScore: string | null;
  }>;
  standings: StandingItem[];
}

export interface TeamDirectoryItem {
  id: string;
  name: string;
  shortName: string;
  flagCode: string;
  country: string | null;
  isInternational: boolean;
}

export interface ProviderStatusInfo {
  name: string;
  configured: boolean;
  reason?: string;
}

export interface MatchDetail {
  id: string;
  title: string;
  seriesName: string;
  venue: string;
  format: string;
  oversLimit: number;
  isDemo: boolean;
  sourceType?: DataSourceType;
  bbbEnabled?: boolean;
  providerAttribution?: string | null;
  status: MatchStatusValue;
  statusText?: string | null;
  scoreSummary?: ScoreSummaryItem[];
  teamA: TeamInfo;
  teamB: TeamInfo;
  tossWinner: string;
  tossDecision: string;
  resultText: string | null;
  currentSeq: number;
  currentInnings: number;
  currentOver: number;
  legalBallsInCurrentOver: number;
  targetRuns: number | null;
  requiredRunRate: number | null;
  cycleCount: number;
  activeState: {
    striker: string;
    nonStriker: string;
    bowler: string;
  } | null;
  updatedAt: string;
  scorecards: InningsScorecard[];
  latestBall: BallEvent | null;
  recentBalls: BallEvent[];
  totalBallsStored: number;
}

export interface PredictionItem {
  id: string;
  innings: number;
  over: number;
  bucket: '0-5' | '6-10' | '11+';
  createdAt: string;
  result: {
    actualRuns: number;
    actualBucket: '0-5' | '6-10' | '11+';
    pointsAwarded: number;
    scoredAt: string;
  } | null;
}

export interface OverStatus {
  currentInnings: number;
  currentOver: number;
  legalBallsInCurrentOver: number;
  nextPredictableOver: number;
  matchStatus: string;
}

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  name: string;
  points: number;
  predictionsCount: number;
  scoredCount: number;
  exactHits: number;
  adjacentHits: number;
}

export interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  content: string;
  createdAt: string;
}

export interface AdminOverview {
  system: {
    status: string;
    uptimeSeconds: number;
    nodeVersion: string;
    eventBusMode: string;
    aiConfigured: boolean;
    aiModel: string;
    simulatorIntervalMs: number;
  };
  simulator: {
    healthy: boolean;
    secondsSinceLastBall: number | null;
    latestSeq: number;
    lastBallAt: string | null;
  };
  realtime: {
    totalConnected: number;
    byMatch: Record<string, number>;
  };
  users: { total: number };
  matches: Array<{
    id: string;
    title: string;
    status: string;
    isDemo: boolean;
    sourceType?: DataSourceType;
    teamAShort?: string;
    teamBShort?: string;
    scheduledAt?: string | null;
    currentSeq: number;
    currentInnings: number;
    cycleCount: number;
    updatedAt: string;
  }>;
  commentaryStats: Record<string, number>;
  recentEvents: Array<{
    id: string;
    matchId: string;
    type: string;
    severity: string;
    message: string;
    createdAt: string;
  }>;
  recentErrors: Array<{
    id: string;
    matchId: string;
    type: string;
    severity: string;
    message: string;
    createdAt: string;
  }>;
}

export interface AdminProviderStatus {
  provider: {
    name: string;
    enabled: boolean;
    mode: string;
    syncIntervalMs: number;
    reason: string | null;
  };
  quota: {
    provider: string;
    dateUtc: string;
    usedToday: number;
    providerHitsToday: number | null;
    providerHitsLimit: number | null;
    hardLimit: number;
    remaining: number;
    blocked: boolean;
    backingStore: string;
  };
  lastSuccess: {
    syncType: string;
    recordsProcessed: number;
    durationMs: number;
    at: string;
  } | null;
  lastError: {
    syncType: string;
    message: string | null;
    at: string;
  } | null;
  matches: {
    total: number;
    bbbEnabledCount: number;
    items: Array<{ id: string; title: string; status: string; bbbEnabled: boolean }>;
  };
}
