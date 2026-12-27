import { cacheGet, cacheSet } from '../lib/cache.js';
import { logger } from '../lib/logger.js';
import { reconcileProviderReportedQuota, reserveProviderHit } from '../lib/providerQuota.js';
import {
  normalizeMatchStatus,
  parseProviderUtcTimestamp,
  type NormalizedMatchStatus,
} from '../services/matchStatus.js';
import type {
  CricketDataProvider,
  ProviderBallDTO,
  ProviderMatchDTO,
  ProviderSeriesDTO,
  ProviderStandingDTO,
  ProviderStatus,
} from './cricketDataProvider.js';

export const CRICKETDATA_CACHE_TTLS = {
  currentMatchesSeconds: 300, // 5 min (live match discovery)
  fixturesSeconds: 1800, // 30 min (upcoming fixtures)
  seriesSeconds: 86400, // 24 h (series metadata)
  liveMatchDetailSeconds: 300, // 5 min (live match info / scorecard)
  completedMatchDetailSeconds: 86400, // 24 h (completed match info / scorecard)
} as const;

interface CricApiInfo {
  hitsToday?: number;
  hitsUsed?: number;
  hitsLimit?: number;
  totalRows?: number;
  offsetRows?: number;
  cache?: number;
}

interface CricApiEnvelope<T> {
  status?: string;
  reason?: string;
  data?: T;
  info?: CricApiInfo;
}

interface CricApiTeamInfo {
  name?: string;
  shortname?: string;
  img?: string;
}

interface CricApiScore {
  r?: number | null;
  w?: number | null;
  o?: number | string | null;
  inning?: string;
}

interface CricApiMatch {
  id?: string;
  name?: string;
  matchType?: string;
  status?: string;
  venue?: string;
  date?: string;
  dateTimeGMT?: string;
  teams?: string[];
  teamInfo?: CricApiTeamInfo[];
  score?: CricApiScore[] | null;
  series_id?: string;
  fantasyEnabled?: boolean;
  bbbEnabled?: boolean;
  hasSquad?: boolean;
  matchStarted?: boolean;
  matchEnded?: boolean;
}

interface CricApiSeries {
  id?: string;
  name?: string;
  startDate?: string;
  endDate?: string;
  odi?: number;
  t20?: number;
  test?: number;
  matches?: number;
}

/**
 * Strips the top-level `apikey` echoed by CricketData responses BEFORE
 * any caller can log, cache, persist, or forward the payload.
 */
export function stripProviderApiKey<T extends object>(payload: T): Omit<T, 'apikey'> {
  if (!payload || typeof payload !== 'object') return payload as Omit<T, 'apikey'>;
  const copy = { ...(payload as Record<string, unknown>) };
  delete copy.apikey;
  return copy as Omit<T, 'apikey'>;
}

/**
 * Converts decimal cricket overs (e.g. `14.2`) to integer legal balls (`86`).
 * Avoids floating-point rounding bugs (`14.2 % 1` = `0.1999999999999993`) and
 * validates that the ball digit is strictly `0..5`.
 * Returns `null` for missing or invalid values.
 */
export function oversDecimalToLegalBalls(overs: number | string | null | undefined): number | null {
  if (overs === null || overs === undefined || overs === '') return null;
  const str = String(overs).trim();
  const match = str.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;

  const completedOvers = Number(match[1]);
  const ballPart = match[2] ?? '0';
  if (!Number.isSafeInteger(completedOvers) || completedOvers < 0) return null;

  // Reject multi-digit fractional balls other than trailing zero (e.g. 14.20 -> 2)
  const trimmedFrac = ballPart.replace(/0+$/, '');
  if (trimmedFrac.length > 1) return null;
  const ballsInOver = trimmedFrac === '' ? 0 : Number(trimmedFrac);
  if (ballsInOver < 0 || ballsInOver > 5) return null;

  return completedOvers * 6 + ballsInOver;
}

/**
 * Produces a deterministic uppercase 2–4 char team code when provider omits `shortname`.
 */
export function deriveTeamShortName(name: string | undefined | null, explicitShort?: string | null): string {
  const cleanExplicit = (explicitShort ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleanExplicit.length >= 2 && cleanExplicit.length <= 5) {
    return cleanExplicit;
  }

  const cleanName = (name ?? '').trim();
  if (!cleanName) return 'TBD';

  const words = cleanName
    .split(/\s+/)
    .map((w) => w.replace(/[^A-Za-z0-9]/g, ''))
    .filter(Boolean);

  if (words.length >= 2) {
    const initials = words.map((w) => w[0]).join('').toUpperCase().slice(0, 4);
    if (initials.length >= 2) return initials;
  }

  return (words[0] ?? cleanName.replace(/[^A-Za-z0-9]/g, '')).toUpperCase().slice(0, 3) || 'TBD';
}

