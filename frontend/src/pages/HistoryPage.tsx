import React, { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Award, BarChart3, Search, Users } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { Badge, Button, EmptyState, Input, Panel, SectionLabel, Skeleton } from '../components/ui/Primitives';
import {
  HistoryAttributionNote,
  HistoryErrorPanel,
  HistoryPaginationBar,
  HistoryStatusBanner,
  HistoryUnavailablePanel,
} from '../components/history/HistoryStatePanels';
import {
  compareHistoryPlayers,
  formatDecimal,
  formatMetricLabel,
  formatOversFromBalls,
  formatScopeLabel,
  getHistoryLeaderboard,
  getHistoryRecords,
  getHistoryStatus,
  searchHistoryPlayers,
  shouldRetryHistoryQuery,
  type HistCompetitionScope,
  type HistFormat,
  type HistGender,
  type HistRecordMetric,
  type HistoricalCareerRow,
} from '../lib/historyApi';

type HistoryTab = 'players' | 'leaderboards' | 'records' | 'compare';

const FORMAT_OPTIONS: Array<{ value: HistFormat | ''; label: string }> = [
  { value: '', label: 'All formats' },
  { value: 'Test', label: 'Test' },
  { value: 'ODI', label: 'ODI' },
  { value: 'T20I', label: 'T20I' },
  { value: 'T20', label: 'T20' },
  { value: 'ODM', label: 'ODM' },
  { value: 'MDM', label: 'MDM' },
];

const SCOPE_OPTIONS: Array<{ value: HistCompetitionScope | ''; label: string }> = [
  { value: '', label: 'All scopes' },
  { value: 'INTL', label: 'International' },
  { value: 'IPL', label: 'IPL' },
  { value: 'DOMESTIC_T20', label: 'Domestic T20' },
  { value: 'OTHER', label: 'Other' },
];

const COMPETITION_OPTIONS = [
  { value: 'IPL', label: 'IPL' },
  { value: 'INTL_ODI', label: 'International ODI' },
  { value: 'INTL_T20I', label: 'International T20I' },
  { value: 'INTL_Test', label: 'International Test' },
  { value: 'Big Bash League', label: 'Big Bash League' },
  { value: 'Caribbean Premier League', label: 'Caribbean Premier League' },
  { value: "Women's Premier League", label: "Women's Premier League" },
];

const METRIC_OPTIONS: HistRecordMetric[] = [
  'runs',
  'wickets',
  'hundreds',
  'fifties',
  'sixes',
  'fours',
  'high_score',
  'five_fers',
];

const selectCls =
  'bg-surface border border-divider-strong rounded-sm px-2.5 py-2 text-xs sm:text-sm text-ink focus:border-accent focus:outline-none transition-colors';

const VALID_TABS: readonly HistoryTab[] = ['players', 'leaderboards', 'records', 'compare'];

