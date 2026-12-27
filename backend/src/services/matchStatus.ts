export type NormalizedMatchStatus =
  | 'upcoming'
  | 'live'
  | 'completed'
  | 'abandoned'
  | 'cancelled'
  | 'postponed';

export const NON_LIVE_TERMINAL_STATUSES: ReadonlySet<NormalizedMatchStatus> = new Set([
  'completed',
  'abandoned',
  'cancelled',
  'postponed',
]);

export function isNonLiveTerminalStatus(status: string): boolean {
  return NON_LIVE_TERMINAL_STATUSES.has(status as NormalizedMatchStatus);
}

/**
 * Safely parses provider UTC timestamp strings.
 * CricketData.org frequently emits `dateTimeGMT: "2026-12-27T03:30:00"` WITHOUT a trailing `Z`.
 * In Node.js, `new Date("2026-12-27T03:30:00")` would be interpreted in the server's local timezone!
 */
export function parseProviderUtcTimestamp(
  dateTimeGMT?: string | null,
  dateOnly?: string | null
): string | undefined {
  const rawGmt = (dateTimeGMT ?? '').trim();
  if (rawGmt) {
    // Replace space separator if any and enforce UTC 'Z' when no explicit offset is present.
    const isoLike = rawGmt.includes('T') ? rawGmt : rawGmt.replace(' ', 'T');
    const hasTz = /[zZ]|[+-]\d{2}:?\d{2}$/.test(isoLike);
    const parsed = Date.parse(hasTz ? isoLike : `${isoLike}Z`);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  const rawDate = (dateOnly ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
    const parsed = Date.parse(`${rawDate}T00:00:00.000Z`);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }

  return undefined;
}

/**
 * Computes inclusive UTC `[start, end]` bounds for a calendar date (`YYYY-MM-DD`)
 * in a caller-supplied timezone offset in minutes East of UTC (e.g. `330` for IST UTC+05:30, `0` for UTC).
 */
export function utcDateRangeForLocalDate(
  dateStr: string,
  tzOffsetMinutes = 0
): { gte: Date; lte: Date } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const clampedOffset = Math.max(-720, Math.min(840, Math.trunc(tzOffsetMinutes)));
  const midnightUtcMs = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(midnightUtcMs)) return null;
  const startMs = midnightUtcMs - clampedOffset * 60_000;
  const endMs = startMs + 24 * 60 * 60_000 - 1;
  return { gte: new Date(startMs), lte: new Date(endMs) };
}

/**
 * Centralized match status normalization across providers, sync jobs, and admin workflows.
 *
 * Rules:
 * - Explicit non-live status text (abandoned, no result, washed out, cancelled, postponed) ALWAYS wins.
 * - Pre-start status text ("Match not started", "Match starts at ...", "Scheduled") overrides
 *   inaccurate `matchStarted: true` flags returned by CricketData.org (observed on TBC fixtures).
 * - NEVER marks a match `live` or `completed` solely because its scheduled time has passed.
 */
export function normalizeMatchStatus(input: {
  statusText?: string | null;
  matchStarted?: boolean | null;
  matchEnded?: boolean | null;
}): NormalizedMatchStatus {
  const text = (input.statusText ?? '').trim().toLowerCase();

  if (text) {
    if (/(match abandoned|abandoned|called off|washed out|no result)/i.test(text)) {
      return 'abandoned';
    }
    if (/(match cancell?ed|\bcancell?ed\b)/i.test(text)) {
      return 'cancelled';
    }
    if (/(match postponed|\bpostponed\b|\brescheduled\b)/i.test(text)) {
      return 'postponed';
    }
    if (
      /^(match not started|not started|match starts at|starts at|upcoming|scheduled|preview)\b/i.test(
        text
      )
    ) {
      return 'upcoming';
    }
    if (/\b(won by|match tied|match drawn|match draw|ended|completed|finished)\b/i.test(text)) {
      return 'completed';
    }
  }

  if (input.matchEnded === true) {
    return 'completed';
  }
  if (input.matchStarted === true) {
    return 'live';
  }
  return 'upcoming';
}
