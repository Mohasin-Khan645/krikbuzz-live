import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Play, RefreshCw, ShieldAlert, Server, Activity } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { apiRequest, ApiError } from '../lib/api';
import { useAuthStore } from '../stores/authStore';
import { Badge, Button, EmptyState, ErrorBanner, Input, Panel, Skeleton } from '../components/ui/Primitives';
import { formatClock, formatUptime } from '../lib/format';
import type { AdminOverview, AdminProviderStatus } from '../types';

export function AdminPage() {
  const user = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();
  const [simMessage, setSimMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [selectedMatchId, setSelectedMatchId] = useState('demo');
  const [striker, setStriker] = useState('R. Sharma');
  const [nonStriker, setNonStriker] = useState('V. Kohli');
  const [bowler, setBowler] = useState('M. Starc');
  const [runsOffBat, setRunsOffBat] = useState(0);
  const [extraType, setExtraType] = useState<'none' | 'wide' | 'noball' | 'bye' | 'legbye'>('none');
  const [extraRuns, setExtraRuns] = useState(0);
  const [isWicket, setIsWicket] = useState(false);
  const [wicketType, setWicketType] = useState<'bowled' | 'caught' | 'lbw' | 'caught behind' | 'stumped' | 'run out' | 'hit wicket'>('bowled');
  const [manualMsg, setManualMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [syncMsg, setSyncMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [fixtureTeamA, setFixtureTeamA] = useState('');
  const [fixtureTeamAShort, setFixtureTeamAShort] = useState('');
  const [fixtureTeamB, setFixtureTeamB] = useState('');
  const [fixtureTeamBShort, setFixtureTeamBShort] = useState('');
  const [fixtureVenue, setFixtureVenue] = useState('');
  const [fixtureSeries, setFixtureSeries] = useState('Krikbuzz Live Fixtures');
  const [fixtureFormat, setFixtureFormat] = useState<'T20' | 'ODI' | 'Test' | 'T10'>('T20');
  const [fixtureOvers, setFixtureOvers] = useState(20);
  const [fixtureStart, setFixtureStart] = useState(() => {
    const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 16);
  });
  const [fixtureMsg, setFixtureMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const overviewQuery = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => apiRequest<AdminOverview>('/api/admin/overview'),
    enabled: user?.role === 'admin',
    refetchInterval: 4000,
  });

  const providerQuery = useQuery({
    queryKey: ['admin-provider'],
    queryFn: () => apiRequest<AdminProviderStatus>('/api/admin/provider'),
    enabled: user?.role === 'admin',
    refetchInterval: 10000,
  });

  const aiQuery = useQuery({
    queryKey: ['admin-ai'],
    queryFn: () =>
      apiRequest<{
        model: string;
        enabled: boolean;
        configured: boolean;
        generationStatus: string;
        generationCooldownSeconds: number;
        searchGroundingEnabled: boolean;
        searchGroundingStatus: string;
        searchGroundingCooldownSeconds: number;
        lastSuccessAt: string | null;
        lastErrorAt: string | null;
        lastErrorKind: string | null;
        total429: number;
        totalErrors: number;
        skippedByBudget: number;
        requests: { ask_ai: number; ask_match: number; commentary: number; moderation: number; background: number };
        concurrency: { inFlight: number; max: number };
        budget: { rpmUsed: number; rpmBudget: number; rpmRemaining: number; backgroundReserve: number; backingStore: string };
      }>('/api/admin/ai'),
    enabled: user?.role === 'admin',
    refetchInterval: 10000,
  });

  const syncMutation = useMutation({
    mutationFn: (scope: 'currentMatches' | 'discovery' | 'full') =>
      apiRequest<{ status: string; processed: number; reason?: string }>('/api/admin/provider/sync', {
        method: 'POST',
        body: JSON.stringify({ scope }),
      }),
    onSuccess: (res) => {
      setSyncMsg({
        type: res.status === 'error' ? 'error' : 'success',
        text: `Sync ${res.status}: ${res.processed} record(s) processed${res.reason ? ` (${res.reason})` : ''}.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['admin-provider'] });
      void queryClient.invalidateQueries({ queryKey: ['matches'] });
    },
    onError: (err) => {
      setSyncMsg({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Provider sync failed.',
      });
    },
  });

  const createFixtureMutation = useMutation({
    mutationFn: () =>
      apiRequest<{ match: { id: string; title: string; status: string } }>('/api/admin/matches', {
        method: 'POST',
        body: JSON.stringify({
          teamAName: fixtureTeamA.trim(),
          teamAShort: fixtureTeamAShort.trim().toUpperCase(),
          teamBName: fixtureTeamB.trim(),
          teamBShort: fixtureTeamBShort.trim().toUpperCase(),
          venue: fixtureVenue.trim() || 'Venue TBA',
          seriesName: fixtureSeries.trim() || 'Krikbuzz Live Fixtures',
          format: fixtureFormat,
          oversLimit: fixtureOvers,
          scheduledAt: new Date(`${fixtureStart}:00+05:30`).toISOString(),
        }),
      }),
    onSuccess: (res) => {
      setFixtureMsg({ type: 'success', text: `Created upcoming fixture: ${res.match.title}` });
      setFixtureTeamA('');
      setFixtureTeamAShort('');
      setFixtureTeamB('');
      setFixtureTeamBShort('');
      setFixtureVenue('');
      void queryClient.invalidateQueries({ queryKey: ['admin-overview'] });
      void queryClient.invalidateQueries({ queryKey: ['matches'] });
    },
    onError: (err) => {
      setFixtureMsg({ type: 'error', text: err instanceof ApiError ? err.message : 'Failed to create fixture.' });
    },
  });

  const updateStatusMutation = useMutation({
    mutationFn: (vars: { id: string; status: 'upcoming' | 'live' | 'completed' | 'abandoned' | 'cancelled' | 'postponed'; resultText?: string }) =>
      apiRequest<{ match: { id: string; status: string } }>(`/api/admin/matches/${encodeURIComponent(vars.id)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: vars.status, resultText: vars.resultText }),
      }),
    onSuccess: (res) => {
      setFixtureMsg({ type: 'success', text: `Updated match ${res.match.id} → ${res.match.status}.` });
      void queryClient.invalidateQueries({ queryKey: ['admin-overview'] });
      void queryClient.invalidateQueries({ queryKey: ['matches'] });
    },
    onError: (err) => {
      setFixtureMsg({ type: 'error', text: err instanceof ApiError ? err.message : 'Failed to update status.' });
    },
  });

  const manualMutation = useMutation({
    mutationFn: () => {
      const targetMatch = overviewQuery.data?.matches.find((m) => m.id === selectedMatchId);
      return apiRequest<{ ball: { seq: number; overLabel: string; scoreAfter: number; wicketsAfter: number; oversAfter: string } }>(
        `/api/admin/matches/${encodeURIComponent(selectedMatchId)}/deliveries`,
        {
          method: 'POST',
          body: JSON.stringify({
            striker,
            nonStriker,
            bowler,
            runsOffBat,
            extraType,
            extraRuns,
            isWicket,
            wicketType: isWicket ? wicketType : null,
            expectedSeq: targetMatch?.currentSeq,
          }),
        }
      );
    },
    onSuccess: (res) => {
      setManualMsg({
        type: 'success',
        text: `Recorded seq #${res.ball.seq} (${res.ball.overLabel}) — ${res.ball.scoreAfter}/${res.ball.wicketsAfter} (${res.ball.oversAfter} ov).`,
      });
      setIsWicket(false);
      void queryClient.invalidateQueries({ queryKey: ['admin-overview'] });
      void queryClient.invalidateQueries({ queryKey: ['match', selectedMatchId] });
    },
    onError: (err) => {
      setManualMsg({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Unable to record delivery.',
      });
    },
  });

  const simulateMutation = useMutation({
    mutationFn: (count: number) =>
      apiRequest<{ simulated: number; ball: { seq: number; overLabel: string } | null }>(
        '/api/matches/demo/simulate',
        {
          method: 'POST',
          body: JSON.stringify({ count }),
        }
      ),
    onSuccess: (data) => {
      setSimMessage({
        type: 'success',
        text: `Simulated ${data.simulated} delivery/deliveries (latest Seq #${data.ball?.seq ?? '—'}).`,
      });
      void queryClient.invalidateQueries({ queryKey: ['admin-overview'] });
      void queryClient.invalidateQueries({ queryKey: ['match', 'demo'] });
    },
    onError: (err) => {
      setSimMessage({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Simulation failed.',
      });
    },
  });

  if (!user || user.role !== 'admin') {
    return (
      <AppShell>
        <div className="max-w-lg mx-auto pt-8">
          <EmptyState
            title="Admin access required"
            description="This console is enforced server-side and restricted to administrator accounts."
            action={
              <Link to={user ? '/match/demo' : '/login'}>
                <Button variant="secondary">{user ? 'Return to Match Centre' : 'Log in as Admin'}</Button>
              </Link>
            }
          />
        </div>
      </AppShell>
    );
  }

  const data = overviewQuery.data;

  return (
    <AppShell>
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-ink">Admin Console</h1>
            <p className="text-xs text-muted mt-0.5">
              Live system health, simulator worker telemetry, and protected controls.
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void overviewQuery.refetch()}
            disabled={overviewQuery.isFetching}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${overviewQuery.isFetching ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </Button>
        </div>

        {overviewQuery.isLoading && !data ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
        ) : overviewQuery.isError || !data ? (
          <ErrorBanner message="Failed to fetch admin telemetry." onRetry={() => void overviewQuery.refetch()} />
        ) : (
          <>
            {/* Health cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <Panel className="p-4">
                <div className="flex items-center justify-between text-[11px] uppercase tracking-wider text-muted">
                  <span>API Status</span>
                  <Server className="h-3.5 w-3.5 text-success" />
                </div>
                <div className="text-xl font-bold text-ink mt-1 uppercase">{data.system.status}</div>
                <div className="text-[11px] text-muted mt-1 tabular-nums">
                  Up {formatUptime(data.system.uptimeSeconds)} • {data.system.eventBusMode.toUpperCase()} bus
                </div>
              </Panel>

              <Panel className="p-4">
                <div className="flex items-center justify-between text-[11px] uppercase tracking-wider text-muted">
                  <span>Simulator</span>
                  <Activity className="h-3.5 w-3.5 text-accent" />
                </div>
                <div className="mt-1.5">
                  <Badge tone={data.simulator.healthy ? 'success' : 'warning'}>
                    {data.simulator.healthy ? 'Healthy' : 'Delayed / Idle'}
                  </Badge>
                </div>
                <div className="text-[11px] text-muted mt-2 tabular-nums">
                  Last ball: {data.simulator.secondsSinceLastBall !== null ? `${data.simulator.secondsSinceLastBall}s ago` : 'none'}
                </div>
              </Panel>

              <Panel className="p-4">
                <div className="text-[11px] uppercase tracking-wider text-muted">Latest Seq</div>
                <div className="text-2xl font-bold text-accent tabular-nums mt-1">
                  #{data.simulator.latestSeq}
                </div>
                <div className="text-[11px] text-muted mt-1">
                  AI: {data.system.aiConfigured ? data.system.aiModel : 'not configured'}
                </div>
              </Panel>

              <Panel className="p-4">
                <div className="text-[11px] uppercase tracking-wider text-muted">Connected Fans</div>
                <div className="text-2xl font-bold text-ink tabular-nums mt-1">
                  {data.realtime.totalConnected}
                </div>
                <div className="text-[11px] text-muted mt-1 tabular-nums">
                  {data.users.total} registered users
                </div>
              </Panel>
            </div>

            {/* Simulation controls */}
            <Panel className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-ink">Manual Simulation Controls</h2>
                  <p className="text-xs text-muted">
                    Admin-only override calling <span className="font-mono text-ink">POST /api/matches/demo/simulate</span>
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={simulateMutation.isPending}
                    onClick={() => simulateMutation.mutate(1)}
                  >
                    <Play className="h-3.5 w-3.5" />
                    <span>Bowl 1 Ball</span>
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={simulateMutation.isPending}
                    onClick={() => simulateMutation.mutate(6)}
                  >
                    <Play className="h-3.5 w-3.5" />
                    <span>Bowl 1 Over (6)</span>
                  </Button>
                  <Link
                    to="/match/demo"
                    className="inline-flex items-center h-8 px-3 rounded-sm border border-divider-strong bg-elevated text-xs font-medium text-ink hover:border-accent hover:text-accent transition-colors"
                  >
                    Open Simulated Match →
                  </Link>
                </div>
              </div>
              {simMessage && (
                <p
                  role="status"
                  className={`text-xs ${simMessage.type === 'success' ? 'text-success' : 'text-danger'}`}
                >
                  {simMessage.text}
                </p>
              )}
            </Panel>

            {/* Admin-Managed Fixtures & Lifecycle */}
            <Panel className="p-4 space-y-4">
              <div>
                <h2 className="text-sm font-semibold text-ink">Manage Fixtures &amp; Match Lifecycle</h2>
                <p className="text-xs text-muted">
                  Create upcoming fixtures (scheduled in IST), start matches, and transition statuses to completed, abandoned, cancelled, or postponed.
                </p>
              </div>
              <form
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs"
                onSubmit={(e) => {
                  e.preventDefault();
                  setFixtureMsg(null);
                  createFixtureMutation.mutate();
                }}
              >
                <label className="space-y-1">
                  <span className="text-muted font-medium">Team A</span>
                  <Input value={fixtureTeamA} onChange={(e) => setFixtureTeamA(e.target.value)} placeholder="India" required className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Code A</span>
                  <Input value={fixtureTeamAShort} onChange={(e) => setFixtureTeamAShort(e.target.value)} placeholder="IND" maxLength={6} required className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Team B</span>
                  <Input value={fixtureTeamB} onChange={(e) => setFixtureTeamB(e.target.value)} placeholder="England" required className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Code B</span>
                  <Input value={fixtureTeamBShort} onChange={(e) => setFixtureTeamBShort(e.target.value)} placeholder="ENG" maxLength={6} required className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Venue</span>
                  <Input value={fixtureVenue} onChange={(e) => setFixtureVenue(e.target.value)} placeholder="Wankhede Stadium, Mumbai" className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Series</span>
                  <Input value={fixtureSeries} onChange={(e) => setFixtureSeries(e.target.value)} className="h-9 text-xs" />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className="text-muted font-medium">Format</span>
                    <select
                      value={fixtureFormat}
                      onChange={(e) => {
                        const fmt = e.target.value as 'T20' | 'ODI' | 'Test' | 'T10';
                        setFixtureFormat(fmt);
                        setFixtureOvers(fmt === 'ODI' ? 50 : fmt === 'T10' ? 10 : fmt === 'Test' ? 90 : 20);
                      }}
                      className="w-full h-9 rounded-sm border border-divider bg-canvas px-2 text-ink focus:outline-none focus:border-accent"
                    >
                      <option value="T20">T20</option>
                      <option value="ODI">ODI</option>
                      <option value="Test">Test</option>
                      <option value="T10">T10</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span className="text-muted font-medium">Overs</span>
                    <Input type="number" min={1} max={90} value={fixtureOvers} onChange={(e) => setFixtureOvers(Number(e.target.value))} className="h-9 text-xs" />
                  </label>
                </div>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Start Time (IST)</span>
                  <Input type="datetime-local" value={fixtureStart} onChange={(e) => setFixtureStart(e.target.value)} required className="h-9 text-xs" />
                </label>
                <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap items-center gap-3">
                  <Button type="submit" variant="primary" size="sm" disabled={createFixtureMutation.isPending}>
                    <span>{createFixtureMutation.isPending ? 'Creating...' : 'Create Upcoming Fixture'}</span>
                  </Button>
                  {fixtureMsg && (
                    <span role="status" className={`text-xs ${fixtureMsg.type === 'success' ? 'text-success' : 'text-danger'}`}>
                      {fixtureMsg.text}
                    </span>
                  )}
                </div>
              </form>

              {data.matches.filter((m) => m.sourceType === 'ADMIN_MANAGED').length > 0 && (
                <div className="border-t border-divider pt-3 space-y-2">
                  <div className="text-[11px] uppercase tracking-wider text-muted font-semibold">Admin-Managed Matches</div>
                  <div className="divide-y divide-divider/60 border border-divider rounded-sm">
                    {data.matches
                      .filter((m) => m.sourceType === 'ADMIN_MANAGED')
                      .map((m) => (
                        <div key={m.id} className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <span className="font-semibold text-ink">{m.title}</span>{' '}
                            <Badge tone={m.status === 'live' ? 'accent' : m.status === 'upcoming' ? 'warning' : 'neutral'}>{m.status}</Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {m.status === 'upcoming' && (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={updateStatusMutation.isPending}
                                onClick={() => updateStatusMutation.mutate({ id: m.id, status: 'live' })}
                              >
                                Start Match
                              </Button>
                            )}
                            {m.status === 'live' && (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={updateStatusMutation.isPending}
                                onClick={() => updateStatusMutation.mutate({ id: m.id, status: 'completed', resultText: 'Match completed' })}
                              >
                                Complete
                              </Button>
                            )}
                            {m.status !== 'abandoned' && m.status !== 'completed' && (
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={updateStatusMutation.isPending}
                                onClick={() => updateStatusMutation.mutate({ id: m.id, status: 'abandoned', resultText: 'Match abandoned' })}
                              >
                                Abandon
                              </Button>
                            )}
                          </div>
                        </div>
                      ))}
                  </div>
                </div>
              )}
            </Panel>

            {/* Manual Ball-by-Ball Scoring */}
            <Panel className="p-4 space-y-3">
              <div>
                <h2 className="text-sm font-semibold text-ink">Manual Ball-by-Ball Scoring</h2>
                <p className="text-xs text-muted">
                  Validated server-side via <span className="font-mono text-ink">POST /api/admin/matches/:id/deliveries</span> using the shared cricket engine and event bus.
                </p>
              </div>
              <form
                className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs"
                onSubmit={(e) => {
                  e.preventDefault();
                  setManualMsg(null);
                  manualMutation.mutate();
                }}
              >
                <label className="space-y-1">
                  <span className="text-muted font-medium">Match</span>
                  <select
                    value={selectedMatchId}
                    onChange={(e) => setSelectedMatchId(e.target.value)}
                    className="w-full h-9 rounded-sm border border-divider bg-canvas px-2.5 text-ink focus:outline-none focus:border-accent"
                  >
                    {data.matches.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.title} (#{m.currentSeq})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Striker</span>
                  <Input value={striker} onChange={(e) => setStriker(e.target.value)} required className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Non-striker</span>
                  <Input value={nonStriker} onChange={(e) => setNonStriker(e.target.value)} required className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Bowler</span>
                  <Input value={bowler} onChange={(e) => setBowler(e.target.value)} required className="h-9 text-xs" />
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Bat runs</span>
                  <select
                    value={runsOffBat}
                    onChange={(e) => setRunsOffBat(Number(e.target.value))}
                    className="w-full h-9 rounded-sm border border-divider bg-canvas px-2.5 text-ink focus:outline-none focus:border-accent"
                  >
                    {[0, 1, 2, 3, 4, 5, 6].map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Extras</span>
                  <select
                    value={extraType}
                    onChange={(e) => {
                      const next = e.target.value as 'none' | 'wide' | 'noball' | 'bye' | 'legbye';
                      setExtraType(next);
                      setExtraRuns(next === 'none' ? 0 : Math.max(1, extraRuns));
                      if (next === 'wide' || next === 'bye' || next === 'legbye') setRunsOffBat(0);
                    }}
                    className="w-full h-9 rounded-sm border border-divider bg-canvas px-2.5 text-ink focus:outline-none focus:border-accent"
                  >
                    <option value="none">None</option>
                    <option value="wide">Wide</option>
                    <option value="noball">No-ball</option>
                    <option value="bye">Bye</option>
                    <option value="legbye">Leg-bye</option>
                  </select>
                </label>
                <label className="space-y-1">
                  <span className="text-muted font-medium">Extra runs</span>
                  <Input
                    type="number"
                    min={0}
                    max={6}
                    value={extraRuns}
                    onChange={(e) => setExtraRuns(Number(e.target.value))}
                    className="h-9 text-xs"
                  />
                </label>
                <div className="space-y-1">
                  <span className="text-muted font-medium block">Wicket</span>
                  <div className="flex items-center gap-2 h-9">
                    <label className="inline-flex items-center gap-1.5 text-ink cursor-pointer">
                      <input
                        type="checkbox"
                        checked={isWicket}
                        onChange={(e) => setIsWicket(e.target.checked)}
                        className="accent-wicket"
                      />
                      <span>Out</span>
                    </label>
                    {isWicket && (
                      <select
                        value={wicketType}
                        onChange={(e) => setWicketType(e.target.value as typeof wicketType)}
                        className="flex-1 h-9 rounded-sm border border-divider bg-canvas px-2 text-ink focus:outline-none focus:border-accent"
                      >
                        <option value="bowled">Bowled</option>
                        <option value="caught">Caught</option>
                        <option value="lbw">LBW</option>
                        <option value="caught behind">Caught behind</option>
                        <option value="stumped">Stumped</option>
                        <option value="run out">Run out</option>
                        <option value="hit wicket">Hit wicket</option>
                      </select>
                    )}
                  </div>
                </div>
                <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap items-center gap-3 pt-1">
                  <Button type="submit" variant="primary" size="sm" disabled={manualMutation.isPending}>
                    <Play className="h-3.5 w-3.5" />
                    <span>{manualMutation.isPending ? 'Recording...' : 'Record Delivery'}</span>
                  </Button>
                  {manualMsg && (
                    <span
                      role="status"
                      className={`text-xs ${manualMsg.type === 'success' ? 'text-success' : 'text-danger'}`}
                    >
                      {manualMsg.text}
                    </span>
                  )}
                </div>
              </form>
            </Panel>

            {/* Gemini AI Status, Budget & Grounding */}
            <Panel className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-ink">Gemini AI Status &amp; Budget</h2>
                  <p className="text-xs text-muted">
                    Prioritized queue (Ask AI &gt; Ask Match &gt; Genuine Commentary &gt; Moderation) • Demo matches isolated.
                  </p>
                </div>
                {aiQuery.data && (
                  <Badge tone={aiQuery.data.generationStatus === 'ok' ? 'success' : aiQuery.data.generationStatus === 'cooldown' ? 'warning' : 'danger'}>
                    {aiQuery.data.model} • {aiQuery.data.generationStatus}
                  </Badge>
                )}
              </div>

              {aiQuery.data ? (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">RPM Budget</div>
                    <div className="font-mono font-bold text-ink tabular-nums">
                      {aiQuery.data.budget.rpmRemaining} / {aiQuery.data.budget.rpmBudget} left
                    </div>
                    <div className="text-[11px] text-muted tabular-nums">
                      Reserve: {aiQuery.data.budget.backgroundReserve} ({aiQuery.data.budget.backingStore})
                    </div>
                  </div>
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Search Grounding</div>
                    <Badge
                      tone={
                        aiQuery.data.searchGroundingStatus === 'available'
                          ? 'success'
                          : aiQuery.data.searchGroundingStatus === 'quota_exhausted'
                            ? 'warning'
                            : 'neutral'
                      }
                    >
                      {aiQuery.data.searchGroundingStatus}
                    </Badge>
                    <div className="text-[11px] text-muted tabular-nums">
                      {aiQuery.data.searchGroundingCooldownSeconds > 0
                        ? `Cooldown: ${aiQuery.data.searchGroundingCooldownSeconds}s`
                        : aiQuery.data.searchGroundingEnabled
                          ? 'Independent of generation'
                          : 'Disabled'}
                    </div>
                  </div>
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Requests</div>
                    <div className="font-mono text-[11px] text-ink tabular-nums">
                      AI: {aiQuery.data.requests.ask_ai} • Match: {aiQuery.data.requests.ask_match}
                    </div>
                    <div className="font-mono text-[11px] text-muted tabular-nums">
                      Comm: {aiQuery.data.requests.commentary} • Mod: {aiQuery.data.requests.moderation}
                    </div>
                  </div>
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Health &amp; Concurrency</div>
                    <div className="font-mono font-bold text-ink tabular-nums">
                      {aiQuery.data.concurrency.inFlight}/{aiQuery.data.concurrency.max} active • {aiQuery.data.total429} 429s
                    </div>
                    <div className="text-[11px] text-muted tabular-nums">
                      Errors: {aiQuery.data.totalErrors} • Last OK: {aiQuery.data.lastSuccessAt ? formatClock(aiQuery.data.lastSuccessAt) : '—'}
                    </div>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-muted">Loading AI telemetry...</p>
              )}
            </Panel>

            {/* CricketData.org Provider Status & Quota */}
            <Panel className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-semibold text-ink">CricketData.org Provider</h2>
                  <p className="text-xs text-muted">
                    Free-tier quota-guarded feed • API key stays server-side only.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={syncMutation.isPending || !providerQuery.data?.provider.enabled}
                    onClick={() => {
                      setSyncMsg(null);
                      syncMutation.mutate('discovery');
                    }}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${syncMutation.isPending ? 'animate-spin' : ''}`} />
                    <span>Sync Live &amp; Fixtures (2 hits)</span>
                  </Button>
                </div>
              </div>

              {providerQuery.data ? (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Status</div>
                    <Badge tone={providerQuery.data.provider.enabled ? 'success' : 'warning'}>
                      {providerQuery.data.provider.enabled ? 'Enabled' : 'Disabled'}
                    </Badge>
                    <div className="text-[11px] text-muted">
                      Mode: {providerQuery.data.provider.mode}
                    </div>
                  </div>
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Daily Quota</div>
                    <div className="font-mono font-bold text-ink tabular-nums">
                      {providerQuery.data.quota.usedToday} / {providerQuery.data.quota.hardLimit}
                    </div>
                    <div className="text-[11px] text-muted tabular-nums">
                      {providerQuery.data.quota.remaining} remaining ({providerQuery.data.quota.backingStore})
                    </div>
                  </div>
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Last Sync</div>
                    <div className="text-ink font-medium">
                      {providerQuery.data.lastSuccess
                        ? `${providerQuery.data.lastSuccess.recordsProcessed} records`
                        : 'No sync yet'}
                    </div>
                    <div className="text-[11px] text-muted tabular-nums">
                      {providerQuery.data.lastSuccess
                        ? formatClock(providerQuery.data.lastSuccess.at)
                        : '—'}
                    </div>
                  </div>
                  <div className="rounded-sm border border-divider bg-canvas p-3 space-y-1">
                    <div className="text-[10px] uppercase tracking-wider text-muted">Ball-by-Ball</div>
                    <div className="font-mono font-bold text-ink tabular-nums">
                      {providerQuery.data.matches.bbbEnabledCount} / {providerQuery.data.matches.total}
                    </div>
                    <div className="text-[11px] text-muted">matches with bbbEnabled</div>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-muted">Loading provider telemetry...</p>
              )}

              {providerQuery.data?.lastError && (
                <p className="text-xs text-warning">
                  Last error ({formatClock(providerQuery.data.lastError.at)}): {providerQuery.data.lastError.message}
                </p>
              )}
              {providerQuery.data?.provider.reason && !providerQuery.data.provider.enabled && (
                <p className="text-xs text-muted">{providerQuery.data.provider.reason}</p>
              )}
              {syncMsg && (
                <p role="status" className={`text-xs ${syncMsg.type === 'success' ? 'text-success' : 'text-danger'}`}>
                  {syncMsg.text}
                </p>
              )}
            </Panel>

            {/* Recent events & errors */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <Panel className="overflow-hidden">
                <div className="px-4 py-3 border-b border-divider">
                  <h2 className="text-sm font-semibold text-ink">Recent Events</h2>
                </div>
                <div className="divide-y divide-divider/60 max-h-[340px] overflow-y-auto">
                  {data.recentEvents.length === 0 ? (
                    <p className="p-4 text-xs text-muted">No events recorded yet.</p>
                  ) : (
                    data.recentEvents.map((ev) => (
                      <div key={ev.id} className="px-4 py-2.5 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <Badge tone={ev.severity === 'error' ? 'danger' : ev.severity === 'warn' ? 'warning' : 'neutral'}>
                            {ev.type}
                          </Badge>
                          <span className="text-muted tabular-nums">{formatClock(ev.createdAt)}</span>
                        </div>
                        <p className="text-ink/90">{ev.message}</p>
                      </div>
                    ))
                  )}
                </div>
              </Panel>

              <Panel className="overflow-hidden">
                <div className="px-4 py-3 border-b border-divider flex items-center gap-2">
                  <ShieldAlert className="h-4 w-4 text-warning" />
                  <h2 className="text-sm font-semibold text-ink">Recent Warnings &amp; Errors</h2>
                </div>
                <div className="divide-y divide-divider/60 max-h-[340px] overflow-y-auto">
                  {data.recentErrors.length === 0 ? (
                    <p className="p-4 text-xs text-success">Zero warnings or errors recorded.</p>
                  ) : (
                    data.recentErrors.map((ev) => (
                      <div key={ev.id} className="px-4 py-2.5 text-xs space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <Badge tone={ev.severity === 'error' ? 'danger' : 'warning'}>{ev.type}</Badge>
                          <span className="text-muted tabular-nums">{formatClock(ev.createdAt)}</span>
                        </div>
                        <p className="text-ink/90">{ev.message}</p>
                      </div>
                    ))
                  )}
                </div>
              </Panel>
            </div>
          </>
        )}
      </div>
    </AppShell>
  );
}
