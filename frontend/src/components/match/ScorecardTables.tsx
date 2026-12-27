import { Panel, Badge } from '../ui/Primitives';
import type { InningsScorecard } from '../../types';

export function BattingTable({ scorecard }: { scorecard: InningsScorecard }) {
  return (
    <Panel className="overflow-hidden">
      <div className="px-4 py-3 border-b border-divider flex items-center justify-between">
        <h3 className="text-sm font-semibold text-ink">
          Batting — {scorecard.battingTeam}
        </h3>
        <span className="text-xs text-muted tabular-nums">
          Extras: {scorecard.extras.total} (wd {scorecard.extras.wides}, nb {scorecard.extras.noBalls}, b {scorecard.extras.byes}, lb {scorecard.extras.legByes})
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-divider text-[11px] uppercase tracking-wider text-muted text-left">
              <th className="py-2.5 px-4 font-semibold">Batter</th>
              <th className="py-2.5 px-2 font-semibold text-right">R</th>
              <th className="py-2.5 px-2 font-semibold text-right">B</th>
              <th className="py-2.5 px-2 font-semibold text-right hidden sm:table-cell">4s</th>
              <th className="py-2.5 px-2 font-semibold text-right hidden sm:table-cell">6s</th>
              <th className="py-2.5 px-4 font-semibold text-right">SR</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-divider/60">
            {scorecard.batting.map((b) => (
              <tr
                key={b.name}
                className={b.onCrease ? 'bg-accent/[0.04]' : 'hover:bg-elevated/30'}
              >
                <td className="py-2.5 px-4">
                  <div className="flex items-center gap-2">
                    <span className={`font-medium ${b.onCrease ? 'text-accent' : 'text-ink'}`}>
                      {b.name}
                      {b.isStriker ? '*' : ''}
                    </span>
                    {b.onCrease && <Badge tone="accent" className="text-[9px] py-0 px-1.5">At crease</Badge>}
                  </div>
                  <div className="text-xs text-muted mt-0.5">{b.dismissal}</div>
                </td>
                <td className="py-2.5 px-2 text-right font-bold tabular-nums text-ink">{b.runs}</td>
                <td className="py-2.5 px-2 text-right tabular-nums text-muted">{b.balls}</td>
                <td className="py-2.5 px-2 text-right tabular-nums text-muted hidden sm:table-cell">{b.fours}</td>
                <td className="py-2.5 px-2 text-right tabular-nums text-muted hidden sm:table-cell">{b.sixes}</td>
                <td className="py-2.5 px-4 text-right tabular-nums text-muted">{b.strikeRate.toFixed(1)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

export function BowlingTable({ scorecard }: { scorecard: InningsScorecard }) {
  return (
    <Panel className="overflow-hidden">
      <div className="px-4 py-3 border-b border-divider">
        <h3 className="text-sm font-semibold text-ink">
          Bowling — {scorecard.bowlingTeam}
        </h3>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-divider text-[11px] uppercase tracking-wider text-muted text-left">
              <th className="py-2.5 px-4 font-semibold">Bowler</th>
              <th className="py-2.5 px-2 font-semibold text-right">O</th>
              <th className="py-2.5 px-2 font-semibold text-right hidden sm:table-cell">M</th>
              <th className="py-2.5 px-2 font-semibold text-right">R</th>
              <th className="py-2.5 px-2 font-semibold text-right">W</th>
              <th className="py-2.5 px-4 font-semibold text-right">Econ</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-divider/60">
            {scorecard.bowling.map((b) => (
              <tr
                key={b.name}
                className={b.isCurrent ? 'bg-accent/[0.04]' : 'hover:bg-elevated/30'}
              >
                <td className="py-2.5 px-4">
                  <div className="flex items-center gap-2">
                    <span className={`font-medium ${b.isCurrent ? 'text-accent' : 'text-ink'}`}>
                      {b.name}
                    </span>
                    {b.isCurrent && <Badge tone="accent" className="text-[9px] py-0 px-1.5">Bowling</Badge>}
                  </div>
                </td>
                <td className="py-2.5 px-2 text-right tabular-nums text-ink">{b.overs}</td>
                <td className="py-2.5 px-2 text-right tabular-nums text-muted hidden sm:table-cell">{b.maidens}</td>
                <td className="py-2.5 px-2 text-right tabular-nums text-muted">{b.runs}</td>
                <td className="py-2.5 px-2 text-right font-bold tabular-nums text-ink">{b.wickets}</td>
                <td className="py-2.5 px-4 text-right tabular-nums text-muted">{b.economy.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  if (n % 10 === 1) return `${n}st`;
  if (n % 10 === 2) return `${n}nd`;
  if (n % 10 === 3) return `${n}rd`;
  return `${n}th`;
}

export function PartnershipsAndFow({ scorecard }: { scorecard: InningsScorecard }) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
      <Panel className="p-4">
        <h3 className="text-sm font-semibold text-ink mb-3">Partnerships</h3>
        {scorecard.partnerships.length === 0 ? (
          <p className="text-xs text-muted">No partnerships recorded yet.</p>
        ) : (
          <div className="space-y-2.5">
            {scorecard.partnerships.map((p) => (
              <div
                key={p.wicketNumber}
                className="flex items-center justify-between gap-2 text-xs pb-2 border-b border-divider/60 last:border-b-0 last:pb-0"
              >
                <div className="min-w-0">
                  <span className="text-ink font-medium truncate block">
                    {p.batterA} &amp; {p.batterB}
                  </span>
                  <span className="text-muted">
                    {formatOrdinal(p.wicketNumber)} wicket {p.active ? '• current' : ''}
                  </span>
                </div>
                <span className={`font-bold tabular-nums ${p.active ? 'text-accent' : 'text-ink'}`}>
                  {p.runs} <span className="font-normal text-muted">({p.balls})</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </Panel>

      <Panel className="p-4">
        <h3 className="text-sm font-semibold text-ink mb-3">Fall of Wickets</h3>
        {scorecard.fallOfWickets.length === 0 ? (
          <p className="text-xs text-muted">No wickets have fallen in this innings yet.</p>
        ) : (
          <div className="space-y-2">
            {scorecard.fallOfWickets.map((f) => (
              <div
                key={f.wicketNumber}
                className="flex items-center justify-between gap-2 text-xs pb-2 border-b border-divider/60 last:border-b-0 last:pb-0"
              >
                <div className="min-w-0">
                  <span className="text-ink font-medium">{f.batter}</span>
                  <span className="text-muted ml-1.5">({f.dismissal})</span>
                </div>
                <span className="tabular-nums text-danger font-semibold shrink-0">
                  {f.wicketNumber}-{f.score} <span className="text-muted font-normal">({f.overs})</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}
