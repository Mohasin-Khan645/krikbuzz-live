import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AppShell } from '../components/layout/AppShell';
import { useMatchDetail } from '../hooks/useMatchDetail';
import { useMatchStore } from '../stores/matchStore';
import {
  CreaseLedger,
  FeedUnavailableState,
  getDeliveryVisual,
  LatestDeliveryBanner,
  MatchHeaderStrip,
  MatchTabs,
  RecentOversStrip,
} from '../components/match/MatchComponents';
import { PredictionWidget } from '../components/predictions/PredictionWidget';
import { AiInsightsRail } from '../components/ai/AiInsightsRail';
import { ChatPanel } from '../components/chat/ChatPanel';
import { LeaderboardTable } from '../components/leaderboard/LeaderboardTable';
import { BallChip, SectionLabel, Skeleton } from '../components/ui/Primitives';

/**
 * Primary Live Match Centre (used for both `/` and `/match/:id`).
 * No marketing hero — opens directly into the live scoreboard, latest delivery,
 * current crease ledger, and ball-by-ball editorial commentary timeline.
 */
export function MatchCentrePage({ matchId = 'demo' }: { matchId?: string }) {
  const { match, isLoading, isError, refetch } = useMatchDetail(matchId);
  const liveBalls = useMatchStore((s) => s.recentBalls);
  const [filter, setFilter] = useState<'all' | 'wickets' | 'boundaries' | 'extras'>('all');

  const feedBalls = liveBalls.length > 0 ? liveBalls : match?.recentBalls ?? [];
  const latestBall = feedBalls[0] ?? match?.latestBall ?? null;
  const currentScorecard =
    match?.scorecards.find((s) => s.inningsNumber === match.currentInnings) ??
    match?.scorecards[0];

  const filteredBalls = feedBalls.filter((b) => {
    if (filter === 'wickets') return b.isWicket;
    if (filter === 'boundaries') return b.isBoundary;
    if (filter === 'extras') return !b.isLegal || b.extraType !== 'none';
    return true;
  });

  // Lookup over totals so we can print crisp editorial over-break banners
  const overMap = new Map<string, { runs: number; wickets: number }>();
  for (const sc of match?.scorecards ?? []) {
    for (const ov of sc.recentOvers) {
      overMap.set(`${ov.inningsNumber}-${ov.overNumber}`, {
        runs: ov.runs,
        wickets: ov.wickets,
      });
    }
  }

  const rightRail = (
    <div className="space-y-5">
      <div className="bg-surface border border-divider rounded-sm p-4">
        <PredictionWidget matchId={matchId} compact embedded />
      </div>
      <div className="bg-surface border border-divider rounded-sm p-4">
        <AiInsightsRail matchId={matchId} />
      </div>
      <div className="bg-surface border border-divider rounded-sm p-4">
        <ChatPanel matchId={matchId} embedded />
      </div>
      <div className="bg-surface border border-divider rounded-sm p-4">
        <LeaderboardTable matchId={matchId} limit={5} embedded />
      </div>
    </div>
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
          <div className="space-y-3">
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-72 w-full" />
          </div>
        ) : isError || !match ? (
          <FeedUnavailableState onRetry={() => void refetch()} />
        ) : (
          <>
            {/* Prominent Latest Delivery Broadcast Band */}
            <LatestDeliveryBanner ball={latestBall} />

            {/* Current Batters & Bowler Ledger */}
            <CreaseLedger scorecard={currentScorecard} />

            {/* Editorial Underline Match Tabs */}
            <MatchTabs matchId={matchId} />

            {/* Recent Overs Strip */}
            <RecentOversStrip scorecard={currentScorecard} />

            {/* Ball-by-Ball Commentary Timeline */}
            <section aria-label="Ball-by-ball commentary timeline" className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <SectionLabel>Live Commentary</SectionLabel>
                <div className="flex items-center gap-1">
                  {(['all', 'wickets', 'boundaries', 'extras'] as const).map((key) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setFilter(key)}
                      className={`px-2 py-1 text-[11px] font-medium capitalize rounded-sm border transition-colors ${
                        filter === key
                          ? 'bg-accent text-accent-ink border-accent font-semibold'
                          : 'bg-surface text-muted border-divider hover:text-ink'
                      }`}
                    >
                      {key}
                    </button>
                  ))}
                </div>
              </div>

              <div className="bg-surface border border-divider rounded-sm divide-y divide-divider overflow-hidden">
                {filteredBalls.slice(0, 24).map((b, idx) => {
                  const visual = getDeliveryVisual(b);
                  const prev = filteredBalls[idx - 1];
                  const showOverHeader =
                    filter === 'all' &&
                    (!prev ||
                      prev.overNumber !== b.overNumber ||
                      prev.inningsNumber !== b.inningsNumber);
                  const overStats = overMap.get(`${b.inningsNumber}-${b.overNumber}`);

                  return (
                    <div key={b.seq}>
                      {showOverHeader && idx > 0 && (
                        <div className="bg-elevated/55 px-3 py-1.5 flex items-center justify-between text-[10px] font-mono uppercase tracking-[0.1em] text-muted border-b border-divider">
                          <span>
                            End of Over {b.overNumber} • Inn {b.inningsNumber}
                          </span>
                          <span className="text-ink tabular-nums">
                            {overStats
                              ? `${overStats.runs} run${overStats.runs === 1 ? '' : 's'}${overStats.wickets ? `, ${overStats.wickets} wkt` : ''}`
                              : `${b.scoreAfter}/${b.wicketsAfter}`}
                          </span>
                        </div>
                      )}

                      <article
                        className={`flex items-start gap-3 px-2.5 sm:px-3.5 py-3 border-l-[3px] ${visual.barClass} ${
                          b.isWicket
                            ? 'bg-wicket-soft'
                            : b.runsOffBat === 6
                              ? 'bg-accent-soft'
                              : b.isBoundary
                                ? 'bg-accent-soft/60'
                                : 'hover:bg-elevated/60'
                        } transition-colors`}
                      >
                        <div className="w-11 shrink-0 flex flex-col items-center gap-1 pt-0.5">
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

                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                            <span className="font-semibold text-ink">
                              {b.bowlerName} to {b.batterName}
                            </span>
                            {(b.isWicket || b.isBoundary || !b.isLegal) && (
                              <span
                                className={`text-[9px] font-mono font-bold uppercase tracking-[0.1em] px-1.5 py-0.25 rounded-sm border ${visual.tagClass}`}
                              >
                                {visual.tag}
                              </span>
                            )}
                          </div>
                          <p className="text-[13px] text-ink/95 leading-snug">
                            {b.shortCommentary}
                          </p>
                          {b.aiCommentary?.status === 'generated' && (
                            <p className="text-xs text-muted pt-0.5 leading-snug">
                              <span className="text-accent font-mono text-[9px] uppercase tracking-[0.12em] mr-1.5">
                                AI
                              </span>
                              {b.aiCommentary.text}
                            </p>
                          )}
                        </div>

                        <div className="hidden sm:block text-right font-mono text-[11px] tabular-nums shrink-0 pt-0.5">
                          <div className="text-ink font-semibold">
                            {b.scoreAfter}/{b.wicketsAfter}
                          </div>
                          <div className="text-[10px] text-dim">#{b.seq}</div>
                        </div>
                      </article>
                    </div>
                  );
                })}

                {filteredBalls.length === 0 && (
                  <div className="py-10 text-center text-xs text-muted">
                    {filter !== 'all'
                      ? 'No deliveries match this filter yet.'
                      : match.isDemo || match.sourceType === 'SIMULATED_DEMO'
                        ? 'Deliveries will stream in automatically as the simulator runs.'
                        : match.sourceType === 'CRICKETDATA'
                          ? match.bbbEnabled
                            ? 'Waiting for ball-by-ball updates from the match feed.'
                            : 'Live ball-by-ball commentary is not available from the data provider for this match. Summary scores update here when provided.'
                          : 'No deliveries recorded yet for this match.'}
                  </div>
                )}
              </div>

              <div className="pt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                <Link
                  to={`/match/${matchId}/commentary`}
                  className="text-accent hover:underline font-medium"
                >
                  Open full ball-by-ball archive →
                </Link>
                <Link
                  to={`/match/${matchId}/scorecard`}
                  className="text-muted hover:text-ink underline"
                >
                  Full batting &amp; bowling scorecard
                </Link>
              </div>
            </section>

            {/* Mobile/Tablet Stacked Interactive Modules (shown below commentary on < xl) */}
            <div className="xl:hidden space-y-5 pt-4 border-t border-divider">
              <PredictionWidget matchId={matchId} />
              <AiInsightsRail matchId={matchId} />
              <LeaderboardTable matchId={matchId} limit={5} embedded />
              <ChatPanel matchId={matchId} embedded />
            </div>
          </>
        )}
      </div>
    </AppShell>
  );
}
