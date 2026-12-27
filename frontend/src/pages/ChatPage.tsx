import { AppShell } from '../components/layout/AppShell';
import { ChatPanel } from '../components/chat/ChatPanel';
import { PredictionWidget } from '../components/predictions/PredictionWidget';
import { LeaderboardTable } from '../components/leaderboard/LeaderboardTable';
import { useMatchDetail } from '../hooks/useMatchDetail';
import { MatchHeaderStrip, MatchTabs } from '../components/match/MatchComponents';

export function ChatPage({ matchId = 'demo' }: { matchId?: string }) {
  const { match } = useMatchDetail(matchId);

  return (
    <AppShell
      matchId={matchId}
      match={match}
      headerSlot={match ? <MatchHeaderStrip match={match} /> : undefined}
      rightRail={
        <>
          <PredictionWidget matchId={matchId} compact embedded />
          <div className="border-t border-divider pt-4">
            <LeaderboardTable matchId={matchId} limit={5} embedded />
          </div>
        </>
      }
    >
      <div className="space-y-4">
        <MatchTabs matchId={matchId} />
        <ChatPanel matchId={matchId} heightClass="h-[520px]" />
      </div>
    </AppShell>
  );
}