export function HistoryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab') as HistoryTab | null;
  const activeTab: HistoryTab = rawTab && VALID_TABS.includes(rawTab) ? rawTab : 'players';
  const setActiveTab = (tab: HistoryTab) => {
    const next = new URLSearchParams(searchParams);
    if (tab === 'players') next.delete('tab');
    else next.set('tab', tab);
    setSearchParams(next);
  };

  // Read dataset status once (stale 5 min, zero polling)
  const statusQuery = useQuery({
    queryKey: ['history', 'status'],
    queryFn: getHistoryStatus,
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  const status = statusQuery.data;

  const tabs: Array<{ id: HistoryTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'players', label: 'Players', icon: Search },
    { id: 'leaderboards', label: 'Leaderboards', icon: BarChart3 },
    { id: 'records', label: 'Records', icon: Award },
    { id: 'compare', label: 'Compare', icon: Users },
  ];

  return (
    <AppShell>
      <div className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="text-[11px] font-mono uppercase tracking-[0.14em] text-accent">
              Historical Archive
            </p>
            <h1 className="font-display font-bold text-2xl sm:text-3xl tracking-tight text-ink uppercase">
              Cricket History &amp; Records
            </h1>
            <p className="text-xs sm:text-sm text-muted mt-0.5">
              Career totals, season trends, competition leaderboards, and player comparisons.
            </p>
          </div>
          <Badge tone="neutral">Read-only Archive</Badge>
        </div>

        {/* Status / Unavailable Handling */}
        {statusQuery.isLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : statusQuery.isError ? (
          <HistoryErrorPanel error={statusQuery.error} onRetry={() => statusQuery.refetch()} />
        ) : status ? (
          <>
            <HistoryStatusBanner status={status} />

            {/* Accessible Tab Bar */}
            <div
              role="tablist"
              aria-label="Historical cricket sections"
              className="grid grid-cols-4 sm:flex sm:items-center gap-0.5 sm:gap-1 border-b border-divider"
            >
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    id={`history-tab-${tab.id}`}
                    aria-selected={selected}
                    aria-controls={`history-panel-${tab.id}`}
                    onClick={() => setActiveTab(tab.id)}
                    className={`inline-flex items-center justify-center sm:justify-start gap-1 sm:gap-1.5 px-1.5 sm:px-3.5 py-2.5 text-[11px] sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${
                      selected
                        ? 'border-accent text-accent font-semibold'
                        : 'border-transparent text-muted hover:text-ink'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 hidden sm:inline shrink-0" aria-hidden="true" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>

            <div
              role="tabpanel"
              id={`history-panel-${activeTab}`}
              aria-labelledby={`history-tab-${activeTab}`}
            >
              {activeTab === 'players' && <PlayersSearchTab playersReady={status.tables.hist_players} />}
              {activeTab === 'leaderboards' && (
                <LeaderboardsTab
                  careerReady={status.tables.hist_career_stats}
                  seasonReady={status.tables.hist_season_stats}
                />
              )}
              {activeTab === 'records' && <RecordsTab recordsReady={status.tables.hist_competition_records} />}
              {activeTab === 'compare' && (
                <CompareTab
                  playersReady={status.tables.hist_players}
                  careerReady={status.tables.hist_career_stats}
                />
              )}
            </div>

            <HistoryAttributionNote attribution={status.attribution} />
          </>
        ) : (
          <HistoryUnavailablePanel />
        )}
      </div>
    </AppShell>
  );
}

// ============================================================
// Tab A: Player Search
// ============================================================
function PlayersSearchTab({ playersReady }: { playersReady: boolean }) {
  const [draftQ, setDraftQ] = useState('');
  const [appliedQ, setAppliedQ] = useState('');
  const [country, setCountry] = useState('');
  const [format, setFormat] = useState<HistFormat | ''>('');
  const [offset, setOffset] = useState(0);
  const limit = 20;

  const query = useQuery({
    queryKey: ['history', 'players', appliedQ, country, format, offset],
    queryFn: () => searchHistoryPlayers({ q: appliedQ || undefined, country: country || undefined, format, limit, offset }),
    enabled: playersReady,
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  if (!playersReady) {
    return (
      <EmptyState
        title="Player directory not yet populated"
        description="The hist_players table is currently empty. No player records are shown until the archive import completes."
      />
    );
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = draftQ.trim();
    if (cleaned.length === 1) return; // API requires >=2 chars
    setOffset(0);
    setAppliedQ(cleaned);
  };

  return (
    <div className="space-y-4">
      <Panel className="p-4">
        <form onSubmit={handleSubmit} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_180px_150px_auto] gap-2.5">
          <div>
            <label htmlFor="hist-player-q" className="sr-only">Search player name</label>
            <Input
              id="hist-player-q"
              value={draftQ}
              onChange={(e) => setDraftQ(e.target.value)}
              placeholder="Search player name (e.g. Kohli, Bumrah, Mandhana)"
            />
          </div>
          <div>
            <label htmlFor="hist-player-country" className="sr-only">Filter by country</label>
            <Input
              id="hist-player-country"
              value={country}
              onChange={(e) => {
                setOffset(0);
                setCountry(e.target.value);
              }}
              placeholder="Country (e.g. India)"
            />
          </div>
          <div>
            <label htmlFor="hist-player-format" className="sr-only">Filter by format</label>
            <select
              id="hist-player-format"
              value={format}
              onChange={(e) => {
                setOffset(0);
                setFormat(e.target.value as HistFormat | '');
              }}
              className={`${selectCls} w-full`}
            >
              {FORMAT_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <div className="flex items-center gap-2">
            <Button type="submit" variant="primary" size="md" className="flex-1 sm:flex-initial">
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
              Search
            </Button>
            {(appliedQ || country || format) && (
              <Button
                type="button"
                variant="ghost"
                size="md"
                onClick={() => {
                  setDraftQ('');
                  setAppliedQ('');
                  setCountry('');
                  setFormat('');
                  setOffset(0);
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </form>
        {draftQ.trim().length === 1 && (
          <p className="text-[11px] text-warning mt-2">Enter at least 2 characters to search by name.</p>
        )}
      </Panel>

      {query.isLoading ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : query.isError ? (
        <HistoryErrorPanel error={query.error} onRetry={() => query.refetch()} />
      ) : query.data && query.data.players.length > 0 ? (
        <Panel className="p-4">
          <SectionLabel right={`${query.data.players.length} shown`}>Historical Players</SectionLabel>
          <div className="mt-3 divide-y divide-divider">
            {query.data.players.map((p) => (
              <Link
                key={p.id}
                to={`/history/players/${encodeURIComponent(p.id)}`}
                className="py-3 flex flex-wrap items-center justify-between gap-2 hover:bg-elevated/60 px-2 -mx-2 rounded-sm transition-colors"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-ink">{p.name}</span>
                    <span className="text-xs text-muted">{p.country ?? 'Domestic / Unspecified'}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1 mt-1">
                    {p.formats.length > 0 ? (
                      p.formats.map((f) => (
                        <Badge key={f} tone="neutral">{f}</Badge>
                      ))
                    ) : (
                      <span className="text-[11px] text-dim">No format tags</span>
                    )}
                    <span className="text-[10px] font-mono text-dim ml-1">ID: {p.id}</span>
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 text-xs font-medium text-accent shrink-0">
                  Profile <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </Link>
            ))}
          </div>
          <HistoryPaginationBar
            offset={query.data.pagination.offset}
            limit={query.data.pagination.limit}
            count={query.data.pagination.count}
            hasMore={query.data.pagination.hasMore}
            onPrev={() => setOffset((o) => Math.max(0, o - limit))}
            onNext={() => setOffset((o) => o + limit)}
            disabled={query.isFetching}
          />
        </Panel>
      ) : (
        <EmptyState
          title="No matching historical players"
          description="Try a broader surname, remove country/format filters, or clear the search box."
        />
      )}
    </div>
  );
}

// ============================================================
// Tab B: Historical Leaderboards (Batting / Bowling, Career / Season)
// ============================================================
function LeaderboardsTab({ careerReady, seasonReady }: { careerReady: boolean; seasonReady: boolean }) {
  const [type, setType] = useState<'batting' | 'bowling'>('batting');
  const [mode, setMode] = useState<'career' | 'season'>('career');
  const [scope, setScope] = useState<HistCompetitionScope>('INTL');
  const [competition, setCompetition] = useState('IPL');
  const [format, setFormat] = useState<HistFormat>('ODI');
  const [seasonYear, setSeasonYear] = useState('2024');
  const [gender, setGender] = useState<HistGender>('male');
  const [offset, setOffset] = useState(0);
  const limit = 20;

  const parsedYear = mode === 'season' ? Number(seasonYear) : undefined;
  const yearValid = mode === 'career' || (Number.isInteger(parsedYear) && (parsedYear as number) >= 1877 && (parsedYear as number) <= 2100);
  const tableReady = mode === 'career' ? careerReady : seasonReady;

  const query = useQuery({
    queryKey: ['history', 'leaderboard', type, mode, scope, competition, format, seasonYear, gender, offset],
    queryFn: () =>
      getHistoryLeaderboard(type, {
        scope: mode === 'career' ? scope : undefined,
        competition: mode === 'season' ? competition : undefined,
        format,
        seasonYear: mode === 'season' ? parsedYear : undefined,
        gender,
        limit,
        offset,
      }),
    enabled: tableReady && yearValid,
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  return (
    <div className="space-y-4">
      <Panel className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex border border-divider-strong rounded-sm overflow-hidden">
            <button
              type="button"
              onClick={() => { setType('batting'); setOffset(0); }}
              className={`px-3 py-1.5 text-xs font-semibold transition-colors ${type === 'batting' ? 'bg-accent text-accent-ink' : 'bg-surface text-muted hover:text-ink'}`}
            >
              Batting
            </button>
            <button
              type="button"
              onClick={() => { setType('bowling'); setOffset(0); }}
              className={`px-3 py-1.5 text-xs font-semibold transition-colors ${type === 'bowling' ? 'bg-accent text-accent-ink' : 'bg-surface text-muted hover:text-ink'}`}
            >
              Bowling
            </button>
          </div>
          <div className="inline-flex border border-divider-strong rounded-sm overflow-hidden">
            <button
              type="button"
              onClick={() => { setMode('career'); setOffset(0); }}
              className={`px-3 py-1.5 text-xs font-semibold transition-colors ${mode === 'career' ? 'bg-brand text-brand-ink' : 'bg-surface text-muted hover:text-ink'}`}
            >
              Career
            </button>
            <button
              type="button"
              onClick={() => { setMode('season'); setFormat('T20'); setOffset(0); }}
              className={`px-3 py-1.5 text-xs font-semibold transition-colors ${mode === 'season' ? 'bg-brand text-brand-ink' : 'bg-surface text-muted hover:text-ink'}`}
            >
              Season
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          {mode === 'career' ? (
            <select
              aria-label="Competition scope"
              value={scope}
              onChange={(e) => {
                const next = e.target.value as HistCompetitionScope;
                setScope(next);
                if (next === 'IPL' || next === 'DOMESTIC_T20') setFormat('T20');
                setOffset(0);
              }}
              className={selectCls}
            >
              {SCOPE_OPTIONS.filter((o) => o.value !== '').map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          ) : (
            <select
              aria-label="Competition"
              value={competition}
              onChange={(e) => {
                const next = e.target.value;
                setCompetition(next);
                if (next === 'IPL' || /League/i.test(next)) setFormat('T20');
                else if (next === 'INTL_ODI') setFormat('ODI');
                else if (next === 'INTL_T20I') setFormat('T20I');
                else if (next === 'INTL_Test') setFormat('Test');
                setOffset(0);
              }}
              className={selectCls}
            >
              {COMPETITION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          )}

          <select
            aria-label="Format"
            value={format}
            onChange={(e) => { setFormat(e.target.value as HistFormat); setOffset(0); }}
            className={selectCls}
          >
            {FORMAT_OPTIONS.filter((o) => o.value !== '').map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>

          <select
            aria-label="Gender"
            value={gender}
            onChange={(e) => { setGender(e.target.value as HistGender); setOffset(0); }}
            className={selectCls}
          >
            <option value="male">Men's</option>
            <option value="female">Women's</option>
          </select>

          {mode === 'season' && (
            <Input
              aria-label="Season year"
              type="number"
              min={1877}
              max={2100}
              value={seasonYear}
              onChange={(e) => { setSeasonYear(e.target.value); setOffset(0); }}
              placeholder="Year (e.g. 2024)"
            />
          )}
        </div>
        {!yearValid && (
          <p className="text-[11px] text-warning">Enter a valid season year between 1877 and 2100.</p>
        )}
      </Panel>

      {!tableReady ? (
        <EmptyState
          title={mode === 'career' ? 'Career statistics not yet populated' : 'Season statistics not yet populated'}
          description={`The ${mode === 'career' ? 'hist_career_stats' : 'hist_season_stats'} table is currently empty. Leaderboards are hidden rather than displaying incomplete rankings.`}
        />
      ) : query.isLoading ? (
        <Skeleton className="h-56 w-full" />
      ) : query.isError ? (
        <HistoryErrorPanel error={query.error} onRetry={() => query.refetch()} />
      ) : query.data && query.data.leaders.length > 0 ? (
        <Panel className="p-4">
          <SectionLabel right={`${mode === 'season' ? `${competition} ${seasonYear}` : formatScopeLabel(scope)} • ${format} • ${gender === 'male' ? "Men's" : "Women's"}`}>
            {type === 'batting' ? 'Batting Leaderboard' : 'Bowling Leaderboard'}
          </SectionLabel>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-xs sm:text-sm border-collapse min-w-[600px]">
              <thead>
                <tr className="border-b border-divider text-[11px] font-mono uppercase tracking-[0.06em] text-muted">
                  <th className="py-2 pr-2 text-left">#</th>
                  <th className="py-2 px-2 text-left">Player</th>
                  <th className="py-2 px-2 text-right">M</th>
                  {type === 'batting' ? (
                    <>
                      <th className="py-2 px-2 text-right">Inn</th>
                      <th className="py-2 px-2 text-right text-ink">Runs</th>
                      <th className="py-2 px-2 text-right">Avg</th>
                      <th className="py-2 px-2 text-right">SR</th>
                      <th className="py-2 px-2 text-right">HS</th>
                      <th className="py-2 pl-2 text-right">100/50</th>
                    </>
                  ) : (
                    <>
                      <th className="py-2 px-2 text-right">Inn</th>
                      <th className="py-2 px-2 text-right text-ink">Wkts</th>
                      <th className="py-2 px-2 text-right">Overs</th>
                      <th className="py-2 px-2 text-right">Avg</th>
                      <th className="py-2 px-2 text-right">Econ</th>
                      <th className="py-2 pl-2 text-right">Best</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-divider tabular-nums">
                {query.data.leaders.map((row) => (
                  <tr key={`${row.playerId}-${row.rank}`} className="hover:bg-elevated/50">
                    <td className="py-2.5 pr-2 font-mono text-dim">{row.rank}</td>
                    <td className="py-2.5 px-2">
                      <Link to={`/history/players/${encodeURIComponent(row.playerId)}`} className="font-semibold text-ink hover:text-accent">
                        {row.playerName}
                      </Link>
                      {row.country && <span className="text-[11px] text-dim ml-2">{row.country}</span>}
                    </td>
                    <td className="py-2.5 px-2 text-right text-muted">{row.matches}</td>
                    {type === 'batting' ? (
                      <>
                        <td className="py-2.5 px-2 text-right text-muted">{row.innings ?? 0}</td>
                        <td className="py-2.5 px-2 text-right font-semibold text-ink">{row.runs ?? 0}</td>
                        <td className="py-2.5 px-2 text-right">{formatDecimal(row.battingAvg)}</td>
                        <td className="py-2.5 px-2 text-right">{formatDecimal(row.strikeRate)}</td>
                        <td className="py-2.5 px-2 text-right font-mono">{row.highScore ?? '—'}</td>
                        <td className="py-2.5 pl-2 text-right text-muted">{row.hundreds ?? 0}/{row.fifties ?? 0}</td>
                      </>
                    ) : (
                      <>
                        <td className="py-2.5 px-2 text-right text-muted">{row.bowlInnings ?? 0}</td>
                        <td className="py-2.5 px-2 text-right font-semibold text-ink">{row.wickets ?? 0}</td>
                        <td className="py-2.5 px-2 text-right font-mono">{formatOversFromBalls(row.legalBalls)}</td>
                        <td className="py-2.5 px-2 text-right">{formatDecimal(row.bowlingAvg)}</td>
                        <td className="py-2.5 px-2 text-right">{formatDecimal(row.economy)}</td>
                        <td className="py-2.5 pl-2 text-right font-mono">{row.bestBowling ?? '—'}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <HistoryPaginationBar
            offset={query.data.pagination.offset}
            limit={query.data.pagination.limit}
            count={query.data.pagination.count}
            hasMore={query.data.pagination.hasMore}
            onPrev={() => setOffset((o) => Math.max(0, o - limit))}
            onNext={() => setOffset((o) => o + limit)}
            disabled={query.isFetching}
          />
        </Panel>
      ) : (
        <EmptyState
          title="No leaderboard entries for these filters"
          description="Try a different competition, format, gender, or season year."
        />
      )}
    </div>
  );
}

// ============================================================
// Tab C: Competition Records
// ============================================================
function RecordsTab({ recordsReady }: { recordsReady: boolean }) {
  const [competition, setCompetition] = useState('IPL');
  const [gender, setGender] = useState<HistGender>('male');
  const [metric, setMetric] = useState<HistRecordMetric>('runs');
  const [offset, setOffset] = useState(0);
  const limit = 20;

  const query = useQuery({
    queryKey: ['history', 'records', competition, gender, metric, offset],
    queryFn: () => getHistoryRecords({ competition, gender, metric, limit, offset }),
    enabled: recordsReady,
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  if (!recordsReady) {
    return (
      <EmptyState
        title="Competition records not yet populated"
        description="The hist_competition_records table is currently empty because the full historical import has not completed yet."
      />
    );
  }

  return (
    <div className="space-y-4">
      <Panel className="p-4 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
        <select
          aria-label="Competition"
          value={competition}
          onChange={(e) => { setCompetition(e.target.value); setOffset(0); }}
          className={selectCls}
        >
          {COMPETITION_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        <select
          aria-label="Gender"
          value={gender}
          onChange={(e) => { setGender(e.target.value as HistGender); setOffset(0); }}
          className={selectCls}
        >
          <option value="male">Men's</option>
          <option value="female">Women's</option>
        </select>
        <select
          aria-label="Record metric"
          value={metric}
          onChange={(e) => { setMetric(e.target.value as HistRecordMetric); setOffset(0); }}
          className={selectCls}
        >
          {METRIC_OPTIONS.map((m) => (
            <option key={m} value={m}>{formatMetricLabel(m)}</option>
          ))}
        </select>
      </Panel>

      {query.isLoading ? (
        <Skeleton className="h-48 w-full" />
      ) : query.isError ? (
        <HistoryErrorPanel error={query.error} onRetry={() => query.refetch()} />
      ) : query.data && query.data.records.length > 0 ? (
        <Panel className="p-4">
          <SectionLabel right={`${competition} • ${gender === 'male' ? "Men's" : "Women's"}`}>
            {formatMetricLabel(metric)} Records
          </SectionLabel>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-xs sm:text-sm border-collapse min-w-[420px]">
              <thead>
                <tr className="border-b border-divider text-[11px] font-mono uppercase tracking-[0.06em] text-muted">
                  <th className="py-2 pr-2 text-left">Rank</th>
                  <th className="py-2 px-2 text-left">Player</th>
                  <th className="py-2 px-2 text-left">Category</th>
                  <th className="py-2 pl-2 text-right text-ink">{formatMetricLabel(metric)}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-divider tabular-nums">
                {query.data.records.map((r) => (
                  <tr key={`${r.competition}-${r.gender}-${r.metric}-${r.rank}`} className="hover:bg-elevated/50">
                    <td className="py-2.5 pr-2 font-mono text-dim">{r.rank}</td>
                    <td className="py-2.5 px-2">
                      <Link to={`/history/players/${encodeURIComponent(r.playerId)}`} className="font-semibold text-ink hover:text-accent">
                        {r.playerName}
                      </Link>
                      {r.country && <span className="text-[11px] text-dim ml-2">{r.country}</span>}
                    </td>
                    <td className="py-2.5 px-2 text-muted">
                      {r.seasonYear ? `${r.seasonYear} Season` : 'All-time (Cricsheet)'}
                    </td>
                    <td className="py-2.5 pl-2 text-right font-semibold text-ink">{r.value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <HistoryPaginationBar
            offset={query.data.pagination.offset}
            limit={query.data.pagination.limit}
            count={query.data.pagination.count}
            hasMore={query.data.pagination.hasMore}
            onPrev={() => setOffset((o) => Math.max(0, o - limit))}
            onNext={() => setOffset((o) => o + limit)}
            disabled={query.isFetching}
          />
        </Panel>
      ) : (
        <EmptyState
          title="No records available for this selection"
          description="Try another competition, gender, or statistical metric."
        />
      )}
    </div>
  );
}

// ============================================================
// Tab D: Player Comparison
// ============================================================
function CompareTab({ playersReady, careerReady }: { playersReady: boolean; careerReady: boolean }) {
  const [draftA, setDraftA] = useState('');
  const [draftB, setDraftB] = useState('');
  const [scope, setScope] = useState<HistCompetitionScope | ''>('INTL');
  const [format, setFormat] = useState<HistFormat | ''>('ODI');
  const [gender, setGender] = useState<HistGender | ''>('');
  const [submitted, setSubmitted] = useState<{
    playerA: string;
    playerB: string;
    scope: HistCompetitionScope | '';
    format: HistFormat | '';
    gender: HistGender | '';
  } | null>(null);

  const query = useQuery({
    queryKey: ['history', 'compare', submitted],
    queryFn: () => compareHistoryPlayers(submitted!),
    enabled: Boolean(submitted && playersReady && careerReady),
    staleTime: 5 * 60_000,
    retry: shouldRetryHistoryQuery,
  });

  if (!playersReady || !careerReady) {
    return (
      <EmptyState
        title="Comparison unavailable"
        description="Player comparison requires both hist_players and hist_career_stats to be populated."
      />
    );
  }

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const a = draftA.trim();
    const b = draftB.trim();
    if (a.length < 2 || b.length < 2) return;
    setSubmitted({ playerA: a, playerB: b, scope, format, gender });
  };

  const renderStatVal = (row: HistoricalCareerRow | undefined, getter: (r: HistoricalCareerRow) => string | number) =>
    row ? getter(row) : '—';

  const rowA = query.data?.playerA.stats[0];
  const rowB = query.data?.playerB.stats[0];

  return (
    <div className="space-y-4">
      <Panel className="p-4">
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label htmlFor="cmp-a" className="block text-[11px] font-mono uppercase tracking-[0.06em] text-muted mb-1">Player A</label>
              <Input id="cmp-a" value={draftA} onChange={(e) => setDraftA(e.target.value)} placeholder="e.g. Virat Kohli or ba607b88" />
            </div>
            <div>
              <label htmlFor="cmp-b" className="block text-[11px] font-mono uppercase tracking-[0.06em] text-muted mb-1">Player B</label>
              <Input id="cmp-b" value={draftB} onChange={(e) => setDraftB(e.target.value)} placeholder="e.g. Rohit Sharma or 740742ef" />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
            <select aria-label="Comparison scope" value={scope} onChange={(e) => setScope(e.target.value as HistCompetitionScope | '')} className={selectCls}>
              {SCOPE_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <select aria-label="Comparison format" value={format} onChange={(e) => setFormat(e.target.value as HistFormat | '')} className={selectCls}>
              {FORMAT_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <select aria-label="Comparison gender" value={gender} onChange={(e) => setGender(e.target.value as HistGender | '')} className={selectCls}>
              <option value="">Any gender</option>
              <option value="male">Men's</option>
              <option value="female">Women's</option>
            </select>
            <Button type="submit" variant="primary" disabled={draftA.trim().length < 2 || draftB.trim().length < 2}>
              Compare
            </Button>
          </div>
        </form>
      </Panel>

      {!submitted ? (
        <EmptyState
          title="Compare two players side-by-side"
          description="Enter two player names or Cricsheet IDs above and choose a matching scope and format."
        />
      ) : query.isLoading ? (
        <Skeleton className="h-52 w-full" />
      ) : query.isError ? (
        <HistoryErrorPanel error={query.error} onRetry={() => query.refetch()} />
      ) : query.data ? (
        <Panel className="p-4 space-y-3">
          <SectionLabel right={`${submitted.scope || 'ALL'} • ${submitted.format || 'ALL'}`}>
            Historical Career Comparison
          </SectionLabel>

          {(!query.data.playerA.player || !query.data.playerB.player) && (
            <p className="text-xs text-warning">
              {!query.data.playerA.player ? `Could not find "${submitted.playerA}". ` : ''}
              {!query.data.playerB.player ? `Could not find "${submitted.playerB}".` : ''}
            </p>
          )}

          {rowA && rowB && (rowA.gender !== rowB.gender || rowA.format !== rowB.format || rowA.competitionScope !== rowB.competitionScope) && (
            <p className="text-xs text-warning">
              Selected rows have differing format, scope, or gender. Narrow the filters above for an exact like-for-like comparison.
            </p>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-xs sm:text-sm border-collapse min-w-[440px]">
              <thead>
                <tr className="border-b border-divider text-[11px] font-mono uppercase tracking-[0.06em] text-muted">
                  <th className="py-2 pr-2 text-left">Metric</th>
                  <th className="py-2 px-2 text-right">
                    {query.data.playerA.player ? (
                      <Link to={`/history/players/${encodeURIComponent(query.data.playerA.player.id)}`} className="text-ink hover:text-accent">
                        {query.data.playerA.player.name}
                      </Link>
                    ) : (
                      submitted.playerA
                    )}
                  </th>
                  <th className="py-2 pl-2 text-right">
                    {query.data.playerB.player ? (
                      <Link to={`/history/players/${encodeURIComponent(query.data.playerB.player.id)}`} className="text-ink hover:text-accent">
                        {query.data.playerB.player.name}
                      </Link>
                    ) : (
                      submitted.playerB
                    )}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-divider tabular-nums">
                {[
                  ['Scope / Format', (r: HistoricalCareerRow) => `${formatScopeLabel(r.competitionScope)} • ${r.format} (${r.gender})`],
                  ['Matches', (r: HistoricalCareerRow) => r.matches],
                  ['Innings (NO)', (r: HistoricalCareerRow) => `${r.innings} (${r.notOuts})`],
                  ['Runs', (r: HistoricalCareerRow) => r.runs],
                  ['Batting Avg', (r: HistoricalCareerRow) => formatDecimal(r.battingAvg)],
                  ['Strike Rate', (r: HistoricalCareerRow) => formatDecimal(r.strikeRate)],
                  ['High Score', (r: HistoricalCareerRow) => r.highScoreDisplay],
                  ['100s / 50s', (r: HistoricalCareerRow) => `${r.hundreds} / ${r.fifties}`],
                  ['Wickets', (r: HistoricalCareerRow) => r.wickets],
                  ['Economy', (r: HistoricalCareerRow) => formatDecimal(r.economy)],
                  ['Best Bowling', (r: HistoricalCareerRow) => r.bestBowlingDisplay ?? '—'],
                ].map(([label, fn]) => (
                  <tr key={label as string}>
                    <td className="py-2 pr-2 text-muted">{label as string}</td>
                    <td className="py-2 px-2 text-right font-medium text-ink">
                      {renderStatVal(rowA, fn as (r: HistoricalCareerRow) => string | number)}
                    </td>
                    <td className="py-2 pl-2 text-right font-medium text-ink">
                      {renderStatVal(rowB, fn as (r: HistoricalCareerRow) => string | number)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!query.data.meta.isComplete && (
            <p className="text-[11px] text-warning">{query.data.meta.coverageNote}</p>
          )}
        </Panel>
      ) : null}
    </div>
  );
}
