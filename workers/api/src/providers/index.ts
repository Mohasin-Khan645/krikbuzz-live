import type { Env } from '../types/env.js';
import { CricketDataOrgProvider } from './cricketDataOrgProvider.js';
import { UnconfiguredCricketProvider, type CricketDataProvider } from './cricketDataProvider.js';

export function getCricketDataProvider(env: Env): CricketDataProvider {
  const mode = (env.CRICKET_DATA_PROVIDER ?? 'none').trim().toLowerCase();
  const hasKey = Boolean((env.CRICKETDATA_API_KEY ?? '').trim());
  if ((mode === 'cricketdata' || mode === 'cricapi') && hasKey) {
    return new CricketDataOrgProvider(env);
  }
  return new UnconfiguredCricketProvider();
}
