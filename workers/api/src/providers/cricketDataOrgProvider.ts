import type { Env } from '../types/env.js';
import { cacheGet, cacheSet } from '../utils/cache.js';
import { reconcileProviderQuota, reserveProviderHit } from '../utils/coordinator.js';
import { redactSecret } from '../utils/http.js';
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
  currentMatchesSeconds: 300,
  fixturesSeconds: 1800,
  seriesSeconds: 86400,
  liveMatchDetailSeconds: 300,
  completedMatchDetailSeconds: 86400,
} as const;

interface CricApiInfo {
  hitsToday?: number;
  hitsUsed?: number;
  hitsLimit?: number;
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
}

export function stripProviderApiKey<T extends object>(payload: T): Omit<T, 'apikey'> {
  if (!payload || typeof payload !== 'object') return payload as Omit<T, 'apikey'>;
  const copy = { ...(payload as Record<string, unknown>) };
  delete copy.apikey;
  return copy as Omit<T, 'apikey'>;
}

export function oversDecimalToLegalBalls(overs: number | string | null | undefined): number | null {
  if (overs === null || overs === undefined || overs === '') return null;
  const str = String(overs).trim();
  const match = str.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const completedOvers = Number(match[1]);
  const ballPart = match[2] ?? '0';
  if (!Number.isSafeInteger(completedOvers) || completedOvers < 0) return null;
  const trimmedFrac = ballPart.replace(/0+$/, '');
  if (trimmedFrac.length > 1) return null;
  const ballsInOver = trimmedFrac === '' ? 0 : Number(trimmedFrac);
  if (ballsInOver < 0 || ballsInOver > 5) return null;
  return completedOvers * 6 + ballsInOver;
}

