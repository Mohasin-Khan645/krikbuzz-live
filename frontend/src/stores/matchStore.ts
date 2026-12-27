import { create } from 'zustand';
import type { AICommentary, BallEvent, ChatMessage } from '../types';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface LiveNotification {
  id: string;
  kind: 'wicket' | 'boundary' | 'recovery' | 'prediction';
  title: string;
  detail: string;
  ts: string;
  read: boolean;
}

interface MatchStoreState {
  matchId: string;
  connectionState: ConnectionState;
  lastSeq: number;
  onlineCount: number;
  recentBalls: BallEvent[];
  chatMessages: ChatMessage[];
  notifications: LiveNotification[];
  lastRecoveredCount: number;
  lastRecoveredAt: number | null;
  lastBallArrivedAt: number | null;
  scoreBumpKey: number;
  predictionVersion: number;
  lastError: string | null;

  setMatchId: (id: string) => void;
  setConnectionState: (state: ConnectionState) => void;
  setOnlineCount: (count: number) => void;
  hydrateBalls: (balls: BallEvent[], currentSeq: number) => void;
  ingestBall: (ball: BallEvent) => void;
  attachCommentary: (ballId: string, seq: number, commentary: AICommentary) => void;
  hydrateChat: (messages: ChatMessage[]) => void;
  ingestChatMessage: (message: ChatMessage) => void;
  pushNotification: (n: Omit<LiveNotification, 'id' | 'ts' | 'read'>) => void;
  markAllNotificationsRead: () => void;
  markRecovered: (count: number) => void;
  clearRecoveredBanner: () => void;
  bumpPredictionVersion: () => void;
  setLastError: (err: string | null) => void;
}

const MAX_RECENT_BALLS = 80;
const MAX_CHAT_MESSAGES = 120;
const MAX_NOTIFICATIONS = 25;

export const useMatchStore = create<MatchStoreState>((set) => ({
  matchId: 'demo',
  connectionState: 'connecting',
  lastSeq: 0,
  onlineCount: 0,
  recentBalls: [],
  chatMessages: [],
  notifications: [],
  lastRecoveredCount: 0,
  lastRecoveredAt: null,
  lastBallArrivedAt: null,
  scoreBumpKey: 0,
  predictionVersion: 0,
  lastError: null,

  setMatchId: (id) =>
    set((s) =>
      s.matchId === id
        ? s
        : {
            matchId: id,
            lastSeq: 0,
            recentBalls: [],
            chatMessages: [],
            notifications: [],
            lastRecoveredCount: 0,
            lastRecoveredAt: null,
          }
    ),

  setConnectionState: (connectionState) => set({ connectionState }),
  setOnlineCount: (onlineCount) => set({ onlineCount }),

  hydrateBalls: (balls, currentSeq) =>
    set((s) => {
      const merged = new Map<number, BallEvent>();
      for (const b of s.recentBalls) merged.set(b.seq, b);
      for (const b of balls) {
        const existing = merged.get(b.seq);
        merged.set(b.seq, existing ? { ...existing, ...b, aiCommentary: b.aiCommentary ?? existing.aiCommentary } : b);
      }
      const ordered = Array.from(merged.values())
        .sort((a, b) => b.seq - a.seq)
        .slice(0, MAX_RECENT_BALLS);
      const maxSeq = Math.max(s.lastSeq, currentSeq, ordered[0]?.seq ?? 0);
      return { recentBalls: ordered, lastSeq: maxSeq };
    }),

  ingestBall: (ball) =>
    set((s) => {
      if (ball.matchId !== s.matchId) return s;
      const exists = s.recentBalls.some((b) => b.seq === ball.seq);
      if (exists) return s;

      const updated = [ball, ...s.recentBalls]
        .sort((a, b) => b.seq - a.seq)
        .slice(0, MAX_RECENT_BALLS);

      let notifications = s.notifications;
      if (ball.isWicket) {
        notifications = [
          {
            id: `w-${ball.seq}`,
            kind: 'wicket' as const,
            title: `WICKET • ${ball.overLabel}`,
            detail: `${ball.dismissedBatter || ball.batterName} out (${ball.scoreAfter}/${ball.wicketsAfter})`,
            ts: ball.createdAt,
            read: false,
          },
          ...notifications,
        ].slice(0, MAX_NOTIFICATIONS);
      } else if (ball.isBoundary) {
        notifications = [
          {
            id: `b-${ball.seq}`,
            kind: 'boundary' as const,
            title: `${ball.runsOffBat === 6 ? 'SIX' : 'FOUR'} • ${ball.overLabel}`,
            detail: `${ball.batterName} off ${ball.bowlerName} (${ball.scoreAfter}/${ball.wicketsAfter})`,
            ts: ball.createdAt,
            read: false,
          },
          ...notifications,
        ].slice(0, MAX_NOTIFICATIONS);
      }

      return {
        recentBalls: updated,
        lastSeq: Math.max(s.lastSeq, ball.seq),
        lastBallArrivedAt: Date.now(),
        scoreBumpKey: s.scoreBumpKey + 1,
        notifications,
      };
    }),

  attachCommentary: (ballId, seq, commentary) =>
    set((s) => ({
      recentBalls: s.recentBalls.map((b) =>
        b.id === ballId || b.seq === seq ? { ...b, aiCommentary: commentary } : b
      ),
    })),

  hydrateChat: (messages) =>
    set((s) => {
      const byId = new Map<string, ChatMessage>();
      for (const m of messages) byId.set(m.id, m);
      for (const m of s.chatMessages) byId.set(m.id, m);
      const ordered = Array.from(byId.values())
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
        .slice(-MAX_CHAT_MESSAGES);
      return { chatMessages: ordered };
    }),

  ingestChatMessage: (message) =>
    set((s) => {
      if (message.matchId !== s.matchId) return s;
      if (s.chatMessages.some((m) => m.id === message.id)) return s;
      return {
        chatMessages: [...s.chatMessages, message].slice(-MAX_CHAT_MESSAGES),
      };
    }),

  pushNotification: (n) =>
    set((s) => ({
      notifications: [
        {
          ...n,
          id: `${n.kind}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          ts: new Date().toISOString(),
          read: false,
        },
        ...s.notifications,
      ].slice(0, MAX_NOTIFICATIONS),
    })),

  markAllNotificationsRead: () =>
    set((s) => ({
      notifications: s.notifications.map((n) => (n.read ? n : { ...n, read: true })),
    })),

  markRecovered: (count) =>
    set((s) => ({
      lastRecoveredCount: count,
      lastRecoveredAt: Date.now(),
      notifications: [
        {
          id: `rec-${Date.now()}`,
          kind: 'recovery' as const,
          title: 'Stream Recovered',
          detail: `Replayed ${count} missed ball${count === 1 ? '' : 's'} with zero sequence gaps.`,
          ts: new Date().toISOString(),
          read: false,
        },
        ...s.notifications,
      ].slice(0, MAX_NOTIFICATIONS),
    })),

  clearRecoveredBanner: () => set({ lastRecoveredCount: 0, lastRecoveredAt: null }),

  bumpPredictionVersion: () => set((s) => ({ predictionVersion: s.predictionVersion + 1 })),
  setLastError: (lastError) => set({ lastError }),
}));
