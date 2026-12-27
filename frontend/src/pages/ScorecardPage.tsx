import { useState } from 'react';
import { AppShell } from '../components/layout/AppShell';
import { useMatchDetail } from '../hooks/useMatchDetail';
import {
  FeedUnavailableState,
  MatchHeaderStrip,
  MatchTabs,
} from '../components/match/MatchComponents';
import {
  BattingTable,
  BowlingTable,
  PartnershipsAndFow,
} from '../components/match/ScorecardTables';
import { PredictionWidget } from '../components/predictions/PredictionWidget';
import { AiInsightsRail } from '../components/ai/AiInsightsRail';
import { EmptyState, Skeleton } from '../components/ui/Primitives';

export function ScorecardPage({ matchId = 'demo' }: { matchId?: string }) {
  const { match, isLoading, isError, refetch } = useMatchDetail(matchId);
  const [selectedInnings, setSelectedInnings] = useState<number | null>(null);

  const activeInningsNumber = selectedInnings ?? match?.currentInnings ?? 1;
  const scorecard =
    match?.scorecards.find((s) => s.inningsNumber === activeInningsNumber) ??
    match?.scorecards[0];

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

            {match.scorecards.length > 1 && (
              <div className="flex flex-wrap items-center gap-2">
                {match.scorecards.map((sc) => (
                  <button
                    key={sc.inningsNumber}
                    type="button"
                    onClick={() => setSelectedInnings(sc.inningsNumber)}
                    className={`px-3 py-1.5 rounded-sm text-xs font-mono font-semibold border transition-colors ${
                      sc.inningsNumber === scorecard?.inningsNumber
                        ? 'bg-accent text-accent-ink border-accent'
                        : 'bg-surface text-muted border-divider hover:text-ink'
                    }`}
                  >
                    {sc.battingTeam} {sc.totalRuns}/{sc.wickets} ({sc.overs})
                  </button>
                ))}
              </div>
            )}

            {!scorecard || scorecard.batting.length === 0 ? (
              <EmptyState
                title="Innings just started"
                description="Batting and bowling figures compute directly from persisted deliveries."
              />
            ) : (
              <>
                <BattingTable scorecard={scorecard} />
                <BowlingTable scorecard={scorecard} />
                <PartnershipsAndFow scorecard={scorecard} />
              </>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
