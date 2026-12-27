import { useState } from 'react';
import { AppShell } from '../components/layout/AppShell';
import { useMatchDetail } from '../hooks/useMatchDetail';
import { useMatchStore } from '../stores/matchStore';
import {
  FeedUnavailableState,
  getDeliveryVisual,
  MatchHeaderStrip,
  MatchTabs,
} from '../components/match/MatchComponents';
import { PredictionWidget } from '../components/predictions/PredictionWidget';
import { AiInsightsRail } from '../components/ai/AiInsightsRail';
import { BallChip, EmptyState, Skeleton } from '../components/ui/Primitives';

export function CommentaryPage({ matchId = 'demo' }: { matchId?: string }) {
  const { match, isLoading, isError, refetch } = useMatchDetail(matchId);
  const liveBalls = useMatchStore((s) => s.recentBalls);
  const [filter, setFilter] = useState<'all' | 'wickets' | 'boundaries' | 'extras'>('all');

  const source = liveBalls.length > 0 ? liveBalls : match?.recentBalls ?? [];
  const filtered = source.filter((b) => {
    if (filter === 'wickets') return b.isWicket;
    if (filter === 'boundaries') return b.isBoundary;
    if (filter === 'extras') return !b.isLegal || b.extraType !== 'none';
    return true;
  });

  const rightRail = (
    <>
      <PredictionWidget matchId={matchId} compact embedded />
      <div className="border-t border-divider pt-4">
        <AiInsightsRail matchId={matchId} />
      </div>
    </>
  );

  return (
    <AppShell
      matchId={matchId}
      match={match}
      headerSlot={match ? <MatchHeaderStrip match={match} /> : undefined}
      rightRail={rightRail}
    >
      <div className="space-y-4">
        {isLoading && !match ? (
          <Skeleton className="h-64 w-full" />
        ) : isError || !match ? (
          <FeedUnavailableState onRetry={() => void refetch()} />
        ) : (
          <>
            <MatchTabs matchId={matchId} />

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {(['all', 'wickets', 'boundaries', 'extras'] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setFilter(key)}
                    className={`px-2.5 py-1 rounded-sm text-xs font-medium capitalize border transition-colors ${
                      filter === key
                        ? 'bg-accent text-accent-ink border-accent font-semibold'
                        : 'bg-surface text-muted border-divider hover:text-ink'
                    }`}
                  >
                    {key}
                  </button>
                ))}
              </div>
              <span className="text-[11px] font-mono text-dim tabular-nums">
                {filtered.length} deliveries
              </span>
            </div>

            {filtered.length === 0 ? (
              <EmptyState
                title="No deliveries match this filter"
                description="Switch back to All to watch every incoming ball in real time."
              />
            ) : (
              <div className="border border-divider rounded-sm divide-y divide-divider bg-surface">
                {filtered.map((b) => {
                  const visual = getDeliveryVisual(b);
                  return (
                    <article
                      key={b.seq}
                      className={`px-3.5 py-3 flex items-start gap-3 border-l-[3px] ${visual.barClass} ${
                        b.isWicket
                          ? 'bg-wicket-soft'
                          : b.runsOffBat === 6
                            ? 'bg-accent-soft'
                            : b.isBoundary
                              ? 'bg-accent-soft/60'
                              : ''
                      }`}
                    >
                      <div className="flex flex-col items-center gap-1 w-11 shrink-0">
                        <span className="text-[11px] font-mono text-dim tabular-nums">
                          {b.overLabel}
                        </span>
                        <BallChip
                          label={b.chipLabel}
                          isWicket={b.isWicket}
                          isBoundary={b.isBoundary}
                          isLegal={b.isLegal}
                          size="sm"
                        />
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
                          <span className="font-semibold text-ink">
                            {b.bowlerName} to {b.batterName}
                          </span>
                          <span className="font-mono text-dim tabular-nums">Inn {b.inningsNumber}</span>
                          <span className="font-mono text-dim tabular-nums">#{b.seq}</span>
                          {(b.isWicket || b.isBoundary || !b.isLegal) && (
                            <span
                              className={`text-[9px] font-mono font-bold uppercase tracking-[0.1em] px-1.5 py-0.25 rounded-sm border ${visual.tagClass}`}
                            >
                              {visual.tag}
                            </span>
                          )}
                        </div>
                        <p className="text-[13px] text-ink leading-snug">{b.shortCommentary}</p>
                        {b.aiCommentary && (
                          <div className="text-xs text-muted border-l border-divider-strong pl-2.5 py-0.5">
                            <span className="text-accent font-mono text-[9px] uppercase tracking-[0.12em] mr-1.5">
                              {b.aiCommentary.status === 'generated'
                                ? 'AI'
                                : b.aiCommentary.status === 'pending'
                                  ? 'Pending'
                                  : b.aiCommentary.status === 'fallback'
                                    ? 'Fallback'
                                    : 'Note'}
                            </span>
                            <span>
                              {b.aiCommentary.status === 'generated'
                                ? b.aiCommentary.text
                                : b.aiCommentary.status === 'pending'
                                  ? 'Generating AI commentary...'
                                  : b.aiCommentary.error || 'AI commentary unavailable for this ball.'}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="hidden sm:block text-right font-mono text-[11px] tabular-nums text-dim shrink-0">
                        <div className="font-semibold text-ink">
                          {b.scoreAfter}/{b.wicketsAfter}
                        </div>
                        <div>{b.oversAfter} ov</div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
