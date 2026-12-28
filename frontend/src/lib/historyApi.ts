import { ApiError, apiRequest } from './api';

export type HistGender = 'male' | 'female';
export type HistCompetitionScope = 'INTL' | 'IPL' | 'DOMESTIC_T20' | 'OTHER';
export type HistFormat = 'Test' | 'ODI' | 'T20I' | 'T20' | 'ODM' | 'MDM' | 'ListA' | 'FC' | 'Other';
export type HistRecordMetric =
  | 'runs'
  | 'wickets'
  | 'hundreds'
  | 'fifties'
  | 'sixes'
  | 'fours'
  | 'high_score'
  | 'five_fers';

export const HIST_DEFAULT_LIMIT = 20;
export const HIST_MAX_LIMIT = 50;
export const HIST_MAX_OFFSET = 5000;

export interface HistoryTableAvailability {
  hist_players: boolean;
  hist_career_stats: boolean;
  hist_season_stats: boolean;
  hist_competition_records: boolean;
  hist_metadata: boolean;
}

export interface HistoryDatasetStatus {
  available: boolean;
  datasetName: string | null;
  datasetVersion: string | null;
  license: string | null;
  attribution: string | null;
  coverageFrom: string | null;
  coverageTo: string | null;
  importedAt: string | null;
  isComplete: boolean;
  tables: HistoryTableAvailability;
  coverageNote: string;
}

export interface HistoryPagination {
  limit: number;
  offset: number;
  count: number;
  hasMore: boolean;
}

export interface HistoricalPlayer {
  id: string;
  name: string;
  normalizedName: string;
  country: string | null;
  formats: string[];
}

export interface HistoricalStatLine {
  matches: number;
  innings: number;
  notOuts: number;
  dismissals: number;
  runs: number;
  ballsFaced: number;
  highScore: number;
  highScoreNotOut: boolean;
  highScoreDisplay: string;
  hundreds: number;
  fifties: number;
  fours: number;
  sixes: number;
  ducks: number;
  battingAvg: number | null;
  strikeRate: number | null;
  bowlInnings: number;
  legalBalls: number;
  runsConceded: number;
  wickets: number;
  fourFers: number;
  fiveFers: number;
  bestBowlingWkts: number;
  bestBowlingRuns: number;
  bestBowlingDisplay: string | null;
  bowlingAvg: number | null;
  economy: number | null;
  bowlingSr: number | null;
}

export interface HistoricalCareerRow extends HistoricalStatLine {
  playerId: string;
  format: string;
  competitionScope: HistCompetitionScope;
  gender: HistGender;
}

export interface HistoricalSeasonRow extends HistoricalStatLine {
  playerId: string;
  seasonYear: number;
  format: string;
  competition: string;
  gender: HistGender;
}

export interface HistoricalRecordRow {
  competition: string;
  gender: HistGender;
  metric: HistRecordMetric;
  rank: number;
  playerId: string;
  playerName: string;
  country: string | null;
  value: number;
  seasonYear: number | null;
}

export interface HistoricalLeaderboardRow {
  rank: number;
  playerId: string;
  playerName: string;
  country: string | null;
  competitionScope?: HistCompetitionScope;
  seasonYear?: number;
  competition?: string;
  format: string;
  gender: HistGender;
  matches: number;
  innings?: number;
  runs?: number;
  ballsFaced?: number;
  highScore?: string;
  hundreds?: number;
  fifties?: number;
  battingAvg?: number | null;
  strikeRate?: number | null;
  bowlInnings?: number;
  wickets?: number;
  legalBalls?: number;
  runsConceded?: number;
  bestBowling?: string | null;
  bowlingAvg?: number | null;
  economy?: number | null;
  bowlingSr?: number | null;
}

export interface HistoryPlayersResponse {
  players: HistoricalPlayer[];
  pagination: HistoryPagination;
  meta: HistoryDatasetStatus;
}

export interface HistoryPlayerProfileResponse {
  player: HistoricalPlayer;
  career: HistoricalCareerRow[];
  meta: HistoryDatasetStatus;
}

export interface HistoryPlayerCareerResponse {
  player: HistoricalPlayer;
  filters: { format?: string; scope?: string; gender?: string };
  career: HistoricalCareerRow[];
  meta: HistoryDatasetStatus;
}

