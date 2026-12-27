import type {
  CricketDataProvider,
  ProviderBallDTO,
  ProviderMatchDTO,
  ProviderSeriesDTO,
  ProviderStandingDTO,
  ProviderStatus,
} from './cricketDataProvider.js';

/**
 * Safe default provider when CRICKET_DATA_API_KEY is not configured.
 * Explicitly reports unconfigured status and never invents fake matches or scrapes unauthorized sources.
 */
export class UnconfiguredCricketProvider implements CricketDataProvider {
  readonly name = 'none';

  isConfigured(): boolean {
    return false;
  }

  getStatus(): ProviderStatus {
    return {
      name: this.name,
      configured: false,
      reason:
        'No real cricket data provider credentials configured. Set CRICKET_DATA_PROVIDER, CRICKET_DATA_API_KEY, and CRICKET_DATA_BASE_URL to enable live fixture, scorecard, and standings sync. The explicitly labelled demo match remains active.',
    };
  }

  async getSeries(): Promise<ProviderSeriesDTO[]> {
    return [];
  }

  async getFixtures(): Promise<ProviderMatchDTO[]> {
    return [];
  }

  async getLiveMatches(): Promise<ProviderMatchDTO[]> {
    return [];
  }

  async getMatchCommentary(): Promise<ProviderBallDTO[]> {
    return [];
  }

  async getSeriesStandings(): Promise<ProviderStandingDTO[]> {
    return [];
  }
}
