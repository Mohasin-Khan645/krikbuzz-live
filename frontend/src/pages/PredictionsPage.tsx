import { useQuery } from '@tanstack/react-query';
import { AppShell } from '../components/layout/AppShell';
import { useMatchDetail } from '../hooks/useMatchDetail';
import { useAuthStore } from '../stores/authStore';
import { useMatchStore } from '../stores/matchStore';
import { apiRequest } from '../lib/api';
import {
  MatchHeaderStrip,
  MatchTabs,
} from '../components/match/MatchComponents';
import { PredictionWidget } from '../components/predictions/PredictionWidget';
import { LeaderboardTable } from '../components/leaderboard/LeaderboardTable';
import { AiInsightsRail } from '../components/ai/AiInsightsRail';
import { Badge, EmptyState, Panel, SectionLabel } from '../components/ui/Primitives';
import type { OverStatus, PredictionItem } from '../types';

export function PredictionsPage({ matchId = 'demo' }: { matchId?: string }) {
  const { match } = useMatchDetail(matchId);
  const user = useAuthStore((s) => s.user);
  const predictionVersion = useMatchStore((s) => s.predictionVersion);

  const historyQuery = useQuery({
    queryKey: ['predictions-me', matchId, predictionVersion],
    queryFn: () =>
      apiRequest<{ totalPoints: number; predictions: PredictionItem[]; overStatus: OverStatus }>(
        `/api/matches/${matchId}/predictions/me`
      ),
    enabled: Boolean(user),
    refetchInterval: 6000,
  });

  const rightRail = <AiInsightsRail matchId={matchId} />;

  return (
    <AppShell
      matchId={matchId}
      match={match}
      headerSlot={match ? <MatchHeaderStrip match={match} /> : undefined}
      rightRail={rightRail}
    >
      <div className="space-y-4">
        <MatchTabs matchId={matchId} />

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-4">
            <PredictionWidget matchId={matchId} />
            <Panel className="p-4 space-y-2">
              <SectionLabel>Scoring Rules</SectionLabel>
              <ul className="text-xs text-muted space-y-1.5 list-disc pl-4 leading-relaxed">
                <li>Pick runs in the upcoming over: <span className="font-mono text-ink">0-5</span>, <span className="font-mono text-ink">6-10</span>, or <span className="font-mono text-ink">11+</span>.</li>
                <li>Server locks entries strictly when the over begins.</li>
                <li><span className="text-accent font-semibold">10 pts</span> exact bucket • <span className="text-ink font-semibold">3 pts</span> adjacent • <span className="text-dim">0 pts</span> otherwise.</li>
              </ul>
            </Panel>
          </div>
          <LeaderboardTable matchId={matchId} limit={10} />
        </div>

        <Panel className="overflow-hidden">
          <div className="px-4 py-2.5 border-b border-divider">
            <SectionLabel
              right={
                user ? (
                  <span className="text-accent font-mono font-semibold">
                    {historyQuery.data?.totalPoints ?? 0} pts total
                  </span>
                ) : null
              }
            >
              Your Picks
            </SectionLabel>
          </div>
          {!user ? (
            <div className="p-6 text-xs text-muted text-center">
              Log in to track your predictions and points history.
            </div>
          ) : (historyQuery.data?.predictions.length ?? 0) === 0 ? (
            <div className="p-4">
              <EmptyState
                title="No predictions submitted yet"
                description="Lock in a run bucket for the upcoming over above to start earning points."
              />
            </div>
          ) : (
            <div className="divide-y divide-divider">
              {historyQuery.data!.predictions.map((p) => (
                <div key={p.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs">
                  <div>
                    <div className="font-medium text-ink font-mono tabular-nums">
                      INN {p.innings} • OV {p.over}
                    </div>
                    <div className="text-muted mt-0.5">
                      Picked <span className="font-mono text-ink">{p.bucket}</span>
                      {p.result
                        ? ` • Actual: ${p.result.actualRuns} runs (${p.result.actualBucket})`
                        : ''}
                    </div>
                  </div>
                  {p.result ? (
                    <Badge
                      tone={
                        p.result.pointsAwarded === 10
                          ? 'accent'
                          : p.result.pointsAwarded === 3
                            ? 'success'
                            : 'neutral'
                      }
                    >
                      +{p.result.pointsAwarded} pts
                    </Badge>
                  ) : (
                    <Badge tone="warning">Pending</Badge>
                  )}
                </div>
              ))}
            </div>
          )}
        </Panel>
      </div>
    </AppShell>
  );
}
