import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Calendar, ChevronRight, Radio, Search, Sparkles, Trophy, X } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { apiRequest } from '../lib/api';
import { useMatchStore } from '../stores/matchStore';
import {
  Badge,
  BallChip,
  Button,
  EmptyState,
  ErrorBanner,
  Input,
  LiveDot,
  Panel,
  SectionLabel,
  Skeleton,
  TeamCrest,
} from '../components/ui/Primitives';
import { formatISTDate, formatISTDateTime, formatTimeAgo } from '../lib/format';
import type { MatchDetail, MatchListItem, SeriesItem, TeamDirectoryItem } from '../types';

function FeaturedScoreboard({
  matchItem,
  detail,
}: {
  matchItem: MatchListItem;
  detail?: MatchDetail | null;
}) {
  const connectionState = useMatchStore((s) => s.connectionState);
  const liveBalls = useMatchStore((s) => s.recentBalls);

  const isFeaturedDemo = matchItem.id === 'demo';
  const latestBall =
    (isFeaturedDemo && liveBalls[0]) || detail?.latestBall || null;

  const activeScorecard =
    detail?.scorecards.find((s) => s.inningsNumber === detail.currentInnings) ??
    detail?.scorecards[0];

  const battingShort = activeScorecard?.battingTeam ?? matchItem.teamA.short;
  const battingTeam = battingShort === matchItem.teamA.short ? matchItem.teamA : matchItem.teamB;
  const bowlingTeam = battingShort === matchItem.teamA.short ? matchItem.teamB : matchItem.teamA;

  const runs =
    latestBall && latestBall.inningsNumber === (detail?.currentInnings ?? matchItem.currentInnings)
      ? latestBall.scoreAfter
      : activeScorecard?.totalRuns ?? null;
  const wickets =
    latestBall && latestBall.inningsNumber === (detail?.currentInnings ?? matchItem.currentInnings)
      ? latestBall.wicketsAfter
      : activeScorecard?.wickets ?? null;
  const overs =
    latestBall && latestBall.inningsNumber === (detail?.currentInnings ?? matchItem.currentInnings)
      ? latestBall.oversAfter
      : activeScorecard?.overs ?? null;
  const legalBalls =
    latestBall && latestBall.inningsNumber === (detail?.currentInnings ?? matchItem.currentInnings)
      ? latestBall.legalBallsAfter
      : activeScorecard?.legalBalls ?? 0;
  const crr = legalBalls > 0 && runs !== null ? ((runs * 6) / legalBalls).toFixed(2) : null;

  const firstInn = detail?.scorecards.find((s) => s.inningsNumber === 1);
  const activeBatters = activeScorecard?.batting.filter((b) => b.onCrease) ?? [];
  const currentBowler = activeScorecard?.bowling.find((b) => b.isCurrent);

  return (
    <section
      aria-label="Featured live match"
      className="bg-scoreboard text-scoreboard-ink rounded-sm border border-scoreboard-divider border-t-2 border-t-accent overflow-hidden"
    >
      <div className="px-4 sm:px-6 py-2.5 border-b border-scoreboard-divider flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="solid">
            <LiveDot state={connectionState} invert />
            <span>LIVE</span>
          </Badge>
          {matchItem.sourceType === 'CRICKETDATA' && (
            <Badge tone="neutral">CricketData.org</Badge>
          )}
          <span className="text-scoreboard-muted hidden sm:inline">
            {matchItem.seriesName}
          </span>
        </div>
        <div className="font-mono text-[10px] text-scoreboard-muted tabular-nums">
          {formatTimeAgo(latestBall?.createdAt ?? matchItem.updatedAt)}
        </div>
      </div>

      <div className="px-4 sm:px-6 py-5 sm:py-6 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_auto] gap-5 items-end">
        <div className="space-y-4 min-w-0">
          <div className="flex items-center gap-3 min-w-0">
            <TeamCrest short={battingTeam.short} active />
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <h1 className="font-display font-bold text-3xl sm:text-4xl uppercase tracking-[0.02em] leading-none text-scoreboard-ink">
                  {battingTeam.name}
                </h1>
                <span className="text-scoreboard-muted text-sm">vs</span>
                <span className="font-display font-semibold text-2xl sm:text-3xl uppercase tracking-[0.02em] leading-none text-scoreboard-muted">
                  {bowlingTeam.name}
                </span>
              </div>
              <p className="text-xs text-scoreboard-muted mt-1.5 truncate">
                {matchItem.venue} • {matchItem.oversLimit}-over {matchItem.format}
                {matchItem.tossWinner && matchItem.tossWinner !== 'TBD' ? ` • ${matchItem.tossWinner} chose to ${matchItem.tossDecision}` : ''}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            {runs !== null && wickets !== null ? (
              <>
                <span className="font-display font-extrabold text-[56px] sm:text-[68px] leading-[0.95] tracking-tight tabular-nums text-scoreboard-ink">
                  {runs}/{wickets}
                </span>
                <span className="font-mono text-lg sm:text-xl text-scoreboard-muted tabular-nums">
                  ({overs} ov)
                </span>
                {crr && (
                  <span className="font-mono text-sm font-semibold text-accent tabular-nums">
                    CRR {crr}
                  </span>
                )}
              </>
            ) : (
              <span className="font-display font-bold text-4xl text-scoreboard-ink tabular-nums">
                {formatCardScore(matchItem.liveScore) || matchItem.statusText || 'In progress'}
              </span>
            )}
          </div>
          {matchItem.statusText && runs === null && (
            <p className="text-xs text-accent font-medium">{matchItem.statusText}</p>
          )}

          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-scoreboard-muted tabular-nums">
            {detail?.targetRuns && runs !== null && (
              <span>
                Target <strong className="text-scoreboard-ink">{detail.targetRuns}</strong> • Need{' '}
                <strong className="text-accent">{Math.max(0, detail.targetRuns - runs)}</strong> off{' '}
                <strong className="text-scoreboard-ink">{Math.max(0, matchItem.oversLimit * 6 - legalBalls)}</strong> balls
              </span>
            )}
            {firstInn && (detail?.currentInnings ?? 1) === 2 && (
              <span>
                1st Inn: <strong className="text-scoreboard-ink">{firstInn.battingTeam} {firstInn.totalRuns}/{firstInn.wickets} ({firstInn.overs})</strong>
              </span>
            )}
            {activeBatters.map((b) => (
              <span key={b.name}>
                <strong className={b.isStriker ? 'text-accent' : 'text-scoreboard-ink'}>
                  {b.name}{b.isStriker ? '*' : ''}
                </strong>{' '}
                {b.runs} ({b.balls})
              </span>
            ))}
            {currentBowler && (
              <span>
                Bowling: <strong className="text-scoreboard-ink">{currentBowler.name}</strong> {currentBowler.wickets}-{currentBowler.runs} ({currentBowler.overs})
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-col sm:flex-row lg:flex-col items-start sm:items-center lg:items-end gap-3 shrink-0">
          {latestBall && (
            <div className="flex items-center gap-2.5 px-3 py-2 rounded-sm bg-elevated/60 border border-scoreboard-divider max-w-xs">
              <BallChip
                label={latestBall.chipLabel}
                isWicket={latestBall.isWicket}
                isBoundary={latestBall.isBoundary}
                isLegal={latestBall.isLegal}
                size="md"
              />
              <div className="min-w-0 text-xs">
                <div className="font-mono text-[10px] text-scoreboard-muted tabular-nums">
                  Over {latestBall.overLabel}
                </div>
                <p className="text-scoreboard-ink truncate">{latestBall.shortCommentary}</p>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Link to={`/match/${matchItem.id}`}>
              <Button variant="primary" size="md">
                <Radio className="h-4 w-4" />
                <span>Open Match Centre</span>
                <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>
            <Link to={`/match/${matchItem.id}/scorecard`}>
              <Button variant="secondary" size="md">
                Scorecard
              </Button>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

function formatCardScore(raw: string | null): string | null {
  if (!raw) return null;
  // Compact verbose provider prefix ("Sri Lanka Women U19 Innings 1: 87/4 (13.3)" -> "87/4 (13.3)")
  const m = raw.match(/(\d+\/\d+\s*\([^)]+\))$/);
  return m ? m[1] : raw;
}

function statusBadgeTone(status: MatchListItem['status']): 'accent' | 'neutral' | 'warning' | 'danger' {
  if (status === 'live') return 'accent';
  if (status === 'upcoming') return 'warning';
  if (status === 'abandoned' || status === 'cancelled') return 'danger';
  return 'neutral';
}

function MatchCard({ match }: { match: MatchListItem }) {
  const isLive = match.status === 'live';
  const isUpcoming = match.status === 'upcoming';
  const compactScore = formatCardScore(match.liveScore);
  const dateLabel = isUpcoming
    ? formatISTDateTime(match.scheduledAt)
    : match.scheduledAt
      ? formatISTDate(match.scheduledAt)
      : match.matchNumber || `#${match.currentSeq}`;
  const footerSummary =
    match.resultText ||
    (isLive && match.statusText && match.statusText.toLowerCase() !== 'in progress' ? match.statusText : null) ||
    match.venue ||
    match.seriesName;

  return (
    <Link
      to={`/match/${match.id}`}
      className="block group bg-surface border border-divider hover:border-accent rounded-sm p-3.5 transition-colors overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {isLive ? (
            <Badge tone="accent">
              <LiveDot state="live" />
              <span>LIVE</span>
            </Badge>
          ) : (
            <Badge tone={statusBadgeTone(match.status)}>
              {match.status}
            </Badge>
          )}
          {match.sourceType === 'CRICKETDATA' && (
            <Badge tone="neutral">CricketData.org</Badge>
          )}
          <span className="text-[10px] font-mono text-dim uppercase">{match.format}</span>
        </div>
        <span className="text-[10px] font-mono text-dim tabular-nums shrink-0 text-right">
          {dateLabel}
        </span>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3 min-w-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <TeamCrest short={match.teamA.short} active={isLive} />
          <div className="min-w-0">
            <div className="text-sm font-semibold text-ink truncate">
              {match.teamA.name}
            </div>
            <div className="text-xs text-muted truncate">
              vs {match.teamB.name}
            </div>
          </div>
        </div>
        <div className="sm:text-right min-w-0 pl-[46px] sm:pl-0 shrink-0">
          {compactScore ? (
            <div className="font-mono text-sm font-bold tabular-nums text-accent truncate">
              {compactScore}
            </div>
          ) : (
            <div className="font-mono text-[11px] text-dim uppercase">
              {isUpcoming ? 'Scheduled' : isLive ? 'In play' : match.status}
            </div>
          )}
        </div>
      </div>

      <div className="mt-3 pt-2 border-t border-divider flex items-center justify-between gap-2 text-[11px] text-muted">
        <span className="truncate">{footerSummary}</span>
        <span className="text-accent font-semibold shrink-0 inline-flex items-center gap-0.5">
          Details <ChevronRight className="h-3 w-3" />
        </span>
      </div>
    </Link>
  );
}

export function DiscoveryPage() {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'live' | 'upcoming' | 'completed'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | 'international' | 'league' | 'domestic'>('all');
  const [teamFilter, setTeamFilter] = useState('');
  const [seriesFilter, setSeriesFilter] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [showAllUpcoming, setShowAllUpcoming] = useState(false);
  const [showAllCompleted, setShowAllCompleted] = useState(false);

  const queryString = useMemo(() => {
    const params = new URLSearchParams();
    params.set('includeDemo', 'false');
    params.set('limit', '100');
    if (statusFilter !== 'all') params.set('status', statusFilter);
    if (categoryFilter !== 'all') params.set('category', categoryFilter);
    if (teamFilter) params.set('team', teamFilter);
    if (seriesFilter) params.set('seriesId', seriesFilter);
    if (dateFilter) {
      params.set('date', dateFilter);
      params.set('tzOffsetMinutes', '330'); // Filter calendar day in IST (UTC+05:30)
    }
    if (search.trim()) params.set('q', search.trim());
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }, [statusFilter, categoryFilter, teamFilter, seriesFilter, dateFilter, search]);

  const matchesQuery = useQuery({
    queryKey: ['matches', 'discovery', queryString],
    queryFn: () =>
      apiRequest<{
        matches: MatchListItem[];
        meta?: { total: number; providerConfigured: boolean; providerName: string };
      }>(`/api/matches${queryString}`),
    refetchInterval: 6000,
  });

  // Never show simulated matches in the public LIVE featured slot or public discovery lists.
  const publicMatches = useMemo(
    () => (matchesQuery.data?.matches ?? []).filter((m) => !m.isDemo && m.sourceType !== 'SIMULATED_DEMO'),
    [matchesQuery.data]
  );

  const realLiveMatches = publicMatches.filter((m) => m.status === 'live');
  const featuredLiveMatch = realLiveMatches[0] ?? null;
  const primaryMatchId = featuredLiveMatch?.id ?? publicMatches[0]?.id ?? 'demo';

  const featuredDetailQuery = useQuery({
    queryKey: ['match', featuredLiveMatch?.id ?? 'none'],
    queryFn: () => apiRequest<{ match: MatchDetail }>(`/api/matches/${featuredLiveMatch!.id}`),
    enabled: Boolean(featuredLiveMatch?.id),
    refetchInterval: 8000,
  });

  const seriesQuery = useQuery({
    queryKey: ['series', 'popular'],
    queryFn: () => apiRequest<{ series: SeriesItem[] }>('/api/series'),
    refetchInterval: 30_000,
  });

  const teamsQuery = useQuery({
    queryKey: ['teams'],
    queryFn: () => apiRequest<{ teams: TeamDirectoryItem[] }>('/api/teams'),
  });

  const otherLiveMatches = featuredLiveMatch
    ? realLiveMatches.filter((m) => m.id !== featuredLiveMatch.id)
    : realLiveMatches;
  const upcomingMatches = useMemo(
    () =>
      publicMatches
        .filter((m) => m.status === 'upcoming')
        .sort((a, b) => {
          const tA = a.scheduledAt ? Date.parse(a.scheduledAt) : Number.MAX_SAFE_INTEGER;
          const tB = b.scheduledAt ? Date.parse(b.scheduledAt) : Number.MAX_SAFE_INTEGER;
          return tA - tB;
        }),
    [publicMatches]
  );
  const completedMatches = useMemo(
    () =>
      publicMatches
        .filter((m) => m.status === 'completed')
        .sort((a, b) => {
          const tA = Date.parse(a.scheduledAt || a.completedAt || a.updatedAt);
          const tB = Date.parse(b.scheduledAt || b.completedAt || b.updatedAt);
          return tB - tA;
        }),
    [publicMatches]
  );
  const nonLiveOtherMatches = useMemo(
    () =>
      publicMatches.filter(
        (m) => m.status === 'abandoned' || m.status === 'cancelled' || m.status === 'postponed'
      ),
    [publicMatches]
  );
  const seriesList = (seriesQuery.data?.series ?? []).filter((s) => !s.isDemo);
  const teamsList = teamsQuery.data?.teams ?? [];

  const hasActiveFilters =
    statusFilter !== 'all' ||
    categoryFilter !== 'all' ||
    Boolean(teamFilter || seriesFilter || dateFilter || search.trim());

  const clearFilters = () => {
    setSearch('');
    setStatusFilter('all');
    setCategoryFilter('all');
    setTeamFilter('');
    setSeriesFilter('');
    setDateFilter('');
  };

  return (
    <AppShell
      matchId={featuredLiveMatch?.id}
      navMatchId={primaryMatchId}
      match={featuredLiveMatch ? (featuredDetailQuery.data?.match ?? null) : null}
    >
      <div className="space-y-6">
        {matchesQuery.isLoading ? (
          <Skeleton className="h-44 w-full" />
        ) : matchesQuery.isError ? (
          <ErrorBanner
            message="Unable to load matches right now. Please try again shortly."
            onRetry={() => void matchesQuery.refetch()}
          />
        ) : !hasActiveFilters ? (
          featuredLiveMatch ? (
            <FeaturedScoreboard
              matchItem={featuredLiveMatch}
              detail={featuredDetailQuery.data?.match}
            />
          ) : (
            <section
              aria-label="Live match status"
              className="bg-surface border border-divider rounded-sm px-5 py-4 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="space-y-0.5">
                <h1 className="font-display font-bold text-2xl uppercase tracking-[0.02em] text-ink leading-none">
                  No live matches right now
                </h1>
                <p className="text-xs text-muted">
                  Check upcoming fixtures or browse recent results and series below.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setStatusFilter('upcoming')}
                  className="text-xs font-semibold px-3 py-1.5 rounded-sm bg-accent text-accent-ink hover:bg-accent-hover transition-colors"
                >
                  Upcoming fixtures
                </button>
                <Link
                  to="/series"
                  className="text-xs font-medium px-3 py-1.5 rounded-sm border border-divider-strong bg-elevated text-ink hover:border-accent hover:text-accent transition-colors"
                >
                  Browse series
                </Link>
              </div>
            </section>
          )
        ) : null}

        <Panel className="p-3.5 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1fr_180px_180px_160px] gap-2.5">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-dim absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search teams, venues, series..."
                className="pl-8 text-xs py-1.5"
                aria-label="Search matches"
              />
            </div>

            <select
              value={teamFilter}
              onChange={(e) => setTeamFilter(e.target.value)}
              aria-label="Filter by team"
              className="bg-surface border border-divider-strong rounded-sm px-2.5 py-1.5 text-xs text-ink focus:border-accent focus:outline-none"
            >
              <option value="">All Teams</option>
              {teamsList.map((t) => (
                <option key={t.id} value={t.shortName}>
                  {t.name} ({t.shortName})
                </option>
              ))}
            </select>

            <select
              value={seriesFilter}
              onChange={(e) => setSeriesFilter(e.target.value)}
              aria-label="Filter by series"
              className="bg-surface border border-divider-strong rounded-sm px-2.5 py-1.5 text-xs text-ink focus:border-accent focus:outline-none"
            >
              <option value="">All Series</option>
              {seriesList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.shortName}
                </option>
              ))}
            </select>

            <div className="relative flex items-center">
              <Calendar className="h-3.5 w-3.5 text-dim absolute left-2.5 pointer-events-none" aria-hidden="true" />
              <input
                type="date"
                value={dateFilter}
                onChange={(e) => setDateFilter(e.target.value)}
                aria-label="Filter by fixture date"
                className="bg-surface border border-divider-strong rounded-sm pl-8 pr-2.5 py-1.5 text-xs text-ink focus:border-accent focus:outline-none w-full"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 sm:gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by match status">
                {(['all', 'live', 'upcoming', 'completed'] as const).map((st) => (
                  <button
                    key={st}
                    type="button"
                    onClick={() => setStatusFilter(st)}
                    className={`px-2.5 py-1 rounded-sm text-[11px] font-medium capitalize border transition-colors ${
                      statusFilter === st
                        ? 'bg-accent text-accent-ink border-accent font-semibold'
                        : 'bg-canvas text-muted border-divider hover:text-ink'
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
              <span className="hidden sm:inline-block h-3.5 w-px bg-divider mx-1" aria-hidden="true" />
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by match category">
                {(['all', 'international', 'league', 'domestic'] as const).map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setCategoryFilter(cat)}
                    className={`px-2 py-1 rounded-sm text-[11px] font-medium capitalize border transition-colors ${
                      categoryFilter === cat
                        ? 'bg-elevated text-ink border-divider-strong font-semibold'
                        : 'bg-transparent text-dim border-transparent hover:text-muted'
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 text-[11px] text-accent font-semibold hover:underline"
              >
                <X className="h-3 w-3" />
                Clear filters
              </button>
            )}
          </div>
        </Panel>

        {hasActiveFilters && (
          <section className="space-y-3">
            <SectionLabel right={`${publicMatches.length} result${publicMatches.length === 1 ? '' : 's'}`}>
              Filtered Matches
            </SectionLabel>
            {publicMatches.length === 0 ? (
              <EmptyState
                compact
                title="No matches match your filters"
                description="Try clearing search or filter selections."
              />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                {publicMatches.map((m) => (
                  <MatchCard key={m.id} match={m} />
                ))}
              </div>
            )}
          </section>
        )}

        {!hasActiveFilters && otherLiveMatches.length > 0 && (
          <section className="space-y-2.5">
            <SectionLabel right={`${otherLiveMatches.length} more`}>
              More Live Matches
            </SectionLabel>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {otherLiveMatches.map((m) => (
                <MatchCard key={m.id} match={m} />
              ))}
            </div>
          </section>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          <section className="space-y-2.5">
            <SectionLabel right={`${upcomingMatches.length} scheduled`}>
              Upcoming Fixtures
            </SectionLabel>
            {upcomingMatches.length === 0 ? (
              <EmptyState
                compact
                title="No upcoming matches available right now."
                description="New fixtures appear here as series schedules are published."
              />
            ) : (
              <div className="grid grid-cols-1 gap-2.5">
                {(showAllUpcoming ? upcomingMatches : upcomingMatches.slice(0, 6)).map((m) => (
                  <MatchCard key={m.id} match={m} />
                ))}
                {upcomingMatches.length > 6 && (
                  <button
                    type="button"
                    onClick={() => setShowAllUpcoming((v) => !v)}
                    className="text-xs font-semibold text-accent hover:underline py-1 text-left"
                  >
                    {showAllUpcoming ? 'Show fewer upcoming fixtures' : `Show all ${upcomingMatches.length} upcoming fixtures`}
                  </button>
                )}
              </div>
            )}
          </section>

          <section className="space-y-2.5">
            <SectionLabel right={`${completedMatches.length} results`}>
              Recently Completed
            </SectionLabel>
            {completedMatches.length === 0 ? (
              <EmptyState
                compact
                title="No completed matches available yet."
                description="Final match results and summaries appear here once matches finish."
              />
            ) : (
              <div className="grid grid-cols-1 gap-2.5">
                {(showAllCompleted ? completedMatches : completedMatches.slice(0, 6)).map((m) => (
                  <MatchCard key={m.id} match={m} />
                ))}
                {completedMatches.length > 6 && (
                  <button
                    type="button"
                    onClick={() => setShowAllCompleted((v) => !v)}
                    className="text-xs font-semibold text-accent hover:underline py-1 text-left"
                  >
                    {showAllCompleted ? 'Show fewer completed matches' : `Show all ${completedMatches.length} completed matches`}
                  </button>
                )}
              </div>
            )}
          </section>
        </div>

        {!hasActiveFilters && nonLiveOtherMatches.length > 0 && (
          <section className="space-y-2.5">
            <SectionLabel right={`${nonLiveOtherMatches.length} match${nonLiveOtherMatches.length === 1 ? '' : 'es'}`}>
              Abandoned / Postponed / Cancelled
            </SectionLabel>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {nonLiveOtherMatches.map((m) => (
                <MatchCard key={m.id} match={m} />
              ))}
            </div>
          </section>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5 pt-1">
          <section className="space-y-2.5">
            <SectionLabel
              right={
                <Link to="/series" className="text-accent font-semibold hover:underline">
                  All →
                </Link>
              }
            >
              <span className="inline-flex items-center gap-1.5">
                <Trophy className="h-3 w-3 text-accent" />
                Series &amp; Tournaments
              </span>
            </SectionLabel>
            <div className="bg-surface border border-divider rounded-sm divide-y divide-divider">
              {seriesList.length === 0 ? (
                <p className="p-4 text-xs text-muted">No series available yet.</p>
              ) : (
                seriesList.slice(0, 5).map((s) => (
                  <Link
                    key={s.id}
                    to={`/series/${s.id}`}
                    className="px-3.5 py-3 flex items-center justify-between gap-2 hover:bg-elevated transition-colors"
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-ink truncate">{s.name}</div>
                      <div className="text-[10px] font-mono text-dim uppercase mt-0.5">
                        {s.format} • {s.matchCount} match{s.matchCount === 1 ? '' : 'es'}
                        {s.isDemo ? ' • Demo' : ''}
                      </div>
                    </div>
                    <ChevronRight className="h-3.5 w-3.5 text-dim shrink-0" />
                  </Link>
                ))
              )}
            </div>
          </section>

          <section className="space-y-2.5">
            <SectionLabel>
              <span className="inline-flex items-center gap-1.5">
                <Sparkles className="h-3 w-3 text-accent" />
                Cricket Insights
              </span>
            </SectionLabel>
            <Panel className="p-4 space-y-3">
              <div className="space-y-1">
                <h3 className="font-display font-bold text-xl uppercase tracking-[0.02em] text-ink leading-tight">
                  Ask AI
                </h3>
                <p className="text-xs text-muted leading-relaxed">
                  Query match scores, top scorers, bowling figures, and fall of wickets from verified match records.
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Link
                  to={featuredLiveMatch ? `/match/${featuredLiveMatch.id}/ask` : '/ai'}
                  className="text-[11px] font-medium px-2.5 py-1 rounded-sm bg-accent-soft text-accent border border-accent/35 hover:bg-accent hover:text-accent-ink transition-colors"
                >
                  Who is top scorer?
                </Link>
                <Link
                  to={`/match/${primaryMatchId}/predictions`}
                  className="text-[11px] font-medium px-2.5 py-1 rounded-sm bg-elevated text-ink border border-divider-strong hover:border-accent hover:text-accent transition-colors"
                >
                  Over predictions
                </Link>
              </div>
              <div className="pt-2 border-t border-divider flex items-center justify-between text-[11px] font-mono text-dim">
                <span>Match-data verified</span>
                <Link
                  to={`/match/${primaryMatchId}/leaderboard`}
                  className="text-accent font-sans font-semibold hover:underline"
                >
                  Leaderboard →
                </Link>
              </div>
            </Panel>
          </section>
        </div>
      </div>
    </AppShell>
  );
}
