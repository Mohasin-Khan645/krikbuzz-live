import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DiscoveryPage } from './pages/DiscoveryPage';
import { SeriesListPage } from './pages/SeriesListPage';
import { SeriesDetailPage } from './pages/SeriesDetailPage';
import { MatchCentrePage } from './pages/MatchCentrePage';
import { ScorecardPage } from './pages/ScorecardPage';
import { CommentaryPage } from './pages/CommentaryPage';
import { PredictionsPage } from './pages/PredictionsPage';
import { LeaderboardPage } from './pages/LeaderboardPage';
import { ChatPage } from './pages/ChatPage';
import { AskMatchPage } from './pages/AskMatchPage';
import { AskAiPage } from './pages/AskAiPage';
import { ProfilePage } from './pages/ProfilePage';
import { AppShell } from './components/layout/AppShell';
import { Skeleton } from './components/ui/Primitives';

const HistoryPage = lazy(() =>
  import('./pages/HistoryPage').then((m) => ({ default: m.HistoryPage }))
);
const HistoryPlayerPage = lazy(() =>
  import('./pages/HistoryPlayerPage').then((m) => ({ default: m.HistoryPlayerPage }))
);

function HistoryFallback() {
  return (
    <AppShell>
      <div className="space-y-4">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-56 w-full" />
      </div>
    </AppShell>
  );
}
import { LoginPage } from './pages/LoginPage';
import { SignupPage } from './pages/SignupPage';
import { AdminPage } from './pages/AdminPage';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function MatchRoute({ Component }: { Component: React.ComponentType<{ matchId?: string }> }) {
  const { id } = useParams<{ id: string }>();
  return <Component matchId={id || 'demo'} />;
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          {/* Multi-match Discovery Homepage */}
          <Route path="/" element={<DiscoveryPage />} />
          <Route path="/ai" element={<AskAiPage />} />
          <Route path="/series" element={<SeriesListPage />} />
          <Route path="/series/:id" element={<SeriesDetailPage />} />
          <Route
            path="/history"
            element={
              <Suspense fallback={<HistoryFallback />}>
                <HistoryPage />
              </Suspense>
            }
          />
          <Route
            path="/history/players/:id"
            element={
              <Suspense fallback={<HistoryFallback />}>
                <HistoryPlayerPage />
              </Suspense>
            }
          />

          {/* Per-match isolated Match Centres */}
          <Route path="/match/:id" element={<MatchRoute Component={MatchCentrePage} />} />
          <Route path="/match/:id/scorecard" element={<MatchRoute Component={ScorecardPage} />} />
          <Route path="/match/:id/commentary" element={<MatchRoute Component={CommentaryPage} />} />
          <Route path="/match/:id/predictions" element={<MatchRoute Component={PredictionsPage} />} />
          <Route path="/match/:id/leaderboard" element={<MatchRoute Component={LeaderboardPage} />} />
          <Route path="/match/:id/chat" element={<MatchRoute Component={ChatPage} />} />
          <Route path="/match/:id/ask" element={<MatchRoute Component={AskMatchPage} />} />

          {/* Backwards-compatible aliases */}
          <Route path="/scorecard" element={<Navigate to="/match/demo/scorecard" replace />} />
          <Route path="/commentary" element={<Navigate to="/match/demo/commentary" replace />} />
          <Route path="/predictions" element={<Navigate to="/match/demo/predictions" replace />} />
          <Route path="/leaderboard" element={<Navigate to="/match/demo/leaderboard" replace />} />
          <Route path="/chat" element={<Navigate to="/match/demo/chat" replace />} />
          <Route path="/ask" element={<Navigate to="/ai" replace />} />

          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/signup" element={<SignupPage />} />
          <Route path="/admin" element={<AdminPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  );
}

export default App;