export function deriveTeamShortName(name: string | undefined | null, explicitShort?: string | null): string {
  const cleanExplicit = (explicitShort ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleanExplicit.length >= 2 && cleanExplicit.length <= 5) return cleanExplicit;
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

export function normalizeInningsLabel(
  rawInning: string | undefined | null,
  teamAName: string,
  teamBName: string,
  index: number
): string {
  const trimmed = (rawInning ?? '').trim();
  if (!trimmed) return `Innings ${index + 1}`;
  const inningMatch = trimmed.match(/inning\s*(\d+)/i);
  const innNum = inningMatch ? inningMatch[1] : String(index + 1);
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

export function determineCategory(matchType?: string, name?: string): 'international' | 'league' | 'domestic' {
  const text = `${matchType ?? ''} ${name ?? ''}`.toLowerCase();
  if (/(t20i|odi|test|international|tour of|world cup|champions trophy|asia cup|\bashes\b)/i.test(text)) {
    return 'international';
  }
  if (/(ipl|bbl|psl|cpl|sa20|ilt20|hundred|mlc|premier league|super league)/i.test(text)) {
    return 'league';
  }
  return 'domestic';
}

const MONTH_NAME_TO_INDEX: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

function parseIsoOrExplicitYearDate(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00.000Z`);
    return Number.isNaN(ms) ? null : ms;
  }
  if (/\b(?:19|20)\d{2}\b/.test(s)) {
    const isoLike = s.includes('T') ? s : s.replace(' ', 'T');
    const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(isoLike);
    const ms = Date.parse(hasTz ? isoLike : `${isoLike}`);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

function parseMonthDayParts(raw: string): { month: number; day: number } | null {
  const s = raw.trim();
  if (!s || /\b(?:19|20)\d{2}\b/.test(s)) return null;
  // Matches "Nov 21", "November 21", "21 Nov", "21 November"
  let m = s.match(/^([A-Za-z]+)\s+(\d{1,2})$/);
  if (m) {
    const month = MONTH_NAME_TO_INDEX[m[1].toLowerCase()];
    const day = Number(m[2]);
    if (month !== undefined && day >= 1 && day <= 31) return { month, day };
  }
  m = s.match(/^(\d{1,2})\s+([A-Za-z]+)$/);
  if (m) {
    const month = MONTH_NAME_TO_INDEX[m[2].toLowerCase()];
    const day = Number(m[1]);
    if (month !== undefined && day >= 1 && day <= 31) return { month, day };
  }
  return null;
}

function isValidUtcDate(year: number, month: number, day: number): number | null {
  const ms = Date.UTC(year, month, day);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month || d.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

export function parseSeriesDateRange(
  startDate?: string | null,
  endDate?: string | null,
  seriesName?: string | null,
  nowMs = Date.now()
): { startDate?: string; endDate?: string; status: 'upcoming' | 'live' | 'completed' } {
  const rawStart = (startDate ?? '').trim();
  const rawEnd = (endDate ?? '').trim();

  let startMs = rawStart ? parseIsoOrExplicitYearDate(rawStart) : null;
  let endMs = rawEnd ? parseIsoOrExplicitYearDate(rawEnd) : null;

  // Infer missing year for yearless endDate ONLY from trustworthy startDate year
  // (or a single explicit 4-digit year in seriesName when startDate is unavailable).
  if (endMs === null && rawEnd) {
    const parts = parseMonthDayParts(rawEnd);
    if (parts) {
      let baseYear: number | null = null;
      if (startMs !== null) {
        baseYear = new Date(startMs).getUTCFullYear();
      } else if (seriesName) {
        const years = [...seriesName.matchAll(/\b((?:19|20)\d{2})\b/g)].map((x) => Number(x[1]));
        if (years.length === 1) baseYear = years[0];
      }
      if (baseYear !== null) {
        let inferred = isValidUtcDate(baseYear, parts.month, parts.day);
        if (inferred !== null && startMs !== null && inferred < startMs) {
          // Handle Dec -> Jan year-boundary competitions (e.g. start 2026-12-20, end "Jan 15")
          inferred = isValidUtcDate(baseYear + 1, parts.month, parts.day);
        }
        endMs = inferred;
      }
    }
  }

  // Similarly handle rare yearless startDate only when explicit endDate year exists
  if (startMs === null && rawStart && endMs !== null) {
    const parts = parseMonthDayParts(rawStart);
    if (parts) {
      const endYear = new Date(endMs).getUTCFullYear();
      let inferred = isValidUtcDate(endYear, parts.month, parts.day);
      if (inferred !== null && inferred > endMs) {
        inferred = isValidUtcDate(endYear - 1, parts.month, parts.day);
      }
      startMs = inferred;
    }
  }

  const status: 'upcoming' | 'live' | 'completed' =
    endMs !== null && endMs < nowMs
      ? 'completed'
      : startMs !== null && startMs > nowMs
        ? 'upcoming'
        : startMs !== null && startMs <= nowMs
          ? 'live'
          : 'upcoming';

  return {
    startDate: startMs !== null ? new Date(startMs).toISOString() : undefined,
    endDate: endMs !== null ? new Date(endMs).toISOString() : undefined,
    status,
  };
}

function hasPositiveMatchScore(scores?: CricApiScore[] | null): boolean {
  if (!Array.isArray(scores) || scores.length === 0) return false;
  return scores.some((s) => {
    if (!s || typeof s !== 'object') return false;
    const runs = typeof s.r === 'number' && Number.isFinite(s.r) ? s.r : 0;
    const wickets = typeof s.w === 'number' && Number.isFinite(s.w) ? s.w : 0;
    const overs = typeof s.o === 'number' ? s.o : Number(s.o ?? 0);
    const validOvers = Number.isFinite(overs) && overs > 0;
    return runs > 0 || wickets > 0 || validOvers;
  });
}

function determineStatus(m: CricApiMatch): NormalizedMatchStatus {
  return normalizeMatchStatus({
    statusText: m.status,
    matchStarted: m.matchStarted,
    matchEnded: m.matchEnded,
    hasActiveScore: hasPositiveMatchScore(m.score),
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
    status === 'completed' || status === 'abandoned' || status === 'cancelled' || status === 'postponed';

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
    resultText: isFinalResult ? statusText ?? status.charAt(0).toUpperCase() + status.slice(1) : undefined,
    bbbEnabled: m.bbbEnabled === true,
    fantasyEnabled: m.fantasyEnabled === true,
    hasSquad: m.hasSquad === true,
    scoreSummary,
  };
}

export class CricketDataOrgProvider implements CricketDataProvider {
  readonly name = 'cricketdata';
  private env: Env;
  private baseUrl: string;
  private apiKey: string;
  private timeoutMs: number;
  private hardLimit: number;
  private bbbEnabledCache = new Map<string, boolean>();

  constructor(env: Env, options?: { timeoutMs?: number }) {
    this.env = env;
    this.apiKey = (env.CRICKETDATA_API_KEY ?? '').trim();
    this.baseUrl = (env.CRICKET_DATA_BASE_URL?.trim() || 'https://api.cricapi.com/v1').replace(/\/+$/, '');
    this.timeoutMs = options?.timeoutMs ?? 15_000;
    this.hardLimit = Number(env.CRICKETDATA_DAILY_HARD_LIMIT) || 80;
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

  private async request<T>(
    endpoint: string,
    params: Record<string, string | number>,
    cacheKey: string,
    cacheTtlSeconds: number
  ): Promise<Omit<CricApiEnvelope<T>, 'apikey'>> {
    const cached = cacheGet<Omit<CricApiEnvelope<T>, 'apikey'>>(cacheKey);
    if (cached) return cached;

    if (!this.isConfigured()) {
      throw new Error('CricketData.org API key is not configured');
    }

    const reservation = await reserveProviderHit(this.env, this.name, this.hardLimit);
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

      const sanitized = stripProviderApiKey(rawJson) as CricApiEnvelope<T>;

      if (sanitized.info) {
        await reconcileProviderQuota(this.env, this.name, sanitized.info.hitsToday, sanitized.info.hitsLimit);
      }

      if (sanitized.status && sanitized.status !== 'success') {
        throw new Error(`CricketData.org API error: ${redactSecret(String(sanitized.reason ?? 'Unknown'), this.apiKey)}`);
      }

      cacheSet(cacheKey, sanitized, cacheTtlSeconds);
      return sanitized;
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      throw new Error(
        isTimeout
          ? `CricketData.org request timed out after ${this.timeoutMs}ms`
          : redactSecret(err instanceof Error ? err.message : String(err), this.apiKey)
      );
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
    const normalized = (Array.isArray(res.data) ? res.data : [])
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
    const normalized = (Array.isArray(res.data) ? res.data : [])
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
    const now = Date.now();
    return list
      .filter((s) => Boolean(s?.id && s?.name))
      .map((s) => {
        const format =
          (s.t20 ?? 0) >= (s.odi ?? 0) && (s.t20 ?? 0) >= (s.test ?? 0)
            ? 'T20'
            : (s.odi ?? 0) >= (s.test ?? 0)
              ? 'ODI'
              : 'Test';
        const parsedDates = parseSeriesDateRange(s.startDate, s.endDate, s.name, now);
        return {
          providerId: String(s.id).trim(),
          name: String(s.name).trim(),
          shortName: String(s.name).trim().slice(0, 20),
          category: determineCategory(format, s.name),
          format,
          startDate: parsedDates.startDate,
          endDate: parsedDates.endDate,
          status: parsedDates.status,
        };
      });
  }

  async getMatchCommentary(matchProviderId: string, sinceSeq = 0): Promise<ProviderBallDTO[]> {
    // STRICTLY gate match_bbb behind bbbEnabled === true
    if (this.bbbEnabledCache.get(matchProviderId) !== true) {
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
      const totalRuns = Number(b.runs ?? b.totalRuns ?? 0);
      const isWicket = Boolean(b.isWicket ?? b.wicket);
      parsed.push({
        seq,
        inningsNumber: Number(b.inning ?? b.inningsNumber ?? 1),
        battingTeamShort: String(b.battingTeam ?? 'TBD').slice(0, 5),
        bowlingTeamShort: String(b.bowlingTeam ?? 'TBD').slice(0, 5),
        overNumber: Number.isInteger(Number(b.over)) && Number(b.over) >= 1 ? Number(b.over) : 1,
        ballInOver: Number.isInteger(Number(b.ball)) && Number(b.ball) >= 1 ? Number(b.ball) : (i % 6) + 1,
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
    return [];
  }
}
