import { AppShell } from '../components/layout/AppShell';
import { CricketAiChat } from '../components/ai/CricketAiChat';

export function AskAiPage() {
  return (
    <AppShell>
      <div className="space-y-4">
        <div className="pb-2 border-b border-divider">
          <h1 className="font-display font-bold text-3xl uppercase tracking-[0.03em] text-ink leading-none">
            Krikbuzz AI
          </h1>
          <p className="text-xs text-muted mt-1">
            Dedicated cricket assistant for rules, players, teams, tournaments, statistics, and match analysis.
          </p>
        </div>
        <CricketAiChat />
      </div>
    </AppShell>
  );
}
