import { Link, useLocation } from 'react-router-dom';
import { RefreshCw, ServerCrash } from 'lucide-react';
import { useMatchStore } from '../../stores/matchStore';
import { Badge, BallChip, Button, LiveDot, TeamCrest } from '../ui/Primitives';
import { formatTimeAgo } from '../../lib/format';
import type { BallEvent, InningsScorecard, MatchDetail } from '../../types';

/**
 * Full-width theme-aware Scoreboard Header (deep midnight in navy mode, crisp white in light mode).
 */
export function MatchHeaderStrip({ match }: { match: MatchDetail }) {
  const scoreBumpKey = useMatchStore((s) => s.scoreBumpKey);
  const connectionState = useMatchStore((s) => s.connectionState);
  const liveBalls = useMatchStore((s) => s.recentBalls);
  const latestBall: BallEvent | null = liveBalls[0] ?? match.latestBall;

  const currentScorecard: InningsScorecard | undefined =
    match.scorecards.find((s) => s.inningsNumber === match.currentInnings) ??
    match.scorecards[0];

  const firstInnings = match.scorecards.find((s) => s.inningsNumber === 1);
  const battingShort = currentScorecard?.battingTeam ?? match.teamA.short;
  const battingTeam = battingShort === match.teamA.short ? match.teamA : match.teamB;
  const bowlingTeam = battingShort === match.teamA.short ? match.teamB : match.teamA;

  const latestSummary =
    !currentScorecard && match.scoreSummary && match.scoreSummary.length > 0
      ? match.scoreSummary[match.scoreSummary.length - 1]
      : null;

  const runs =
    latestBall && latestBall.inningsNumber === match.currentInnings
      ? latestBall.scoreAfter
      : currentScorecard?.totalRuns ?? latestSummary?.runs ?? 0;
  const wickets =
    latestBall && latestBall.inningsNumber === match.currentInnings
      ? latestBall.wicketsAfter
      : currentScorecard?.wickets ?? latestSummary?.wickets ?? 0;
  const overs =
    latestBall && latestBall.inningsNumber === match.currentInnings
      ? latestBall.oversAfter
      : currentScorecard?.overs ?? (latestSummary ? String(latestSummary.overs) : '0.0');
  const legalBalls =
    latestBall && latestBall.inningsNumber === match.currentInnings
      ? latestBall.legalBallsAfter
      : currentScorecard?.legalBalls ?? latestSummary?.legalBalls ?? 0;
  const crr = legalBalls > 0 ? ((runs * 6) / legalBalls).toFixed(2) : '0.00';

  const remainingRuns = match.targetRuns ? Math.max(0, match.targetRuns - runs) : null;
  const remainingBalls = Math.max(0, match.oversLimit * 6 - legalBalls);
  const rrr =
    remainingRuns !== null && remainingRuns > 0 && remainingBalls > 0
      ? ((remainingRuns * 6) / remainingBalls).toFixed(2)
      : null;

  return (
    <section
      aria-label="Live match scoreboard header"
      className="bg-scoreboard text-scoreboard-ink border-b border-scoreboard-divider border-t-2 border-t-accent"
    >
      <div className="max-w-[1380px] mx-auto px-3 sm:px-6 py-4 sm:py-5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] mb-3">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Badge tone={match.status === 'live' ? 'solid' : 'neutral'}>
              {match.status === 'live' && <LiveDot state={connectionState} invert />}
              <span>
                {match.status === 'live'
                  ? `LIVE • Innings ${match.currentInnings}`
                  : match.status}
              </span>
            </Badge>
            {match.isDemo && <Badge tone="warning">Simulated match</Badge>}
            {match.sourceType === 'CRICKETDATA' && (
              <Badge tone="neutral">CricketData.org</Badge>
            )}
            <span className="text-scoreboard-muted truncate hidden sm:inline">
              {match.isDemo ? match.venue : `${match.seriesName} • ${match.venue}`}
            </span>
          </div>
          <div className="flex items-center gap-2.5 font-mono text-[10px] text-scoreboard-muted tabular-nums">
            <span>SEQ #{Math.max(match.currentSeq, latestBall?.seq ?? 0)}</span>
            <span className="hidden sm:inline">•</span>
            <span>{formatTimeAgo(latestBall?.createdAt ?? match.updatedAt)}</span>
          </div>
        </div>

        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:gap-6 min-w-0">
            <div className="flex items-center gap-3 min-w-0">
              <TeamCrest short={battingTeam.short} active />
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <h1 className="font-display font-bold text-2xl sm:text-[28px] uppercase tracking-[0.03em] text-scoreboard-ink leading-none">
                    {battingTeam.name}
                  </h1>
                  <span className="text-scoreboard-muted text-sm font-normal">vs</span>
                  <span className="font-display font-semibold text-xl sm:text-2xl uppercase tracking-[0.03em] text-scoreboard-muted leading-none">
                    {bowlingTeam.name}
                  </span>
                </div>
                <p className="text-xs text-scoreboard-muted mt-1.5">
                  {match.resultText ? (
                    <span className="text-accent font-semibold">{match.resultText}</span>
                  ) : match.statusText && !currentScorecard ? (
                    <span className="text-accent font-semibold">{match.statusText}</span>
                  ) : match.targetRuns && remainingRuns !== null ? (
                    <span className="tabular-nums">
                      Target <strong className="text-scoreboard-ink">{match.targetRuns}</strong> • Need{' '}
                      <strong className="text-accent">{remainingRuns}</strong> runs from{' '}
                      <strong className="text-scoreboard-ink">{remainingBalls}</strong> balls
                    </span>
                  ) : (
                    <span>
                      {match.tossWinner && match.tossWinner !== 'TBD'
                        ? `${match.tossWinner} won the toss and opted to ${match.tossDecision} • `
                        : ''}
                      {match.oversLimit}-over {match.format}
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="flex items-baseline gap-2.5 sm:pl-6 sm:border-l border-scoreboard-divider">
              <span
                key={scoreBumpKey}
                className="font-display font-extrabold text-[48px] sm:text-[60px] leading-none tracking-tight tabular-nums text-scoreboard-ink animate-score-bump"
              >
                {runs}/{wickets}
              </span>
              <span className="font-mono text-base sm:text-lg text-scoreboard-muted tabular-nums">
                ({overs} ov)
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 sm:gap-6 border-t lg:border-t-0 border-scoreboard-divider pt-3 lg:pt-0">
            <div>
              <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-scoreboard-muted">
                CRR
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-scoreboard-ink">
                {crr}
              </div>
            </div>
            {rrr !== null && (
              <div>
                <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-scoreboard-muted">
                  RRR
                </div>
                <div className="font-mono text-base font-bold tabular-nums text-accent">
                  {rrr}
                </div>
              </div>
            )}
            <div>
              <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-scoreboard-muted">
                Extras
              </div>
              <div className="font-mono text-base font-bold tabular-nums text-scoreboard-ink">
                {currentScorecard?.extras.total ?? 0}
              </div>
            </div>
            {firstInnings && match.currentInnings === 2 && (
              <div className="pl-5 border-l border-scoreboard-divider">
                <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-scoreboard-muted">
                  {firstInnings.battingTeam} 1st Inn
                </div>
                <div className="font-mono text-sm font-semibold tabular-nums text-scoreboard-ink">
                  {firstInnings.totalRuns}/{firstInnings.wickets}{' '}
                  <span className="text-scoreboard-muted font-normal">({firstInnings.overs})</span>
                </div>
              </div>
            )}
            {latestBall && (
              <div className="hidden sm:flex items-center gap-2 pl-5 border-l border-scoreboard-divider">
                <div className="text-right">
                  <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-scoreboard-muted">
                    Last Ball
                  </div>
                  <div className="font-mono text-[10px] text-scoreboard-muted tabular-nums">
                    {latestBall.overLabel}
                  </div>
                </div>
                <BallChip
                  label={latestBall.chipLabel}
                  isWicket={latestBall.isWicket}
                  isBoundary={latestBall.isBoundary}
                  isLegal={latestBall.isLegal}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export function getDeliveryVisual(ball: BallEvent): {
  tag: string;
  barClass: string;
  bgClass: string;
  tagClass: string;
} {
  if (ball.isWicket) {
    return {
      tag: 'WICKET',
      barClass: 'border-l-wicket',
      bgClass: 'bg-wicket-soft',
      tagClass: 'bg-wicket text-white border-wicket',
    };
  }
  if (ball.runsOffBat === 6) {
    return {
      tag: 'SIX',
      barClass: 'border-l-accent',
      bgClass: 'bg-accent-soft',
      tagClass: 'bg-accent text-accent-ink border-accent font-bold',
    };
  }
  if (ball.runsOffBat === 4) {
    return {
      tag: 'FOUR',
      barClass: 'border-l-accent',
      bgClass: 'bg-accent-soft/65',
      tagClass: 'bg-accent-soft text-accent border-accent/55',
    };
  }
  if (ball.extraType === 'wide') {
    return {
      tag: 'WIDE',
      barClass: 'border-l-warning',
      bgClass: 'bg-warning-soft/75',
      tagClass: 'text-warning bg-surface border-warning/45',
    };
  }
  if (ball.extraType === 'noball') {
    return {
      tag: 'NO-BALL',
      barClass: 'border-l-warning',
      bgClass: 'bg-warning-soft/75',
      tagClass: 'text-warning bg-surface border-warning/45',
    };
  }
  if (ball.totalRuns === 0) {
    return {
      tag: 'DOT',
      barClass: 'border-l-divider-strong',
      bgClass: 'bg-surface',
      tagClass: 'text-dim bg-canvas border-divider',
    };
  }
  return {
    tag: `${ball.totalRuns} RUN${ball.totalRuns === 1 ? '' : 'S'}`,
    barClass: 'border-l-divider-strong',
    bgClass: 'bg-surface',
    tagClass: 'text-ink bg-elevated border-divider-strong',
  };
}

export function LatestDeliveryBanner({ ball }: { ball: BallEvent | null }) {
  if (!ball) {
    return (
      <div className="border border-divider bg-surface rounded-sm px-4 py-4 text-xs text-muted">
        Waiting for the first persisted delivery from the live match feed...
      </div>
    );
  }

  const v = getDeliveryVisual(ball);

  return (
    <div
      key={ball.seq}
      role="status"
      aria-live="polite"
      className={`animate-ball-arrive border border-divider border-l-4 ${v.barClass} ${v.bgClass} rounded-sm px-4 py-3.5`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center px-2 py-0.5 text-[10px] font-mono font-bold tracking-[0.1em] uppercase border rounded-sm ${v.tagClass}`}
          >
            {v.tag}
          </span>
          <span className="font-mono text-xs text-muted tabular-nums">
            Over {ball.overLabel}
          </span>
          <span className="text-divider-strong">•</span>
          <span className="text-xs font-semibold text-ink">
            {ball.bowlerName} to {ball.batterName}
          </span>
        </div>
        <span className="font-mono text-[11px] text-dim tabular-nums">
          {ball.scoreAfter}/{ball.wicketsAfter} • #{ball.seq}
        </span>
      </div>
      <p className="text-[14px] font-medium text-ink leading-snug">
        {ball.shortCommentary}
      </p>
      {ball.aiCommentary?.status === 'generated' && (
        <p className="text-xs text-muted mt-1.5 leading-snug">
          <span className="text-accent font-mono font-semibold text-[10px] uppercase tracking-[0.1em] mr-1.5">
            AI
          </span>
          {ball.aiCommentary.text}
        </p>
      )}
    </div>
  );
}

export function CreaseLedger({ scorecard }: { scorecard: InningsScorecard | undefined }) {
  if (!scorecard) return null;
  const activeBatters = scorecard.batting.filter((b) => b.onCrease);
  const currentBowler = scorecard.bowling.find((b) => b.isCurrent);
  if (activeBatters.length === 0 && !currentBowler) return null;

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 border border-divider rounded-sm bg-surface divide-y md:divide-y-0 md:divide-x divide-divider">
      <div className="p-3.5">
        <div className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 text-[10px] font-mono uppercase tracking-[0.1em] text-dim font-semibold pb-1.5 border-b border-divider">
          <span>Batter</span>
          <span className="text-right">R</span>
          <span className="text-right">B</span>
          <span className="text-right">4s/6s</span>
          <span className="text-right">SR</span>
        </div>
        <div className="divide-y divide-divider/60">
          {activeBatters.map((b) => (
            <div
              key={b.name}
              className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 py-2 text-xs items-baseline tabular-nums"
            >
              <span className={`truncate font-semibold ${b.isStriker ? 'text-accent' : 'text-ink'}`}>
                {b.name}
                {b.isStriker ? '*' : ''}
              </span>
              <span className="font-mono font-bold text-ink text-right">{b.runs}</span>
              <span className="font-mono text-muted text-right">{b.balls}</span>
              <span className="font-mono text-dim text-right">
                {b.fours}/{b.sixes}
              </span>
              <span className="font-mono text-muted text-right">{b.strikeRate.toFixed(0)}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="p-3.5">
        <div className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 text-[10px] font-mono uppercase tracking-[0.1em] text-dim font-semibold pb-1.5 border-b border-divider">
          <span>Bowler</span>
          <span className="text-right">O</span>
          <span className="text-right">R</span>
          <span className="text-right">W</span>
          <span className="text-right">ECON</span>
        </div>
        {currentBowler ? (
          <div className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 py-2 text-xs items-baseline tabular-nums">
            <span className="font-semibold text-accent truncate">{currentBowler.name}</span>
            <span className="font-mono text-ink text-right">{currentBowler.overs}</span>
            <span className="font-mono text-muted text-right">{currentBowler.runs}</span>
            <span className="font-mono font-bold text-ink text-right">{currentBowler.wickets}</span>
            <span className="font-mono text-muted text-right">{currentBowler.economy.toFixed(1)}</span>
          </div>
        ) : (
          <p className="text-xs text-muted py-2">Waiting for bowler...</p>
        )}
      </div>
    </div>
  );
}

export function MatchTabs({ matchId = 'demo' }: { matchId?: string }) {
  const location = useLocation();
  const tabs = [
    { to: `/match/${matchId}`, label: 'Live' },
    { to: `/match/${matchId}/scorecard`, label: 'Scorecard' },
    { to: `/match/${matchId}/commentary`, label: 'Commentary' },
    { to: `/match/${matchId}/predictions`, label: 'Predictions' },
    { to: `/match/${matchId}/leaderboard`, label: 'Leaderboard' },
    { to: `/match/${matchId}/chat`, label: 'Chat' },
    { to: `/match/${matchId}/ask`, label: 'Ask AI' },
  ];

  return (
    <div
      role="tablist"
      aria-label="Match sections"
      className="flex items-center gap-1 overflow-x-auto border-b border-divider no-scrollbar"
    >
      {tabs.map((tab) => {
        const active = location.pathname === tab.to;
        return (
          <Link
            key={tab.to}
            to={tab.to}
            role="tab"
            aria-selected={active}
            className={`px-3 py-2.5 text-xs sm:text-[13px] font-medium whitespace-nowrap border-b-2 transition-colors ${
              active
                ? 'border-accent text-accent font-semibold'
                : 'border-transparent text-muted hover:text-ink'
            }`}
          >
            {tab.label}
          </Link>
        );
      })}
    </div>
  );
}

export function RecentOversStrip({ scorecard }: { scorecard: InningsScorecard | undefined }) {
  if (!scorecard || scorecard.recentOvers.length === 0) return null;
  const overs = scorecard.recentOvers.slice(0, 6);

  return (
    <div className="bg-surface border border-divider rounded-sm px-3.5 py-2.5 flex items-center gap-3 overflow-x-auto no-scrollbar">
      <span className="text-[10px] font-mono font-semibold uppercase tracking-[0.12em] text-dim shrink-0">
        Recent Overs
      </span>
      {overs.map((ov) => (
        <div
          key={`${ov.inningsNumber}-${ov.overNumber}`}
          className="flex items-center gap-1 shrink-0 pr-3 border-r border-divider last:border-r-0"
        >
          <span className="text-[10px] font-mono text-dim tabular-nums mr-0.5">
            Ov {ov.overNumber}
          </span>
          {ov.balls.map((b) => (
            <BallChip
              key={b.seq}
              label={b.label}
              isWicket={b.isWicket}
              isBoundary={b.isBoundary}
              isLegal={b.isLegal}
              size="sm"
            />
          ))}
          <span className="text-[10px] font-mono font-semibold text-ink tabular-nums ml-1">
            ({ov.runs})
          </span>
        </div>
      ))}
    </div>
  );
}

export function FeedUnavailableState({ onRetry }: { onRetry: () => void }) {
  const connectionState = useMatchStore((s) => s.connectionState);

  return (
    <div className="border border-divider bg-surface rounded-sm p-5 sm:p-7 max-w-2xl">
      <div className="flex items-start gap-3.5">
        <span className="h-9 w-9 rounded-sm bg-wicket-soft border border-wicket/40 text-wicket flex items-center justify-center shrink-0">
          <ServerCrash className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="font-display font-bold text-2xl uppercase tracking-[0.03em] text-ink leading-none">
              Live Feed Unavailable
            </h1>
            <Badge tone="warning">
              <LiveDot state={connectionState} />
              <span>{connectionState}</span>
            </Badge>
          </div>
          <p className="text-sm text-muted leading-relaxed">
            Cannot reach <span className="font-mono text-ink">/api/matches</span> right now. Start PostgreSQL, the API server, and the simulator worker — no placeholder scores are shown.
          </p>
          <div className="bg-canvas border border-divider rounded-sm p-3 text-xs font-mono text-muted space-y-1">
            <div>1. <span className="text-ink">npm run dev:api</span> (or <span className="text-ink">docker compose up -d</span>)</div>
            <div>2. <span className="text-ink">npm run dev:sim</span> (separate demo simulator worker)</div>
          </div>
          <div className="pt-1 flex flex-wrap items-center gap-2.5">
            <Button variant="primary" size="sm" onClick={onRetry}>
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Retry Connection</span>
            </Button>
            <Link to="/admin">
              <Button variant="secondary" size="sm">
                Open Diagnostics
              </Button>
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}

export const ScoreboardHeader = MatchHeaderStrip;
