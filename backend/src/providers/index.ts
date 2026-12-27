import { env } from '../config/env.js';
import type {
  CricketDataProvider,
  ProviderBallDTO,
  ProviderMatchDTO,
  ProviderSeriesDTO,
  ProviderStandingDTO,
  ProviderStatus,
} from './cricketDataProvider.js';
import { fetchJsonWithRetry } from './httpClient.js';
import { CricketDataOrgProvider } from './cricketDataOrgProvider.js';
import { UnconfiguredCricketProvider } from './unconfiguredProvider.js';

/**
 * Generic JSON adapter for any authorized cricket data REST gateway that implements
 * the normalized Krikbuzz provider contract:
 *   GET {BASE_URL}/series
 *   GET {BASE_URL}/fixtures
 *   GET {BASE_URL}/matches/live
 *   GET {BASE_URL}/matches/:id/commentary?since=SEQ
 *   GET {BASE_URL}/series/:id/standings
 * Authentication is passed strictly server-side via `Authorization: Bearer <CRICKET_DATA_API_KEY>`.
 */
class GenericRestCricketProvider implements CricketDataProvider {
  readonly name: string;
  private baseUrl: string;
  private apiKey: string;

  constructor(name: string, baseUrl: string, apiKey: string) {
    this.name = name;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey.trim();
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.apiKey);
  }

  getStatus(): ProviderStatus {
    return {
      name: this.name,
      configured: this.isConfigured(),
      ...(this.isConfigured() ? {} : { reason: 'Missing CRICKET_DATA_BASE_URL or CRICKET_DATA_API_KEY' }),
    };
  }

  private headers() {
    return { Authorization: `Bearer ${this.apiKey}` };
  }

  async getSeries(): Promise<ProviderSeriesDTO[]> {
    const res = await fetchJsonWithRetry<{ series?: ProviderSeriesDTO[] }>(
      `${this.baseUrl}/series`,
      { headers: this.headers() }
    );
    return res.series ?? [];
  }

  async getFixtures(): Promise<ProviderMatchDTO[]> {
    const res = await fetchJsonWithRetry<{ matches?: ProviderMatchDTO[] }>(
      `${this.baseUrl}/fixtures`,
      { headers: this.headers() }
    );
    return res.matches ?? [];
  }

  async getLiveMatches(): Promise<ProviderMatchDTO[]> {
    const res = await fetchJsonWithRetry<{ matches?: ProviderMatchDTO[] }>(
      `${this.baseUrl}/matches/live`,
      { headers: this.headers() }
    );
    return res.matches ?? [];
  }

  async getMatchCommentary(matchProviderId: string, sinceSeq = 0): Promise<ProviderBallDTO[]> {
    const res = await fetchJsonWithRetry<{ balls?: ProviderBallDTO[] }>(
      `${this.baseUrl}/matches/${encodeURIComponent(matchProviderId)}/commentary?since=${sinceSeq}`,
      { headers: this.headers() }
    );
    return res.balls ?? [];
  }

  async getSeriesStandings(seriesProviderId: string): Promise<ProviderStandingDTO[]> {
    const res = await fetchJsonWithRetry<{ standings?: ProviderStandingDTO[] }>(
      `${this.baseUrl}/series/${encodeURIComponent(seriesProviderId)}/standings`,
      { headers: this.headers() }
    );
    return res.standings ?? [];
  }
}

let cachedProvider: CricketDataProvider | null = null;

export function getCricketDataProvider(): CricketDataProvider {
  if (cachedProvider) return cachedProvider;
  const providerName = (env.CRICKET_DATA_PROVIDER || 'none').trim().toLowerCase();
  const resolvedKey = (env.CRICKETDATA_API_KEY || env.CRICKET_DATA_API_KEY || '').trim();

  if ((providerName === 'cricketdata' || providerName === 'cricapi') && resolvedKey) {
    cachedProvider = new CricketDataOrgProvider({
      apiKey: resolvedKey,
      baseUrl: env.CRICKET_DATA_BASE_URL.trim() || 'https://api.cricapi.com/v1',
      hardLimit: env.CRICKETDATA_DAILY_HARD_LIMIT,
    });
    return cachedProvider;
  }

  if (providerName !== 'none' && resolvedKey && env.CRICKET_DATA_BASE_URL.trim()) {
    cachedProvider = new GenericRestCricketProvider(
      providerName,
      env.CRICKET_DATA_BASE_URL.trim(),
      resolvedKey
    );
    return cachedProvider;
  }
  cachedProvider = new UnconfiguredCricketProvider();
  return cachedProvider;
}

export function resetProviderCacheForTest(): void {
  cachedProvider = null;
}
