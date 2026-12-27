import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ChevronRight, Trophy } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { apiRequest } from '../lib/api';
import { Badge, EmptyState, ErrorBanner, Skeleton } from '../components/ui/Primitives';
import type { SeriesItem } from '../types';

export function SeriesListPage() {
  const [category, setCategory] = useState('all');

  const query = useQuery({
    queryKey: ['series', category],
    queryFn: () =>
      apiRequest<{ series: SeriesItem[] }>(
        category === 'all' ? '/api/series' : `/api/series?category=${encodeURIComponent(category)}`
      ),
  });

  const rows = (query.data?.series ?? []).filter((s) => !s.isDemo);

  return (
    <AppShell>
      <div className="space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3 pb-3 border-b border-divider">
          <div>
            <div className="flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-[0.12em] text-muted mb-1">
              <Trophy className="h-3 w-3 text-accent" />
              <span>Competitions &amp; Tours</span>
            </div>
            <h1 className="font-display font-bold text-3xl uppercase tracking-[0.03em] text-ink leading-none">
              Series &amp; Tournaments
            </h1>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(['all', 'international', 'league', 'domestic'] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`px-2.5 py-1 rounded-sm text-xs font-medium capitalize border transition-colors ${
                  category === cat
                    ? 'bg-accent text-accent-ink border-accent font-semibold'
                    : 'bg-surface text-muted border-divider hover:text-ink'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {query.isLoading ? (
          <div className="space-y-2.5">
            <Skeleton className="h-16" />
            <Skeleton className="h-16" />
          </div>
        ) : query.isError ? (
          <ErrorBanner message="Failed to load series." onRetry={() => void query.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            title="No series available yet."
            description="Series schedules, fixtures, and standings will appear here as tours are published."
          />
        ) : (
          <div className="border border-divider rounded-sm divide-y divide-divider bg-surface">
            {rows.map((s) => (
              <Link
                key={s.id}
                to={`/series/${s.id}`}
                className="px-4 py-3.5 flex items-center justify-between gap-4 hover:bg-elevated/50 transition-colors"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-ink truncate">{s.name}</span>
                    <Badge tone={s.status === 'live' ? 'accent' : 'neutral'}>{s.status}</Badge>
                  </div>
                  <div className="text-xs text-muted mt-1 font-mono tabular-nums">
                    {s.category.toUpperCase()} • {s.format} • {s.matchCount} match{s.matchCount === 1 ? '' : 'es'}
                    {s.hasStandings ? ' • Points Table available' : ''}
                  </div>
                </div>
                <ChevronRight className="h-4 w-4 text-dim shrink-0" />
              </Link>
            ))}
          </div>
        )}
      </div>
    </AppShell>
  );
}
