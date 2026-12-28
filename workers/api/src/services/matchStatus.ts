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
 */
export function parseProviderUtcTimestamp(
  dateTimeGMT?: string | null,
  dateOnly?: string | null
): string | undefined {
  const rawGmt = (dateTimeGMT ?? '').trim();
  if (rawGmt) {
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

export function utcDateRangeForLocalDate(
  dateStr: string,
  tzOffsetMinutes = 0
): { gte: string; lte: string } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const clampedOffset = Math.max(-720, Math.min(840, Math.trunc(tzOffsetMinutes)));
  const midnightUtcMs = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(midnightUtcMs)) return null;
  const startMs = midnightUtcMs - clampedOffset * 60_000;
  const endMs = startMs + 24 * 60 * 60_000 - 1;
  return { gte: new Date(startMs).toISOString(), lte: new Date(endMs).toISOString() };
}

/**
 * Normalizes provider match status using documented signal precedence:
 *  1. Terminal non-live statuses in statusText (abandoned / cancelled / postponed)
 *  2. Completed result text or explicit matchEnded === true
 *  3. Explicit non-started/scheduled statusText (protects against stale/historical score payloads)
 *  4. Active innings evidence (hasActiveScore === true) or active play/toss statusText
 *  5. Explicit matchStarted === true
 *  6. Default: upcoming
 */
export function normalizeMatchStatus(input: {
  statusText?: string | null;
  matchStarted?: boolean | null;
  matchEnded?: boolean | null;
  hasActiveScore?: boolean | null;
}): NormalizedMatchStatus {
  const text = (input.statusText ?? '').trim().toLowerCase();

  if (text) {
    // 1. Terminal non-live statuses
    if (/(match abandoned|abandoned|called off|washed out|no result)/i.test(text)) {
      return 'abandoned';
    }
    if (/(match cancell?ed|\bcancell?ed\b)/i.test(text)) {
      return 'cancelled';
    }
    if (/(match postponed|\bpostponed\b|\brescheduled\b)/i.test(text)) {
      return 'postponed';
    }
    // 2. Completed result text
    if (/\b(won by|match tied|match drawn|match draw|ended|completed|finished)\b/i.test(text)) {
      return 'completed';
    }
  }

  // 2b. Provider ended flag
  if (input.matchEnded === true) {
    return 'completed';
  }

  // 3. Explicit scheduled/not-started text wins over stale/ambiguous score payloads
  if (
    text &&
    /^(match not started|not started|match starts at|starts at|upcoming|scheduled|preview)\b/i.test(
      text
    )
  ) {
    return 'upcoming';
  }

  // 4. Reliable evidence of active play or innings in progress beats missing/false matchStarted
  if (input.hasActiveScore === true) {
    return 'live';
  }
  if (
    text &&
    /\b(opt(?:ed)? to (?:bat|bowl)|chose to (?:bat|bowl)|innings break|rain delay|match reduced to|needs? \d+ runs?|trail by \d+|lead by \d+|stumps|lunch break|tea break|day \d+)\b/i.test(
      text
    )
  ) {
    return 'live';
  }

  // 5. Explicit matchStarted flag
  if (input.matchStarted === true) {
    return 'live';
  }

  // 6. Default
  return 'upcoming';
}