/**
 * Cleans inconsistent provider innings labels like `"uzbekistan Inning 1"` or `"Thailand,Uzbekistan Inning 1"`.
 */
export function normalizeInningsLabel(
  rawInning: string | undefined | null,
  teamAName: string,
  teamBName: string,
  index: number
): string {
  const trimmed = (rawInning ?? '').trim();
  if (!trimmed) {
    return `Innings ${index + 1}`;
  }
  const inningMatch = trimmed.match(/inning\s*(\d+)/i);
  const innNum = inningMatch ? inningMatch[1] : String(index + 1);

  // Extract team prefix before comma or "Inning"
  const prefix = trimmed.replace(/,.*$/, '').replace(/\s*inning\s*\d+.*$/i, '').trim();
  const matchedTeam = [teamAName, teamBName].find(
    (t) => t && prefix && t.toLowerCase() === prefix.toLowerCase()
  );
  const teamLabel = matchedTeam ?? (prefix ? prefix.charAt(0).toUpperCase() + prefix.slice(1) : `Team ${index + 1}`);
  return `${teamLabel} Innings ${innNum}`;
}

function mapMatchFormat(matchType?: string): { format: string; oversLimit: number } {
  const t = (matchType ?? '').toLowerCase().trim();
  if (t === 'odi') return { format: 'ODI', oversLimit: 50 };
  if (t === 'test') return { format: 'Test', oversLimit: 90 };
  if (t === 't10') return { format: 'T10', oversLimit: 10 };
  return { format: 'T20', oversLimit: 20 };
}

function determineCategory(matchType?: string, name?: string): 'international' | 'league' | 'domestic' {
  const text = `${matchType ?? ''} ${name ?? ''}`.toLowerCase();
  if (/(t20i|odi|test|international|tour of|world cup|champions trophy|asia cup)/i.test(text)) {
    return 'international';
  }
  if (/(ipl|bbl|psl|cpl|sa20|ilt20|hundred|mlc|premier league|super league)/i.test(text)) {
    return 'league';
  }
  return 'domestic';
}

function determineStatus(m: CricApiMatch): NormalizedMatchStatus {
  return normalizeMatchStatus({
    statusText: m.status,
    matchStarted: m.matchStarted,
    matchEnded: m.matchEnded,
  });
}

export function normalizeCricketDataMatch(m: CricApiMatch): ProviderMatchDTO | null {
  const providerId = (m.id ?? '').trim();
  if (!providerId) return null;

  const teamAName = (m.teams?.[0] ?? m.teamInfo?.[0]?.name ?? 'Team A').trim();
  const teamBName = (m.teams?.[1] ?? m.teamInfo?.[1]?.name ?? 'Team B').trim();

  const teamAInfo = m.teamInfo?.find((t) => t.name?.toLowerCase() === teamAName.toLowerCase()) ?? m.teamInfo?.[0];
  const teamBInfo = m.teamInfo?.find((t) => t.name?.toLowerCase() === teamBName.toLowerCase()) ?? m.teamInfo?.[1];

  const teamAShort = deriveTeamShortName(teamAName, teamAInfo?.shortname);
  const teamBShort = deriveTeamShortName(teamBName, teamBInfo?.shortname);
  const { format, oversLimit } = mapMatchFormat(m.matchType);
  const status = determineStatus(m);
  const category = determineCategory(m.matchType, m.name);

  const scoreSummary = Array.isArray(m.score)
    ? m.score.map((s, idx) => {
        const oversNum = typeof s.o === 'number' ? s.o : Number(s.o ?? 0);
        return {
          inningLabel: normalizeInningsLabel(s.inning, teamAName, teamBName, idx),
          runs: typeof s.r === 'number' && Number.isFinite(s.r) ? Math.max(0, Math.floor(s.r)) : 0,
          wickets: typeof s.w === 'number' && Number.isFinite(s.w) ? Math.max(0, Math.min(10, Math.floor(s.w))) : 0,
          overs: Number.isFinite(oversNum) && oversNum >= 0 ? oversNum : 0,
          legalBalls: oversDecimalToLegalBalls(s.o),
        };
      })
    : [];

  const title = (m.name ?? `${teamAName} vs ${teamBName}`).trim();
  const titleParts = title.split(',').map((p) => p.trim()).filter(Boolean);
  let seriesName = 'CricketData.org Feed';
  if (titleParts.length >= 2) {
    const lastPart = titleParts[titleParts.length - 1];
    if (/^\d{4}(?:-\d{2,4})?$/.test(lastPart) && titleParts.length >= 3) {
      seriesName = `${titleParts[titleParts.length - 2]}, ${lastPart}`;
    } else {
      seriesName = lastPart;
    }
  }
  const scheduledAt = parseProviderUtcTimestamp(m.dateTimeGMT, m.date);
  const statusText = (m.status ?? '').trim() || undefined;
  const isFinalResult =
    status === 'completed' ||
    status === 'abandoned' ||
    status === 'cancelled' ||
    status === 'postponed';

  return {
    providerId,
    title,
    seriesProviderId: m.series_id?.trim() || undefined,
    seriesName,
    category,
    venue: (m.venue ?? 'Venue TBA').trim(),
    format,
    oversLimit,
    status,
    statusText,
    scheduledAt: scheduledAt && !Number.isNaN(Date.parse(scheduledAt)) ? scheduledAt : undefined,
    teamA: {
      providerId: teamAShort.toLowerCase(),
      name: teamAName,
      shortName: teamAShort,
      flagCode: '',
      isInternational: category === 'international',
    },
    teamB: {
      providerId: teamBShort.toLowerCase(),
      name: teamBName,
      shortName: teamBShort,
      flagCode: '',
      isInternational: category === 'international',
    },
    resultText: isFinalResult ? (statusText ?? status.charAt(0).toUpperCase() + status.slice(1)) : undefined,
    bbbEnabled: m.bbbEnabled === true,
    fantasyEnabled: m.fantasyEnabled === true,
    hasSquad: m.hasSquad === true,
    scoreSummary,
  };
}

