import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { buildWsUrl } from './config';
import { useMatchStore } from '../stores/matchStore';
import type { AICommentary, BallEvent, ChatMessage } from '../types';

/**
 * Persistent WebSocket hook attached once at the AppShell level.
 * Tracks lastSeq strictly, reconnects with exponential backoff, and displays
 * recovery notifications when missed balls are replayed without gaps.
 */
export function useMatchSocket(matchId?: string | null) {
  const queryClient = useQueryClient();
  const wsRef = useRef<WebSocket | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);
  const intentionalCloseRef = useRef(false);

  useEffect(() => {
    if (!matchId) {
      return;
    }

    intentionalCloseRef.current = false;
    useMatchStore.getState().setMatchId(matchId);

    const connect = () => {
      if (intentionalCloseRef.current) return;
      const store = useMatchStore.getState();
      const since = store.lastSeq;
      store.setConnectionState(retryAttemptRef.current > 0 ? 'reconnecting' : 'connecting');

      const url = buildWsUrl(matchId, since);
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        retryAttemptRef.current = 0;
        useMatchStore.getState().setConnectionState('live');
        useMatchStore.getState().setLastError(null);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data as string) as {
            type: string;
            seq?: number;
            matchId?: string;
            data?: unknown;
            onlineCount?: number;
            recoveredCount?: number;
          };

          const st = useMatchStore.getState();

          if (msg.type === 'connected' || msg.type === 'presence') {
            if (typeof msg.onlineCount === 'number') {
              st.setOnlineCount(msg.onlineCount);
            }
            return;
          }

          if (msg.type === 'ball' && msg.data) {
            const ball = msg.data as BallEvent;
            st.ingestBall(ball);
            // Keep scorecard & prediction over-lock countdown fresh in real time
            void queryClient.invalidateQueries({ queryKey: ['match', matchId] });
            void queryClient.invalidateQueries({ queryKey: ['prediction-status', matchId] });
            return;
          }

          if (msg.type === 'commentary' && msg.data) {
            const c = msg.data as AICommentary & { ballId: string; seq: number };
            st.attachCommentary(c.ballId, c.seq, {
              text: c.text,
              status: c.status,
              provider: c.provider,
              error: c.error,
            });
            return;
          }

          if (msg.type === 'chat' && msg.data) {
            st.ingestChatMessage(msg.data as ChatMessage);
            return;
          }

          if (msg.type === 'prediction_scored') {
            st.bumpPredictionVersion();
            st.pushNotification({
              kind: 'prediction',
              title: 'Over Scored',
              detail: 'Predictions for the completed over have been scored on the leaderboard.',
            });
            void queryClient.invalidateQueries({ queryKey: ['leaderboard', matchId] });
            void queryClient.invalidateQueries({ queryKey: ['predictions-me', matchId] });
            return;
          }

          if (msg.type === 'match_status') {
            void queryClient.invalidateQueries({ queryKey: ['match', matchId] });
            void queryClient.invalidateQueries({ queryKey: ['matches'] });
            return;
          }

          if (msg.type === 'replay_complete' && typeof msg.recoveredCount === 'number' && msg.recoveredCount > 0) {
            st.markRecovered(msg.recoveredCount);
            void queryClient.invalidateQueries({ queryKey: ['match', matchId] });
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onerror = () => {
        useMatchStore.getState().setConnectionState('reconnecting');
      };

      ws.onclose = () => {
        if (intentionalCloseRef.current) return;
        useMatchStore.getState().setConnectionState(navigator.onLine ? 'reconnecting' : 'offline');
        const delay = Math.min(1000 * Math.pow(1.6, retryAttemptRef.current), 10_000);
        retryAttemptRef.current += 1;
        retryTimerRef.current = window.setTimeout(connect, delay);
      };
    };

    const handleOnline = () => {
      if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
      retryAttemptRef.current = 0;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        connect();
      }
    };

    const handleOffline = () => {
      useMatchStore.getState().setConnectionState('offline');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    connect();

    return () => {
      intentionalCloseRef.current = true;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (retryTimerRef.current) window.clearTimeout(retryTimerRef.current);
      if (wsRef.current) {
        try {
          wsRef.current.close();
        } catch {
          // ignore
        }
      }
    };
  }, [matchId, queryClient]);
}