export interface HistoryPlayerSeasonsResponse {
  player: HistoricalPlayer;
  filters: { format?: string; competition?: string; seasonYear?: number; gender?: string; limit: number; offset: number };
  seasons: HistoricalSeasonRow[];
  pagination: HistoryPagination;
  meta: HistoryDatasetStatus;
}

export interface HistoryRecordsResponse {
  filters: { competition: string; gender: HistGender; metric: HistRecordMetric };
  records: HistoricalRecordRow[];
  pagination: HistoryPagination;
  meta: HistoryDatasetStatus;
}

export interface HistoryLeaderboardResponse {
  mode: 'career' | 'season';
  type: 'batting' | 'bowling';
  filters: Record<string, string | number>;
  leaders: HistoricalLeaderboardRow[];
  pagination: HistoryPagination;
  meta: HistoryDatasetStatus;
}

export interface HistoryCompareResponse {
  filters: { format: string; scope: string; gender: string };
  playerA: { query: string; player: HistoricalPlayer | null; stats: HistoricalCareerRow[] };
  playerB: { query: string; player: HistoricalPlayer | null; stats: HistoricalCareerRow[] };
  meta: HistoryDatasetStatus;
}

export type HistoryErrorKind = 'unavailable_503' | 'not_found_404' | 'bad_request_400' | 'network' | 'unknown';

export function classifyHistoryError(err: unknown): { kind: HistoryErrorKind; message: string; status: number | null } {
  if (err instanceof ApiError) {
    if (err.status === 503) {
      return {
        kind: 'unavailable_503',
        status: 503,
        message: 'The historical cricket archive is not currently connected in this environment.',
      };
    }
    if (err.status === 404) {
      return {
        kind: 'not_found_404',
        status: 404,
        message: err.message || 'The requested historical record was not found.',
      };
    }
    if (err.status === 400) {
      return {
        kind: 'bad_request_400',
        status: 400,
        message: err.message || 'Invalid filter or search parameter.',
      };
    }
    return {
      kind: 'unknown',
      status: err.status,
      message: err.message || `Historical API request failed (${err.status}).`,
    };
  }
  if (err instanceof TypeError) {
    return {
      kind: 'network',
      status: null,
      message: 'Unable to reach the historical cricket API. Check your connection and try again.',
    };
  }
  return {
    kind: 'unknown',
    status: null,
    message: err instanceof Error ? err.message : 'Unable to load historical statistics.',
  };
}

export function shouldRetryHistoryQuery(failureCount: number, err: unknown): boolean {
  if (err instanceof ApiError && (err.status === 400 || err.status === 404 || err.status === 503)) {
    return false;
  }
  return failureCount < 1;
}

