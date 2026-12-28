import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Badge, EmptyState, Input, Panel, SectionLabel, Skeleton } from '../components/ui/Primitives';
import {
  HistoryAttributionNote,
  HistoryErrorPanel,
  HistoryPaginationBar,
  HistoryStatusBanner,
} from '../components/history/HistoryStatePanels';
import {
  formatDecimal,
  formatOversFromBalls,
  formatScopeLabel,
  getHistoryPlayer,
  getHistoryPlayerCareer,
  getHistoryPlayerSeasons,
  shouldRetryHistoryQuery,
  type HistCompetitionScope,
  type HistFormat,
  type HistGender,
} from '../lib/historyApi';

const selectCls =
  'bg-surface border border-divider-strong rounded-sm px-2.5 py-2 text-xs sm:text-sm text-ink focus:border-accent focus:outline-none transition-colors';

export function HistoryPlayerPage() {
  const { id = '' } = useParams<{ id: string }>();

  const [careerScope, setCareerScope] = useState<HistCompetitionScope | ''>('');
  const [careerFormat, setCareerFormat] = useState<HistFormat | ''>('');
  const [careerGender, setCareerGender] = useState<HistGender | ''>('');

  const [seasonComp, setSeasonComp] = useState('');
  const [seasonFormat, setSeasonFormat] = useState<HistFormat | ''>('');
  const [seasonYear, setSeasonYear] = useState('');
  const [seasonGender, setSeasonGender] = useState<HistGender | ''>('');
  const [seasonOffset, setSeasonOffset] = useState(0);
  const seasonLimit = 15;

  const profileQuery = useQuery({
    queryKey: ['history', 'player', id],
    queryFn: () => getHistoryPlayer(id),
    enabled: Boolean(id),
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  const hasCareerFilters = Boolean(careerScope || careerFormat || careerGender);
  const careerFilteredQuery = useQuery({
    queryKey: ['history', 'career', id, careerScope, careerFormat, careerGender],
    queryFn: () =>
      getHistoryPlayerCareer(id, {
        scope: careerScope,
        format: careerFormat,
        gender: careerGender,
      }),
    enabled: Boolean(id && profileQuery.data && hasCareerFilters),
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  const parsedYear = seasonYear.trim() ? Number(seasonYear.trim()) : undefined;
  const yearValid = parsedYear === undefined || (Number.isInteger(parsedYear) && parsedYear >= 1877 && parsedYear <= 2100);
  const seasonsReady = Boolean(profileQuery.data?.meta.tables.hist_season_stats);

  const seasonsQuery = useQuery({
    queryKey: ['history', 'seasons', id, seasonComp, seasonFormat, seasonYear, seasonGender, seasonOffset],
    queryFn: () =>
      getHistoryPlayerSeasons(id, {
        competition: seasonComp || undefined,
        format: seasonFormat,
        seasonYear: parsedYear,
        gender: seasonGender,
        limit: seasonLimit,
        offset: seasonOffset,
      }),
    enabled: Boolean(id && profileQuery.data && seasonsReady && yearValid),
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  const careerRows = hasCareerFilters
    ? careerFilteredQuery.data?.career ?? []
    : profileQuery.data?.career ?? [];

  return (
    <AppShell>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Link to="/history" className="inline-flex items-center gap-1.5 text-xs font-medium text-muted hover:text-accent">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            Back to Historical Archive
          </Link>
          <Badge tone="neutral">Historical Data • Not Live Match</Badge>
        </div>

        {profileQuery.isLoading ? (
          <div className="space-y-3">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-48 w-full" />
          </div>
        ) : profileQuery.isError ? (
          <HistoryErrorPanel error={profileQuery.error} onRetry={() => profileQuery.refetch()} />
        ) : profileQuery.data ? (
          <>
            <Panel className="p-4 sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h1 className="font-display font-bold text-2xl sm:text-3xl text-ink uppercase tracking-tight">
                    {profileQuery.data.player.name}
                  </h1>
                  <p className="text-xs sm:text-sm text-muted mt-0.5">
                    {profileQuery.data.player.country ?? 'Domestic / Unspecified Country'} • Cricsheet ID:{' '}
                    <span className="font-mono text-ink">{profileQuery.data.player.id}</span>
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {profileQuery.data.player.formats.map((f) => (
                    <Badge key={f} tone="accent">{f}</Badge>
                  ))}
                </div>
              </div>
            </Panel>

            {!profileQuery.data.meta.isComplete && (
              <HistoryStatusBanner status={profileQuery.data.meta} />
            )}

            {/* Career Stats */}
            <Panel className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SectionLabel>Career Statistics</SectionLabel>
                <div className="flex flex-wrap gap-2">
                  <select aria-label="Career scope" value={careerScope} onChange={(e) => setCareerScope(e.target.value as HistCompetitionScope | '')} className={selectCls}>
                    <option value="">All scopes</option>
                    <option value="INTL">International</option>
                    <option value="IPL">IPL</option>
                    <option value="DOMESTIC_T20">Domestic T20</option>
                    <option value="OTHER">Other</option>
                  </select>
                  <select aria-label="Career format" value={careerFormat} onChange={(e) => setCareerFormat(e.target.value as HistFormat | '')} className={selectCls}>
                    <option value="">All formats</option>
                    <option value="Test">Test</option>
                    <option value="ODI">ODI</option>
                    <option value="T20I">T20I</option>
                    <option value="T20">T20</option>
                    <option value="ODM">ODM</option>
                    <option value="MDM">MDM</option>
                  </select>
                  <select aria-label="Career gender" value={careerGender} onChange={(e) => setCareerGender(e.target.value as HistGender | '')} className={selectCls}>
                    <option value="">Any gender</option>
                    <option value="male">Men's</option>
                    <option value="female">Women's</option>
                  </select>
                </div>
              </div>

              {careerFilteredQuery.isLoading ? (
                <Skeleton className="h-32 w-full" />
              ) : careerFilteredQuery.isError ? (
                <HistoryErrorPanel error={careerFilteredQuery.error} />
              ) : careerRows.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs sm:text-sm border-collapse min-w-[740px]">
                    <thead>
                      <tr className="border-b border-divider text-[11px] font-mono uppercase tracking-[0.06em] text-muted">
                        <th className="py-2 pr-2 text-left">Scope / Format</th>
                        <th className="py-2 px-2 text-right">M</th>
                        <th className="py-2 px-2 text-right">Inn (NO)</th>
                        <th className="py-2 px-2 text-right text-ink">Runs</th>
                        <th className="py-2 px-2 text-right">Avg</th>
                        <th className="py-2 px-2 text-right">SR</th>
                        <th className="py-2 px-2 text-right">HS</th>
                        <th className="py-2 px-2 text-right">100/50</th>
                        <th className="py-2 px-2 text-right text-ink">Wkts</th>
                        <th className="py-2 px-2 text-right">Overs</th>
                        <th className="py-2 px-2 text-right">Econ</th>
                        <th className="py-2 pl-2 text-right">Best</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-divider tabular-nums">
                      {careerRows.map((r) => (
                        <tr key={`${r.competitionScope}-${r.format}-${r.gender}`}>
                          <td className="py-2.5 pr-2 font-medium text-ink whitespace-nowrap">
                            {formatScopeLabel(r.competitionScope)} • {r.format}{' '}
                            <span className="text-[10px] font-mono text-dim uppercase">{r.gender}</span>
                          </td>
                          <td className="py-2.5 px-2 text-right text-muted">{r.matches}</td>
                          <td className="py-2.5 px-2 text-right text-muted">{r.innings} ({r.notOuts})</td>
                          <td className="py-2.5 px-2 text-right font-semibold text-ink">{r.runs}</td>
                          <td className="py-2.5 px-2 text-right">{formatDecimal(r.battingAvg)}</td>
                          <td className="py-2.5 px-2 text-right">{formatDecimal(r.strikeRate)}</td>
                          <td className="py-2.5 px-2 text-right font-mono">{r.highScoreDisplay}</td>
                          <td className="py-2.5 px-2 text-right text-muted">{r.hundreds}/{r.fifties}</td>
                          <td className="py-2.5 px-2 text-right font-semibold text-ink">{r.wickets}</td>
                          <td className="py-2.5 px-2 text-right font-mono">{formatOversFromBalls(r.legalBalls)}</td>
                          <td className="py-2.5 px-2 text-right">{formatDecimal(r.economy)}</td>
                          <td className="py-2.5 pl-2 text-right font-mono">{r.bestBowlingDisplay ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState
                  compact
                  title={
                    profileQuery.data.meta.tables.hist_career_stats
                      ? 'No career stats match these filters'
                      : 'Career table not yet populated'
                  }
                  description={
                    profileQuery.data.meta.tables.hist_career_stats
                      ? profileQuery.data.meta.isComplete
                        ? 'Try removing format, scope, or gender filters.'
                        : 'The historical import is incomplete; missing stats do not mean zero career runs or wickets.'
                      : 'The hist_career_stats table is currently empty.'
                  }
                />
              )}
            </Panel>

            {/* Season-by-Season Stats */}
            <Panel className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <SectionLabel>Season-by-Season Performance</SectionLabel>
                <div className="flex flex-wrap gap-2">
                  <Input
                    aria-label="Season competition filter"
                    value={seasonComp}
                    onChange={(e) => { setSeasonComp(e.target.value); setSeasonOffset(0); }}
                    placeholder="Competition (e.g. IPL)"
                    className="w-40 py-1.5 text-xs"
                  />
                  <select aria-label="Season format" value={seasonFormat} onChange={(e) => { setSeasonFormat(e.target.value as HistFormat | ''); setSeasonOffset(0); }} className={selectCls}>
                    <option value="">All formats</option>
                    <option value="Test">Test</option>
                    <option value="ODI">ODI</option>
                    <option value="T20I">T20I</option>
                    <option value="T20">T20</option>
                  </select>
                  <Input
                    aria-label="Season year filter"
                    type="number"
                    min={1877}
                    max={2100}
                    value={seasonYear}
                    onChange={(e) => { setSeasonYear(e.target.value); setSeasonOffset(0); }}
                    placeholder="Year"
                    className="w-24 py-1.5 text-xs"
                  />
                  <select aria-label="Season gender" value={seasonGender} onChange={(e) => { setSeasonGender(e.target.value as HistGender | ''); setSeasonOffset(0); }} className={selectCls}>
                    <option value="">Any gender</option>
                    <option value="male">Men's</option>
                    <option value="female">Women's</option>
                  </select>
                </div>
              </div>

              {!seasonsReady ? (
                <EmptyState
                  compact
                  title="Season statistics not yet populated"
                  description="The hist_season_stats table is currently empty because the full historical import has not finished yet."
                />
              ) : !yearValid ? (
                <p className="text-xs text-warning">Enter a valid year between 1877 and 2100.</p>
              ) : seasonsQuery.isLoading ? (
                <Skeleton className="h-36 w-full" />
              ) : seasonsQuery.isError ? (
                <HistoryErrorPanel error={seasonsQuery.error} onRetry={() => seasonsQuery.refetch()} />
              ) : seasonsQuery.data && seasonsQuery.data.seasons.length > 0 ? (
                <>
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs sm:text-sm border-collapse min-w-[660px]">
                      <thead>
                        <tr className="border-b border-divider text-[11px] font-mono uppercase tracking-[0.06em] text-muted">
                          <th className="py-2 pr-2 text-left">Year</th>
                          <th className="py-2 px-2 text-left">Competition / Format</th>
                          <th className="py-2 px-2 text-right">M</th>
                          <th className="py-2 px-2 text-right text-ink">Runs</th>
                          <th className="py-2 px-2 text-right">Avg</th>
                          <th className="py-2 px-2 text-right">SR</th>
                          <th className="py-2 px-2 text-right">HS</th>
                          <th className="py-2 px-2 text-right text-ink">Wkts</th>
                          <th className="py-2 pl-2 text-right">Econ</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-divider tabular-nums">
                        {seasonsQuery.data.seasons.map((s) => (
                          <tr key={`${s.seasonYear}-${s.competition}-${s.format}-${s.gender}`}>
                            <td className="py-2 pr-2 font-mono font-semibold text-ink">{s.seasonYear}</td>
                            <td className="py-2 px-2 text-muted">{s.competition} • {s.format}</td>
                            <td className="py-2 px-2 text-right text-muted">{s.matches}</td>
                            <td className="py-2 px-2 text-right font-semibold text-ink">{s.runs}</td>
                            <td className="py-2 px-2 text-right">{formatDecimal(s.battingAvg)}</td>
                            <td className="py-2 px-2 text-right">{formatDecimal(s.strikeRate)}</td>
                            <td className="py-2 px-2 text-right font-mono">{s.highScoreDisplay}</td>
                            <td className="py-2 px-2 text-right font-semibold text-ink">{s.wickets}</td>
                            <td className="py-2 pl-2 text-right">{formatDecimal(s.economy)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <HistoryPaginationBar
                    offset={seasonsQuery.data.pagination.offset}
                    limit={seasonsQuery.data.pagination.limit}
                    count={seasonsQuery.data.pagination.count}
                    hasMore={seasonsQuery.data.pagination.hasMore}
                    onPrev={() => setSeasonOffset((o) => Math.max(0, o - seasonLimit))}
                    onNext={() => setSeasonOffset((o) => o + seasonLimit)}
                    disabled={seasonsQuery.isFetching}
                  />
                </>
              ) : (
                <EmptyState
                  compact
                  title="No season rows match these filters"
                  description="Try clearing the competition, format, year, or gender filters."
                />
              )}
            </Panel>

            <HistoryAttributionNote attribution={profileQuery.data.meta.attribution} />
          </>
        ) : null}
      </div>
    </AppShell>
  );
}
