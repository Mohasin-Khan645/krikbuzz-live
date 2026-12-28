import React, { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  BarChart2,
  Bell,
  ClipboardList,
  Globe2,
  History,
  LogIn,
  Menu,
  MessageSquare,
  Radio,
  ShieldCheck,
  Sparkles,
  Trophy,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { apiRequest } from '../../lib/api';
import { useAuthStore } from '../../stores/authStore';
import { useMatchStore } from '../../stores/matchStore';
import { useMatchSocket } from '../../lib/wsClient';
import { LiveDot } from '../ui/Primitives';
import { ThemeToggle } from '../ui/ThemeToggle';
import { formatClock, getInitials } from '../../lib/format';
import type { MatchDetail } from '../../types';

interface AppShellProps {
  /** Active match ID for live WebSocket subscription. Omit on pages without a selected match. */
  matchId?: string;
  /** Optional match ID used only for navigation links when no WebSocket matchId is active. */
  navMatchId?: string;
  match?: MatchDetail | null;
  headerSlot?: React.ReactNode;
  rightRail?: React.ReactNode;
  children: React.ReactNode;
}

const topNavItems = (navMatchId: string, hasMatchContext: boolean) => [
  { to: '/', label: 'Matches' },
  { to: '/series', label: 'Series' },
  { to: '/history', label: 'History' },
  { to: `/match/${navMatchId}`, label: 'Live Centre' },
  { to: `/match/${navMatchId}/scorecard`, label: 'Scorecard' },
  { to: `/match/${navMatchId}/predictions`, label: 'Predictions' },
  { to: `/match/${navMatchId}/leaderboard`, label: 'Leaderboard' },
  { to: `/match/${navMatchId}/chat`, label: 'Chat' },
  { to: hasMatchContext ? `/match/${navMatchId}/ask` : '/ai', label: 'Ask AI' },
];

const mobileNavItems = (matchId: string) => [
  { to: '/', label: 'Matches', icon: Globe2 },
  { to: `/match/${matchId}`, label: 'Live', icon: Radio },
  { to: `/match/${matchId}/scorecard`, label: 'Card', icon: ClipboardList },
  { to: `/match/${matchId}/predictions`, label: 'Predict', icon: BarChart2 },
  { to: `/match/${matchId}/chat`, label: 'Chat', icon: MessageSquare },
];

export function AppShell({
  matchId,
  navMatchId,
  match,
  headerSlot,
  rightRail,
  children,
}: AppShellProps) {
  const hasSocketMatch = Boolean(matchId);
  useMatchSocket(matchId);

  const healthQuery = useQuery({
    queryKey: ['api-health'],
    queryFn: () => apiRequest<{ status: string }>('/api/health'),
    enabled: !hasSocketMatch,
    refetchInterval: 30_000,
    staleTime: 15_000,
    retry: 1,
  });

  const effectiveNavMatchId = navMatchId ?? matchId ?? 'demo';
  const isGenuineLiveMatch = Boolean(
    hasSocketMatch &&
      match &&
      match.status === 'live' &&
      !match.isDemo &&
      match.sourceType !== 'SIMULATED_DEMO'
  );

  const user = useAuthStore((s) => s.user);
  const connectionState = useMatchStore((s) => s.connectionState);
  const onlineCount = useMatchStore((s) => s.onlineCount);
  const notifications = useMatchStore((s) => s.notifications);
  const markAllNotificationsRead = useMatchStore((s) => s.markAllNotificationsRead);
  const lastRecoveredCount = useMatchStore((s) => s.lastRecoveredCount);
  const lastRecoveredAt = useMatchStore((s) => s.lastRecoveredAt);
  const clearRecoveredBanner = useMatchStore((s) => s.clearRecoveredBanner);
  const location = useLocation();

  const [notifOpen, setNotifOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const notifRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const unreadCount = notifications.filter((n) => !n.read).length;

  useEffect(() => {
    if (!lastRecoveredAt || lastRecoveredCount <= 0) return;
    const t = window.setTimeout(() => clearRecoveredBanner(), 5500);
    return () => window.clearTimeout(t);
  }, [lastRecoveredAt, lastRecoveredCount, clearRecoveredBanner]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) {
        setNotifOpen(false);
      }
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setNotifOpen(false);
        setMoreOpen(false);
      }
    };
    if (notifOpen || moreOpen) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('keydown', handleEscape);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [notifOpen, moreOpen]);

  const effectiveState: 'live' | 'reconnecting' | 'offline' | 'connecting' = hasSocketMatch
    ? connectionState
    : healthQuery.data?.status === 'ok'
      ? 'live'
      : healthQuery.isError
        ? 'offline'
        : 'connecting';

  const statusText = isGenuineLiveMatch
    ? effectiveState === 'live'
      ? 'LIVE'
      : effectiveState === 'reconnecting'
        ? 'SYNCING'
        : effectiveState === 'offline'
          ? 'OFFLINE'
          : 'CONNECTING'
    : effectiveState === 'live'
      ? 'Connected'
      : effectiveState === 'reconnecting'
        ? 'Syncing'
        : effectiveState === 'offline'
          ? 'Offline'
          : 'Connecting';

  const isNavActive = (to: string) => {
    if (to === '/') return location.pathname === '/';
    if (to === '/series') return location.pathname.startsWith('/series');
    if (to === '/history') return location.pathname.startsWith('/history');
    return location.pathname === to;
  };

  return (
    <div className="min-h-screen bg-canvas text-ink flex flex-col">
      {/* Compact Navigation Bar */}
      <header className="sticky top-0 z-40 bg-surface border-b border-divider">
        <div className="h-[56px] max-w-[1380px] mx-auto px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-3">
          {/* Brand wordmark */}
          <Link to="/" className="flex items-center gap-2 shrink-0" aria-label="Krikbuzz Live home">
            <span className="h-7 w-7 rounded-sm bg-brand text-brand-ink flex items-center justify-center font-display font-extrabold text-[15px] leading-none tracking-tight">
              KB
            </span>
            <span className="font-display font-bold text-[20px] sm:text-[21px] tracking-[0.03em] uppercase text-ink leading-none">
              Krikbuzz <span className="text-accent">Live</span>
            </span>
          </Link>

          {/* Compact single-row desktop nav */}
          <nav aria-label="Primary navigation" className="hidden lg:flex items-center gap-0 xl:gap-0.5 h-full min-w-0">
            {topNavItems(effectiveNavMatchId, hasSocketMatch).map((item) => {
              const active = isNavActive(item.to);
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={`h-full inline-flex items-center px-1.5 xl:px-2.5 text-xs xl:text-[13px] font-medium border-b-2 transition-colors whitespace-nowrap ${
                    active
                      ? 'border-accent text-accent font-semibold'
                      : 'border-transparent text-muted hover:text-ink'
                  }`}
                >
                  {item.label}
                </NavLink>
              );
            })}
          </nav>

          {/* Right controls */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <div
              className="hidden sm:flex items-center gap-1.5 text-[10px] font-mono tracking-[0.06em] px-2 py-1 rounded-sm border border-divider bg-canvas tabular-nums"
              title={
                isGenuineLiveMatch
                  ? 'Live match stream status and active viewers'
                  : 'Application connection status'
              }
            >
              {isGenuineLiveMatch ? (
                <LiveDot state={effectiveState} />
              ) : (
                <span
                  className={`inline-flex h-1.5 w-1.5 rounded-full shrink-0 ${
                    effectiveState === 'live'
                      ? 'bg-success'
                      : effectiveState === 'offline'
                        ? 'bg-wicket'
                        : 'bg-warning'
                  }`}
                  aria-hidden="true"
                />
              )}
              <span
                className={
                  isGenuineLiveMatch && effectiveState === 'live'
                    ? 'text-accent font-semibold uppercase'
                    : effectiveState === 'live'
                      ? 'text-muted font-medium'
                      : 'text-warning font-semibold'
                }
              >
                {statusText}
              </span>
              {isGenuineLiveMatch && effectiveState === 'live' ? (
                <>
                  <Wifi className="h-3 w-3 text-dim hidden xl:block" aria-hidden="true" />
                  <span className="text-dim hidden xl:inline">{onlineCount}</span>
                </>
              ) : effectiveState === 'offline' || effectiveState === 'reconnecting' ? (
                <WifiOff className="h-3 w-3 text-warning hidden xl:block" aria-hidden="true" />
              ) : null}
            </div>

            <ThemeToggle />

            {/* Compact tablet/mobile More menu exposing History, Series, Ask AI & Admin without crowding bottom nav */}
            <div className="relative lg:hidden" ref={moreRef}>
              <button
                type="button"
                onClick={() => {
                  setMoreOpen((open) => !open);
                  setNotifOpen(false);
                }}
                className={`inline-flex items-center justify-center h-8 w-8 rounded-sm border transition-colors ${
                  moreOpen || location.pathname.startsWith('/history') || location.pathname.startsWith('/series') || location.pathname === '/ai'
                    ? 'border-accent text-accent bg-accent-soft'
                    : 'border-divider bg-canvas text-muted hover:text-ink hover:border-divider-strong'
                }`}
                aria-label="More navigation"
                aria-expanded={moreOpen}
                aria-haspopup="menu"
              >
                {moreOpen ? <X className="h-3.5 w-3.5" aria-hidden="true" /> : <Menu className="h-3.5 w-3.5" aria-hidden="true" />}
              </button>

              {moreOpen && (
                <div
                  role="menu"
                  aria-label="Additional sections"
                  className="absolute right-0 mt-2 w-48 bg-surface border border-divider-strong rounded-sm z-50 py-1"
                >
                  {[
                    { to: '/history', label: 'History', icon: History },
                    { to: '/series', label: 'Series', icon: Trophy },
                    { to: hasSocketMatch ? `/match/${effectiveNavMatchId}/ask` : '/ai', label: 'Ask AI', icon: Sparkles },
                    ...(user?.role === 'admin' ? [{ to: '/admin', label: 'Admin', icon: ShieldCheck }] : []),
                  ].map((item) => {
                    const Icon = item.icon;
                    const active = isNavActive(item.to);
                    return (
                      <Link
                        key={item.to}
                        to={item.to}
                        role="menuitem"
                        onClick={() => setMoreOpen(false)}
                        className={`flex items-center gap-2.5 px-3 py-2 text-xs font-medium transition-colors ${
                          active
                            ? 'text-accent bg-accent-soft font-semibold'
                            : 'text-ink hover:bg-elevated'
                        }`}
                      >
                        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{item.label}</span>
                      </Link>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Notifications popover */}
            <div className="relative" ref={notifRef}>
              <button
                type="button"
                onClick={() => {
                  const next = !notifOpen;
                  setNotifOpen(next);
                  if (next && unreadCount > 0) markAllNotificationsRead();
                }}
                className="relative inline-flex items-center justify-center h-8 w-8 rounded-sm border border-divider bg-canvas text-muted hover:text-ink hover:border-divider-strong transition-colors"
                aria-label={`Notifications (${unreadCount} unread)`}
              >
                <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                {unreadCount > 0 && (
                  <span className="absolute -top-1 -right-1 h-4 min-w-[16px] px-1 rounded-full bg-wicket text-white text-[9px] font-bold flex items-center justify-center tabular-nums">
                    {unreadCount > 9 ? '9+' : unreadCount}
                  </span>
                )}
              </button>

              {notifOpen && (
                <div
                  role="dialog"
                  aria-label="Live match alerts"
                  className="absolute right-0 mt-2 w-72 sm:w-80 bg-surface border border-divider-strong rounded-sm z-50 overflow-hidden"
                >
                  <div className="px-3.5 py-2.5 border-b border-divider bg-elevated flex items-center justify-between">
                    <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink">
                      Match Alerts
                    </span>
                    <span className="text-[10px] font-mono text-dim tabular-nums">
                      {notifications.length} recent
                    </span>
                  </div>
                  <div className="max-h-72 overflow-y-auto divide-y divide-divider">
                    {notifications.length === 0 ? (
                      <p className="px-3.5 py-6 text-xs text-muted text-center">
                        Wickets, boundaries, over results, and stream recoveries appear here live.
                      </p>
                    ) : (
                      notifications.map((n) => (
                        <div key={n.id} className="px-3.5 py-2.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span
                              className={`font-mono font-semibold uppercase tracking-[0.06em] text-[10px] ${
                                n.kind === 'wicket'
                                  ? 'text-wicket'
                                  : n.kind === 'boundary' || n.kind === 'prediction'
                                    ? 'text-accent'
                                    : 'text-success'
                              }`}
                            >
                              {n.title}
                            </span>
                            <span className="text-[10px] text-dim font-mono tabular-nums">
                              {formatClock(n.ts)}
                            </span>
                          </div>
                          <p className="text-ink/90 mt-0.5 leading-snug">{n.detail}</p>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>

            {user?.role === 'admin' && (
              <Link
                to="/admin"
                className="hidden sm:inline-flex items-center gap-1.5 h-8 text-xs font-medium px-2.5 rounded-sm border border-divider bg-canvas hover:border-accent text-ink transition-colors"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>Admin</span>
              </Link>
            )}

            {user ? (
              <Link
                to="/profile"
                className="inline-flex items-center gap-2 h-8 px-2 rounded-sm border border-divider bg-canvas hover:border-divider-strong transition-colors"
                aria-label="Open user profile"
              >
                <span className="h-5 w-5 rounded-sm bg-accent text-accent-ink text-[10px] font-bold flex items-center justify-center">
                  {getInitials(user.name)}
                </span>
                <span className="hidden md:inline text-xs font-medium text-ink max-w-[96px] truncate">
                  {user.name}
                </span>
              </Link>
            ) : (
              <div className="flex items-center gap-1.5">
                <Link
                  to="/login"
                  className="inline-flex items-center gap-1 h-8 text-xs font-medium px-2.5 rounded-sm border border-divider bg-canvas hover:border-divider-strong text-ink transition-colors"
                >
                  <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Log in</span>
                </Link>
                <Link
                  to="/signup"
                  className="hidden sm:inline-flex items-center h-8 text-xs font-semibold px-3 rounded-sm bg-accent text-accent-ink hover:bg-accent-hover transition-colors"
                >
                  Sign up
                </Link>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Honest connection / recovery strip (only for pages subscribed to a match stream) */}
      {hasSocketMatch && (connectionState === 'reconnecting' || connectionState === 'offline') && (
        <div
          role="status"
          aria-live="polite"
          className="bg-warning-soft border-b border-warning/35 text-warning text-[11px] px-4 py-1.5 flex items-center justify-center gap-2 font-medium"
        >
          <LiveDot state={connectionState} />
          <span>
            {connectionState === 'offline'
              ? 'Offline — waiting for network. Missed deliveries will replay automatically when back online.'
              : 'Reconnecting to live stream (/ws)... any missed deliveries will be recovered in sequence.'}
          </span>
        </div>
      )}

      {hasSocketMatch && lastRecoveredCount > 0 && connectionState === 'live' && (
        <div
          role="status"
          aria-live="polite"
          className="bg-success-soft border-b border-success/35 text-success text-[11px] px-4 py-1.5 flex items-center justify-center gap-3 font-medium"
        >
          <span>
            Recovered {lastRecoveredCount} missed ball{lastRecoveredCount === 1 ? '' : 's'} with zero sequence gaps.
          </span>
          <button
            type="button"
            onClick={clearRecoveredBanner}
            className="underline text-ink hover:text-accent"
          >
            Dismiss
          </button>
        </div>
      )}

      {headerSlot}

      <div className="flex-1 w-full max-w-[1380px] mx-auto px-3 sm:px-6 py-5 sm:py-6 pb-20 lg:pb-10">
        {rightRail ? (
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px] gap-6 items-start">
            <main className="min-w-0">{children}</main>
            <aside className="hidden xl:block sticky top-[76px] space-y-5">{rightRail}</aside>
          </div>
        ) : (
          <main className="min-w-0">{children}</main>
        )}
      </div>

      <footer className="hidden lg:block border-t border-divider bg-rail mt-auto">
        <div className="max-w-[1380px] mx-auto px-6 py-4 flex flex-wrap items-center justify-between gap-3 text-[11px] text-dim">
          <div className="flex items-center gap-2">
            <span className="font-display font-bold text-sm uppercase tracking-[0.04em] text-ink">
              Krikbuzz <span className="text-accent">Live</span>
            </span>
            <span>•</span>
            <span>Live cricket scores, scorecards, and match insights.</span>
          </div>
          <div className="text-[11px] text-dim">
            External match data by CricketData.org where labelled.
          </div>
        </div>
      </footer>

      {/* Mobile Fixed Bottom Navigation */}
      <nav
        aria-label="Mobile navigation"
        className="lg:hidden fixed bottom-0 inset-x-0 z-40 h-14 bg-surface border-t border-divider grid grid-cols-5 pb-[env(safe-area-inset-bottom)]"
      >
        {mobileNavItems(effectiveNavMatchId).map((item) => {
          const Icon = item.icon;
          const active = isNavActive(item.to);
          return (
            <Link
              key={item.to}
              to={item.to}
              className={`flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium transition-colors border-t-2 ${
                active
                  ? 'border-accent text-accent font-semibold'
                  : 'border-transparent text-muted hover:text-ink'
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              <span>{item.label}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
