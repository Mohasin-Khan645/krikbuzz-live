import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../../lib/api';
import { useAuthStore } from '../../stores/authStore';
import { useMatchStore } from '../../stores/matchStore';
import { EmptyState, ErrorBanner, SectionLabel, Skeleton } from '../ui/Primitives';
import type { LeaderboardEntry } from '../../types';

export function LeaderboardTable({
  matchId = 'demo',
  limit,
  embedded = false,
}: {
  matchId?: string;
  limit?: number;
  embedded?: boolean;
}) {
  const user = useAuthStore((s) => s.user);
  const predictionVersion = useMatchStore((s) => s.predictionVersion);

  const query = useQuery({
    queryKey: ['leaderboard', matchId, predictionVersion],
    queryFn: () =>
      apiRequest<{ leaderboard: LeaderboardEntry[] }>(`/api/matches/${matchId}/leaderboard`),
    refetchInterval: 10_000,
  });

  if (query.isLoading) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-7 w-full" />
        <Skeleton className="h-7 w-full" />
      </div>
    );
  }

  if (query.isError) {
    return <ErrorBanner message="Failed to load leaderboard." onRetry={() => void query.refetch()} />;
  }

  const all = query.data?.leaderboard ?? [];
  const rows = limit ? all.slice(0, limit) : all;

  if (rows.length === 0) {
    if (embedded) {
      return (
        <div className="space-y-2">
          <SectionLabel>Leaderboard</SectionLabel>
          <p className="text-xs text-muted py-2">
            No scored predictions yet. Submit a pick to lead the board.
          </p>
        </div>
      );
    }
    return (
      <EmptyState
        title="No leaderboard entries yet"
        description="Submit a prediction for an upcoming over to appear on the board once scored."
      />
    );
  }

  return (
    <div className={embedded ? 'space-y-2.5' : 'bg-surface border border-divider rounded overflow-hidden'}>
      <div className={embedded ? '' : 'px-4 py-2.5 border-b border-divider'}>
        <SectionLabel
          right={
            embedded ? (
              <Link to={`/match/${matchId}/leaderboard`} className="text-accent hover:underline">
                Full board →
              </Link>
            ) : (
              `${all.length} fans`
            )
          }
        >
          Leaderboard
        </SectionLabel>
      </div>
      <div className={embedded ? 'border border-divider bg-surface rounded-sm overflow-hidden' : 'overflow-x-auto'}>
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-divider text-[10px] uppercase tracking-[0.1em] text-dim text-left">
              <th className="py-2 px-3 font-semibold w-9">#</th>
              <th className="py-2 px-2 font-semibold">Fan</th>
              {!limit && <th className="py-2 px-2 font-semibold text-right">Exact</th>}
              {!limit && <th className="py-2 px-2 font-semibold text-right">Picks</th>}
              <th className="py-2 px-3 font-semibold text-right">Pts</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-divider/60">
            {rows.map((row) => {
              const isSelf = user?.id === row.userId;
              return (
                <tr key={row.userId} className={isSelf ? 'bg-accent-soft/45' : 'hover:bg-elevated/35'}>
                  <td className="py-2 px-3 font-mono tabular-nums text-dim font-semibold">
                    {row.rank}
                  </td>
                  <td className="py-2 px-2 font-medium text-ink truncate max-w-[140px]">
                    {row.name}
                    {isSelf && <span className="text-[10px] text-accent ml-1">(you)</span>}
                  </td>
                  {!limit && (
                    <td className="py-2 px-2 font-mono text-right tabular-nums text-muted">
                      {row.exactHits}
                    </td>
                  )}
                  {!limit && (
                    <td className="py-2 px-2 font-mono text-right tabular-nums text-muted">
                      {row.predictionsCount}
                    </td>
                  )}
                  <td className="py-2 px-3 font-mono text-right font-bold tabular-nums text-accent">
                    {row.points}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
