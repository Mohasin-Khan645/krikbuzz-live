import { AppShell } from '../components/layout/AppShell';
import { useMatchDetail } from '../hooks/useMatchDetail';
import { MatchHeaderStrip, MatchTabs } from '../components/match/MatchComponents';
import { LeaderboardTable } from '../components/leaderboard/LeaderboardTable';
import { PredictionWidget } from '../components/predictions/PredictionWidget';
import { AiInsightsRail } from '../components/ai/AiInsightsRail';

export function LeaderboardPage({ matchId = 'demo' }: { matchId?: string }) {
  const { match } = useMatchDetail(matchId);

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
        <MatchTabs matchId={matchId} />
        <LeaderboardTable matchId={matchId} />
      </div>
    </AppShell>
  );
}
