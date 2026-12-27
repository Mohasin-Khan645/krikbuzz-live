import { Link, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { LogOut, ShieldCheck, Trophy } from 'lucide-react';
import { AppShell } from '../components/layout/AppShell';
import { apiRequest } from '../lib/api';
import { useAuthStore } from '../stores/authStore';
import { Badge, Button, EmptyState, Panel, Skeleton } from '../components/ui/Primitives';
import { getInitials } from '../lib/format';
import type { User } from '../types';

export function ProfilePage() {
  const navigate = useNavigate();
  const token = useAuthStore((s) => s.token);
  const logout = useAuthStore((s) => s.logout);

  const meQuery = useQuery({
    queryKey: ['auth-me'],
    queryFn: () =>
      apiRequest<{
        user: User;
        stats: {
          predictionsCount: number;
          scoredCount: number;
          totalPoints: number;
          exactHits: number;
        };
      }>('/api/auth/me'),
    enabled: Boolean(token),
  });

  if (!token) {
    return (
      <AppShell>
        <div className="max-w-lg mx-auto pt-8">
          <EmptyState
            title="Sign in to view your profile"
            description="Track your over predictions, leaderboard points, and live chat identity."
            action={
              <div className="flex gap-2">
                <Link to="/login"><Button variant="primary">Log in</Button></Link>
                <Link to="/signup"><Button variant="secondary">Create account</Button></Link>
              </div>
            }
          />
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell>
      <div className="max-w-2xl space-y-4">
        <h1 className="text-2xl font-bold tracking-tight text-ink">Profile</h1>

        {meQuery.isLoading ? (
          <Skeleton className="h-44 w-full" />
        ) : meQuery.data ? (
          <>
            <Panel className="p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div className="h-14 w-14 rounded-lg bg-elevated border border-divider flex items-center justify-center text-lg font-bold text-accent">
                  {getInitials(meQuery.data.user.name)}
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-lg font-bold text-ink">{meQuery.data.user.name}</h2>
                    <Badge tone={meQuery.data.user.role === 'admin' ? 'accent' : 'neutral'}>
                      {meQuery.data.user.role}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted mt-0.5">{meQuery.data.user.email}</p>
                </div>
              </div>
              <Button
                variant="danger"
                size="sm"
                onClick={() => {
                  logout();
                  navigate('/');
                }}
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Log out</span>
              </Button>
            </Panel>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <Panel className="p-4">
                <div className="text-[11px] uppercase tracking-wider text-muted">Points</div>
                <div className="text-2xl font-bold text-accent tabular-nums mt-1">
                  {meQuery.data.stats.totalPoints}
                </div>
              </Panel>
              <Panel className="p-4">
                <div className="text-[11px] uppercase tracking-wider text-muted">Predictions</div>
                <div className="text-2xl font-bold text-ink tabular-nums mt-1">
                  {meQuery.data.stats.predictionsCount}
                </div>
              </Panel>
              <Panel className="p-4">
                <div className="text-[11px] uppercase tracking-wider text-muted">Scored</div>
                <div className="text-2xl font-bold text-ink tabular-nums mt-1">
                  {meQuery.data.stats.scoredCount}
                </div>
              </Panel>
              <Panel className="p-4">
                <div className="text-[11px] uppercase tracking-wider text-muted">Exact Hits</div>
                <div className="text-2xl font-bold text-success tabular-nums mt-1">
                  {meQuery.data.stats.exactHits}
                </div>
              </Panel>
            </div>

            <div className="flex flex-wrap gap-3">
              <Link to="/match/demo/predictions">
                <Button variant="primary" size="sm">
                  <Trophy className="h-3.5 w-3.5" />
                  <span>Go to Predictions</span>
                </Button>
              </Link>
              {meQuery.data.user.role === 'admin' && (
                <Link to="/admin">
                  <Button variant="secondary" size="sm">
                    <ShieldCheck className="h-3.5 w-3.5 text-accent" />
                    <span>Open Admin Console</span>
                  </Button>
                </Link>
              )}
            </div>
          </>
        ) : (
          <Panel className="p-5 text-sm text-muted">Unable to load profile details.</Panel>
        )}
      </div>
    </AppShell>
  );
}