export function clampLimit(limit?: number): number {
  if (!limit || !Number.isFinite(limit)) return HIST_DEFAULT_LIMIT;
  return Math.min(HIST_MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

export function clampOffset(offset?: number): number {
  if (!offset || !Number.isFinite(offset)) return 0;
  return Math.min(HIST_MAX_OFFSET, Math.max(0, Math.trunc(offset)));
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    sp.set(k, String(v));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

export function formatDecimal(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  return val.toFixed(digits);
}

export function formatOversFromBalls(legalBalls: number | null | undefined): string {
  if (legalBalls === null || legalBalls === undefined || !Number.isFinite(legalBalls) || legalBalls < 0) return '0.0';
  const total = Math.trunc(legalBalls);
  return `${Math.floor(total / 6)}.${total % 6}`;
}

export function formatScopeLabel(scope: HistCompetitionScope | string): string {
  switch (scope) {
    case 'INTL':
      return 'International';
    case 'IPL':
      return 'IPL';
    case 'DOMESTIC_T20':
      return 'Domestic T20';
    case 'OTHER':
      return 'Other';
    default:
      return scope;
  }
}

export function formatMetricLabel(metric: HistRecordMetric): string {
  const map: Record<HistRecordMetric, string> = {
    runs: 'Runs',
    wickets: 'Wickets',
    hundreds: 'Hundreds (100s)',
    fifties: 'Fifties (50s)',
    sixes: 'Sixes',
    fours: 'Fours',
    high_score: 'Highest Score',
    five_fers: '5-Wicket Hauls',
  };
  return map[metric];
}

// ============================================================
// API Functions (reusing `apiRequest` + `API_BASE_URL`)
// ============================================================

export function getHistoryStatus(): Promise<HistoryDatasetStatus> {
  return apiRequest<HistoryDatasetStatus>('/api/history/status');
}

export function searchHistoryPlayers(params: {
  q?: string;
  country?: string;
  format?: HistFormat | '';
  limit?: number;
  offset?: number;
}): Promise<HistoryPlayersResponse> {
  return apiRequest<HistoryPlayersResponse>(
    `/api/history/players${buildQuery({
      q: params.q?.trim(),
      country: params.country?.trim(),
      format: params.format || undefined,
      limit: clampLimit(params.limit),
      offset: clampOffset(params.offset),
    })}`
  );
}

export function getHistoryPlayer(id: string): Promise<HistoryPlayerProfileResponse> {
  return apiRequest<HistoryPlayerProfileResponse>(`/api/history/players/${encodeURIComponent(id.trim())}`);
}

export function getHistoryPlayerCareer(
  id: string,
  filters: { format?: HistFormat | ''; scope?: HistCompetitionScope | ''; gender?: HistGender | '' } = {}
): Promise<HistoryPlayerCareerResponse> {
  return apiRequest<HistoryPlayerCareerResponse>(
    `/api/history/players/${encodeURIComponent(id.trim())}/career${buildQuery({
      format: filters.format || undefined,
      scope: filters.scope || undefined,
      gender: filters.gender || undefined,
    })}`
  );
}

export function getHistoryPlayerSeasons(
  id: string,
  filters: {
    format?: HistFormat | '';
    competition?: string;
    seasonYear?: number | '';
    gender?: HistGender | '';
    limit?: number;
    offset?: number;
  } = {}
): Promise<HistoryPlayerSeasonsResponse> {
  return apiRequest<HistoryPlayerSeasonsResponse>(
    `/api/history/players/${encodeURIComponent(id.trim())}/seasons${buildQuery({
      format: filters.format || undefined,
      competition: filters.competition?.trim(),
      seasonYear: filters.seasonYear || undefined,
      gender: filters.gender || undefined,
      limit: clampLimit(filters.limit ?? 15),
      offset: clampOffset(filters.offset),
    })}`
  );
}

export function getHistoryRecords(params: {
  competition: string;
  gender: HistGender;
  metric: HistRecordMetric;
  limit?: number;
  offset?: number;
}): Promise<HistoryRecordsResponse> {
  return apiRequest<HistoryRecordsResponse>(
    `/api/history/records${buildQuery({
      competition: params.competition.trim(),
      gender: params.gender,
      metric: params.metric,
      limit: clampLimit(params.limit ?? 20),
      offset: clampOffset(params.offset),
    })}`
  );
}

export function getHistoryLeaderboard(
  type: 'batting' | 'bowling',
  params: {
    scope?: HistCompetitionScope | '';
    format?: HistFormat | '';
    competition?: string;
    seasonYear?: number | '';
    gender: HistGender;
    limit?: number;
    offset?: number;
  }
): Promise<HistoryLeaderboardResponse> {
  return apiRequest<HistoryLeaderboardResponse>(
    `/api/history/leaderboards/${type}${buildQuery({
      scope: params.seasonYear ? undefined : params.scope || undefined,
      format: params.format || undefined,
      competition: params.seasonYear ? params.competition?.trim() : undefined,
      seasonYear: params.seasonYear || undefined,
      gender: params.gender,
      limit: clampLimit(params.limit ?? 20),
      offset: clampOffset(params.offset),
    })}`
  );
}

export function compareHistoryPlayers(params: {
  playerA: string;
  playerB: string;
  format?: HistFormat | '';
  scope?: HistCompetitionScope | '';
  gender?: HistGender | '';
}): Promise<HistoryCompareResponse> {
  return apiRequest<HistoryCompareResponse>(
    `/api/history/compare${buildQuery({
      playerA: params.playerA.trim(),
      playerB: params.playerB.trim(),
      format: params.format || undefined,
      scope: params.scope || undefined,
      gender: params.gender || undefined,
    })}`
  );
}
