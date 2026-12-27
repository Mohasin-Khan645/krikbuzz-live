import { AppShell } from '../components/layout/AppShell';
import { CricketAiChat } from '../components/ai/CricketAiChat';
import { MatchHeaderStrip, MatchTabs } from '../components/match/MatchComponents';
import { PredictionWidget } from '../components/predictions/PredictionWidget';
import { useMatchDetail } from '../hooks/useMatchDetail';
import { SectionLabel } from '../components/ui/Primitives';

export function AskMatchPage({ matchId = 'demo' }: { matchId?: string }) {
  const { match } = useMatchDetail(matchId);

  const rightRail = (
    <>
      <PredictionWidget matchId={matchId} compact embedded />
      <div className="border-t border-divider pt-4 space-y-2 text-xs text-muted leading-relaxed">
        <SectionLabel>Grounding Policy</SectionLabel>
        <p>1. Match questions invoke read-only Krikbuzz tools against PostgreSQL first.</p>
        <p>2. External stats use Google Search grounding when available under API quota.</p>
        <p>3. Missing or unverifiable data is disclosed honestly instead of invented.</p>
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
        <CricketAiChat matchId={matchId} compact />
      </div>
    </AppShell>
  );
}
