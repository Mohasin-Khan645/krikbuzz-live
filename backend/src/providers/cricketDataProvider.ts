export interface ProviderTeamDTO {
  providerId: string;
  name: string;
  shortName: string;
  flagCode?: string;
  country?: string;
  isInternational?: boolean;
}

export interface ProviderSeriesDTO {
  providerId: string;
  name: string;
  shortName: string;
  category: 'international' | 'league' | 'domestic';
  format: string;
  startDate?: string;
  endDate?: string;
  status: 'upcoming' | 'live' | 'completed';
  isPopular?: boolean;
}

export interface ProviderMatchDTO {
  providerId: string;
  title: string;
  seriesProviderId?: string;
  seriesName: string;
  category: 'international' | 'league' | 'domestic';
  matchNumber?: string;
  venue: string;
  format: string;
  oversLimit: number;
  status: 'upcoming' | 'live' | 'completed' | 'abandoned' | 'cancelled' | 'postponed';
  statusText?: string;
  scheduledAt?: string;
  startedAt?: string;
  completedAt?: string;
  teamA: ProviderTeamDTO;
  teamB: ProviderTeamDTO;
  tossWinner?: string;
  tossDecision?: string;
  resultText?: string;
  targetRuns?: number;
  bbbEnabled?: boolean;
  fantasyEnabled?: boolean;
  hasSquad?: boolean;
  scoreSummary?: Array<{
    inningLabel: string;
    runs: number;
    wickets: number;
    overs: number;
    legalBalls: number | null;
  }>;
}

export interface ProviderBallDTO {
  seq: number;
  inningsNumber: number;
  battingTeamShort: string;
  bowlingTeamShort: string;
  overNumber: number;
  ballInOver: number;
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
  wicketType?: string;
  dismissedBatter?: string;
  scoreAfter: number;
  wicketsAfter: number;
  legalBallsAfter: number;
  shortCommentary: string;
  timestamp?: string;
}

export interface ProviderStandingDTO {
  seriesProviderId: string;
  groupName: string;
  team: ProviderTeamDTO;
  played: number;
  won: number;
  lost: number;
  tied: number;
  noResult: number;
  points: number;
  netRunRate: number;
  position: number;
}

export interface ProviderStatus {
  name: string;
  configured: boolean;
  reason?: string;
}

/**
 * Provider-independent cricket data contract.
 * Implementations MUST connect to an authorized, licensed cricket API via env vars.
 * Never scrape unauthorized sites or fabricate live match results.
 */
export interface CricketDataProvider {
  readonly name: string;
  isConfigured(): boolean;
  getStatus(): ProviderStatus;
  getSeries(): Promise<ProviderSeriesDTO[]>;
  getFixtures(): Promise<ProviderMatchDTO[]>;
  getLiveMatches(): Promise<ProviderMatchDTO[]>;
  getMatchCommentary(matchProviderId: string, sinceSeq?: number): Promise<ProviderBallDTO[]>;
  getSeriesStandings(seriesProviderId: string): Promise<ProviderStandingDTO[]>;
}
