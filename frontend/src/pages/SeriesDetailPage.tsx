import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { apiRequest } from '../lib/api';
import { Badge, EmptyState, ErrorBanner, LiveDot, Panel, Skeleton } from '../components/ui/Primitives';
import { formatISTDate, formatISTDateTime } from '../lib/format';
import type { SeriesDetail } from '../types';

export function SeriesDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [tab, setTab] = useState<'fixtures' | 'standings'>('fixtures');

  const query = useQuery({
    queryKey: ['series-detail', id],
    queryFn: () => apiRequest<{ series: SeriesDetail }>(`/api/series/${id}`),
    enabled: Boolean(id),
  });

  const series = query.data?.series;

  return (
    <AppShell>
      <div className="space-y-5">
        <Link
          to="/series"
          className="inline-flex items-center gap-1.5 text-xs text-muted hover:text-ink"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Back to Series
        </Link>

        {query.isLoading ? (
          <Skeleton className="h-48 w-full" />
        ) : query.isError || !series ? (
          <ErrorBanner message="Could not load series details." onRetry={() => void query.refetch()} />
        ) : (
          <>
            <div className="pb-3 border-b border-divider space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={series.status === 'live' ? 'accent' : 'neutral'}>{series.status}</Badge>
                <Badge tone="neutral">{series.category}</Badge>
                <Badge tone="neutral">{series.format}</Badge>
                {series.isDemo && <Badge tone="warning">Simulated match</Badge>}
              </div>
              <h1 className="font-display font-bold text-3xl uppercase tracking-[0.03em] text-ink leading-none">
                {series.name}
              </h1>
            </div>

            <div className="flex items-center gap-1 border-b border-divider">
              <button
                type="button"
                onClick={() => setTab('fixtures')}
                className={`px-3 py-2 text-xs sm:text-sm font-medium border-b-2 transition-colors ${
                  tab === 'fixtures'
                    ? 'border-accent text-accent'
                    : 'border-transparent text-muted hover:text-ink'
                }`}
              >
                Fixtures &amp; Results ({series.matches.length})
              </button>
              <button
                type="button"
                onClick={() => setTab('standings')}
                className={`px-3 py-2 text-xs sm:text-sm font-medium border-b-2 transition-colors ${
                  tab === 'standings'
                    ? 'border-accent text-accent'
                    : 'border-transparent text-muted hover:text-ink'
                }`}
              >
                Points Table ({series.standings.length})
              </button>
            </div>

            {tab === 'fixtures' ? (
              series.matches.length === 0 ? (
                <EmptyState
                  title="No fixtures linked yet"
                  description="Match fixtures populate automatically as provider data syncs."
                />
              ) : (
                <div className="border border-divider rounded-sm divide-y divide-divider bg-surface">
                  {series.matches.map((m) => (
                    <Link
                      key={m.id}
                      to={`/match/${m.id}`}
                      className="px-4 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 hover:bg-elevated/45 transition-colors"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={m.status === 'live' ? 'accent' : m.status === 'upcoming' ? 'warning' : 'neutral'}>
                            {m.status === 'live' && <LiveDot state="live" />}
                            <span>{m.status}</span>
                          </Badge>
                          {m.sourceType === 'CRICKETDATA' && (
                            <Badge tone="neutral">CricketData.org</Badge>
                          )}
                          <span className="text-xs text-dim font-mono">
                            {m.matchNumber || m.format}
                          </span>
                          {m.scheduledAt && (
                            <span className="text-[11px] text-dim font-mono tabular-nums">
                              {m.status === 'upcoming' ? formatISTDateTime(m.scheduledAt) : formatISTDate(m.scheduledAt)}
                            </span>
                          )}
                        </div>
                        <div className="text-sm font-semibold text-ink truncate">{m.title}</div>
                        <div className="text-xs text-muted truncate">{m.venue}</div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <div className="text-right font-mono text-xs tabular-nums">
                          <div className="text-accent font-bold">
                            {m.liveScore || m.resultText || m.statusText || (m.status === 'upcoming' ? 'Scheduled' : m.status)}
                          </div>
                        </div>
                        <ChevronRight className="h-4 w-4 text-dim" />
                      </div>
                    </Link>
                  ))}
                </div>
              )
            ) : series.standings.length === 0 ? (
              <EmptyState
                title="No standings available"
                description="Tournament points tables populate when provided by an authorized cricket data provider."
              />
            ) : (
              <Panel className="overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-divider text-[10px] uppercase tracking-[0.1em] text-dim text-left">
                        <th className="py-2.5 px-4">Pos</th>
                        <th className="py-2.5 px-2">Team</th>
                        <th className="py-2.5 px-2 text-right">P</th>
                        <th className="py-2.5 px-2 text-right">W</th>
                        <th className="py-2.5 px-2 text-right">L</th>
                        <th className="py-2.5 px-2 text-right">NR</th>
                        <th className="py-2.5 px-2 text-right">Pts</th>
                        <th className="py-2.5 px-4 text-right">NRR</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-divider/60">
                      {series.standings.map((st) => (
                        <tr key={`${st.groupName}-${st.team.id}`} className="hover:bg-elevated/35">
                          <td className="py-2.5 px-4 font-mono tabular-nums text-dim">{st.position}</td>
                          <td className="py-2.5 px-2 font-semibold text-ink">{st.team.name}</td>
                          <td className="py-2.5 px-2 font-mono text-right tabular-nums text-muted">{st.played}</td>
                          <td className="py-2.5 px-2 font-mono text-right tabular-nums text-ink">{st.won}</td>
                          <td className="py-2.5 px-2 font-mono text-right tabular-nums text-muted">{st.lost}</td>
                          <td className="py-2.5 px-2 font-mono text-right tabular-nums text-dim">{st.noResult}</td>
                          <td className="py-2.5 px-2 font-mono text-right font-bold tabular-nums text-accent">{st.points}</td>
                          <td className="py-2.5 px-4 font-mono text-right tabular-nums text-muted">
                            {st.netRunRate >= 0 ? `+${st.netRunRate.toFixed(3)}` : st.netRunRate.toFixed(3)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