export class CricketDataOrgProvider implements CricketDataProvider {
  readonly name = 'cricketdata';
  private baseUrl: string;
  private apiKey: string;
  private timeoutMs: number;
  private hardLimit: number;
  private bbbEnabledCache = new Map<string, boolean>();

  constructor(options: {
    apiKey: string;
    baseUrl?: string;
    timeoutMs?: number;
    hardLimit?: number;
  }) {
    this.apiKey = options.apiKey.trim();
    this.baseUrl = (options.baseUrl?.trim() || 'https://api.cricapi.com/v1').replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.hardLimit = options.hardLimit ?? 80;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.baseUrl);
  }

  getStatus(): ProviderStatus {
    return {
      name: this.name,
      configured: this.isConfigured(),
      ...(this.isConfigured() ? {} : { reason: 'Missing CRICKETDATA_API_KEY' }),
    };
  }

  setMatchBbbEnabled(matchProviderId: string, enabled: boolean): void {
    this.bbbEnabledCache.set(matchProviderId, enabled === true);
  }

  private redact(text: string): string {
    if (!this.apiKey || !text) return text;
    return text.split(this.apiKey).join('[REDACTED]');
  }

  /**
   * Safe request helper:
   * - Checks Redis cache FIRST (zero quota hit on cache hit).
   * - Atomically reserves 1 daily hit from Redis quota store before calling upstream.
   * - Single attempt with timeout (no wasteful retry loops on 100-hit/day free plan).
   * - Strips echoed top-level `apikey` immediately before returning/caching.
   * - Never logs or leaks the API key in errors.
   */
  private async request<T>(
    endpoint: string,
    params: Record<string, string | number>,
    cacheKey: string,
    cacheTtlSeconds: number
  ): Promise<Omit<CricApiEnvelope<T>, 'apikey'>> {
    const cached = await cacheGet<Omit<CricApiEnvelope<T>, 'apikey'>>(cacheKey);
    if (cached) {
      return cached;
    }

    if (!this.isConfigured()) {
      throw new Error('CricketData.org API key is not configured');
    }

    const reservation = await reserveProviderHit(this.name, this.hardLimit);
    if (!reservation.allowed) {
      throw new Error(reservation.reason || 'CricketData.org daily quota limit reached');
    }

    const qs = new URLSearchParams({ apikey: this.apiKey });
    for (const [k, v] of Object.entries(params)) {
      qs.set(k, String(v));
    }
    const url = `${this.baseUrl}/${endpoint.replace(/^\/+/, '')}?${qs.toString()}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

      if (res.status === 429) {
        throw new Error('CricketData.org rate limit reached (HTTP 429)');
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(`CricketData.org authentication failed (HTTP ${res.status})`);
      }
      if (!res.ok) {
        throw new Error(`CricketData.org request failed (HTTP ${res.status})`);
      }

      const rawJson = (await res.json()) as CricApiEnvelope<T>;
      if (!rawJson || typeof rawJson !== 'object') {
        throw new Error('CricketData.org returned invalid JSON payload');
      }

      // Immediately strip top-level `apikey` echoed by CricAPI!
      const sanitized = stripProviderApiKey(rawJson) as CricApiEnvelope<T>;

      if (sanitized.info) {
        await reconcileProviderReportedQuota(
          this.name,
          sanitized.info.hitsToday,
          sanitized.info.hitsLimit
        );
      }

      if (sanitized.status && sanitized.status !== 'success') {
        const safeReason = this.redact(String(sanitized.reason ?? 'Unknown provider error'));
        throw new Error(`CricketData.org API error: ${safeReason}`);
      }

      await cacheSet(cacheKey, sanitized, cacheTtlSeconds);
      return sanitized;
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      const causeCode =
        err instanceof Error && typeof (err as { cause?: { code?: string } }).cause?.code === 'string'
          ? ` (${(err as { cause: { code: string } }).cause.code})`
          : '';
      const safeMsg = isTimeout
        ? `CricketData.org request timed out after ${this.timeoutMs}ms`
        : this.redact(`${err instanceof Error ? err.message : String(err)}${causeCode}`);
      logger.warn('CricketData.org provider request failed', { endpoint, err: safeMsg });
      throw new Error(safeMsg);
    } finally {
      clearTimeout(timer);
    }
  }

  async getLiveMatches(offset = 0): Promise<ProviderMatchDTO[]> {
    const res = await this.request<CricApiMatch[]>(
      'currentMatches',
      { offset },
      `cricketdata:currentMatches:${offset}`,
      CRICKETDATA_CACHE_TTLS.currentMatchesSeconds
    );
    const list = Array.isArray(res.data) ? res.data : [];
    const normalized = list
      .map(normalizeCricketDataMatch)
      .filter((m): m is ProviderMatchDTO => m !== null);

    for (const m of normalized) {
      this.bbbEnabledCache.set(m.providerId, m.bbbEnabled === true);
    }
    return normalized;
  }

  async getFixtures(offset = 0): Promise<ProviderMatchDTO[]> {
    const res = await this.request<CricApiMatch[]>(
      'matches',
      { offset },
      `cricketdata:matches:${offset}`,
      CRICKETDATA_CACHE_TTLS.fixturesSeconds
    );
    const list = Array.isArray(res.data) ? res.data : [];
    const normalized = list
      .map(normalizeCricketDataMatch)
      .filter((m): m is ProviderMatchDTO => m !== null);

    for (const m of normalized) {
      this.bbbEnabledCache.set(m.providerId, m.bbbEnabled === true);
    }
    return normalized;
  }

  async getSeries(offset = 0): Promise<ProviderSeriesDTO[]> {
    const res = await this.request<CricApiSeries[]>(
      'series',
      { offset },
      `cricketdata:series:${offset}`,
      CRICKETDATA_CACHE_TTLS.seriesSeconds
    );
    const list = Array.isArray(res.data) ? res.data : [];
    return list
      .filter((s) => Boolean(s?.id && s?.name))
      .map((s) => {
        const format = (s.t20 ?? 0) >= (s.odi ?? 0) && (s.t20 ?? 0) >= (s.test ?? 0)
          ? 'T20'
          : (s.odi ?? 0) >= (s.test ?? 0)
            ? 'ODI'
            : 'Test';
        const now = Date.now();
        const startMs = s.startDate ? Date.parse(s.startDate) : NaN;
        const endMs = s.endDate ? Date.parse(s.endDate) : NaN;
        const status: 'upcoming' | 'live' | 'completed' =
          !Number.isNaN(endMs) && endMs < now
            ? 'completed'
            : !Number.isNaN(startMs) && startMs > now
              ? 'upcoming'
              : 'live';
        return {
          providerId: String(s.id).trim(),
          name: String(s.name).trim(),
          shortName: String(s.name).trim().slice(0, 20),
          category: determineCategory(format, s.name),
          format,
          startDate: !Number.isNaN(startMs) ? new Date(startMs).toISOString() : undefined,
          endDate: !Number.isNaN(endMs) ? new Date(endMs).toISOString() : undefined,
          status,
        };
      });
  }

  async getMatchInfo(matchProviderId: string, isCompleted = false): Promise<ProviderMatchDTO | null> {
    const ttl = isCompleted
      ? CRICKETDATA_CACHE_TTLS.completedMatchDetailSeconds
      : CRICKETDATA_CACHE_TTLS.liveMatchDetailSeconds;
    const res = await this.request<CricApiMatch>(
      'match_info',
      { id: matchProviderId },
      `cricketdata:match_info:${matchProviderId}`,
      ttl
    );
    if (!res.data) return null;
    const normalized = normalizeCricketDataMatch(res.data);
    if (normalized) {
      this.bbbEnabledCache.set(normalized.providerId, normalized.bbbEnabled === true);
    }
    return normalized;
  }

  async getMatchScorecard(matchProviderId: string, isCompleted = false): Promise<Record<string, unknown> | null> {
    const ttl = isCompleted
      ? CRICKETDATA_CACHE_TTLS.completedMatchDetailSeconds
      : CRICKETDATA_CACHE_TTLS.liveMatchDetailSeconds;
    const res = await this.request<Record<string, unknown>>(
      'match_scorecard',
      { id: matchProviderId },
      `cricketdata:scorecard:${matchProviderId}`,
      ttl
    );
    return res.data ?? null;
  }

  /**
   * Ball-by-ball endpoint — STRICTLY gated behind `bbbEnabled === true`.
   * Never wastes quota or assumes ball-by-ball availability when false or unknown.
   */
  async getMatchCommentary(matchProviderId: string, sinceSeq = 0): Promise<ProviderBallDTO[]> {
    const enabled = this.bbbEnabledCache.get(matchProviderId) === true;
    if (!enabled) {
      return [];
    }

    const res = await this.request<{ bbb?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>>(
      'match_bbb',
      { id: matchProviderId, offset: sinceSeq },
      `cricketdata:bbb:${matchProviderId}:${sinceSeq}`,
      CRICKETDATA_CACHE_TTLS.liveMatchDetailSeconds
    );

    const rawBalls = Array.isArray(res.data)
      ? res.data
      : Array.isArray(res.data?.bbb)
        ? res.data.bbb
        : [];

    const parsed: ProviderBallDTO[] = [];
    for (let i = 0; i < rawBalls.length; i += 1) {
      const b = rawBalls[i];
      const seq = Number(b.seq ?? sinceSeq + i + 1);
      if (!Number.isInteger(seq) || seq <= sinceSeq) continue;

      const overVal = Number(b.over ?? 1);
      const ballVal = Number(b.ball ?? (i % 6) + 1);
      const totalRuns = Number(b.runs ?? b.totalRuns ?? 0);
      const isWicket = Boolean(b.isWicket ?? b.wicket);

      parsed.push({
        seq,
        inningsNumber: Number(b.inning ?? b.inningsNumber ?? 1),
        battingTeamShort: String(b.battingTeam ?? 'TBD').slice(0, 5),
        bowlingTeamShort: String(b.bowlingTeam ?? 'TBD').slice(0, 5),
        overNumber: Number.isInteger(overVal) && overVal >= 1 ? overVal : 1,
        ballInOver: Number.isInteger(ballVal) && ballVal >= 1 ? ballVal : 1,
        isLegal: b.isLegal !== false,
        batterName: String(b.batter ?? b.batsman ?? 'Batter'),
        nonStrikerName: String(b.nonStriker ?? 'Non-striker'),
        bowlerName: String(b.bowler ?? 'Bowler'),
        runsOffBat: Number.isFinite(Number(b.runsOffBat)) ? Number(b.runsOffBat) : totalRuns,
        extraRuns: Number.isFinite(Number(b.extraRuns)) ? Number(b.extraRuns) : 0,
        extraType: 'none',
        totalRuns: Number.isFinite(totalRuns) ? totalRuns : 0,
        isBoundary: totalRuns === 4 || totalRuns === 6,
        isWicket,
        wicketType: isWicket ? String(b.wicketType ?? 'out') : undefined,
        scoreAfter: Number(b.scoreAfter ?? 0),
        wicketsAfter: Number(b.wicketsAfter ?? 0),
        legalBallsAfter: Number(b.legalBallsAfter ?? 0),
        shortCommentary: String(b.commentary ?? b.text ?? `${totalRuns} run(s)`),
      });
    }

    return parsed;
  }

  async getSeriesStandings(_seriesProviderId: string): Promise<ProviderStandingDTO[]> {
    // CricketData v1 free endpoint set does not supply a standardized standings table.
    return [];
  }
}
