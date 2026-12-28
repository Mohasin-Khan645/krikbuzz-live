import { z } from 'zod';

/**
 * Exact WebSocket wire contract preserved from backend/src/services/wsHub.ts
 * and frontend/src/lib/wsClient.ts.
 */
export const WS_MAX_PAYLOAD_BYTES = 16 * 1024;
export const WS_MAX_CLIENT_MSGS_PER_WINDOW = 20;
export const WS_CLIENT_MSG_WINDOW_MS = 10_000;
export const WS_MAX_CONNECTIONS_PER_ROOM = 500;
export const MATCH_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

export const wsClientMessageSchema = z.object({
  type: z.enum(['ping', 'ack']),
  seq: z.number().int().nonnegative().optional(),
});

export type WsClientMessage = z.infer<typeof wsClientMessageSchema>;

export type WsServerEvent =
  | {
      type: 'connected';
      matchId: string;
      since: number;
      onlineCount: number;
    }
  | {
      type: 'presence';
      matchId: string;
      onlineCount: number;
    }
  | {
      type: 'ball';
      seq: number;
      matchId: string;
      data: Record<string, unknown>;
    }
  | {
      type: 'commentary';
      matchId: string;
      ballId: string;
      seq: number;
      data: Record<string, unknown>;
    }
  | {
      type: 'chat';
      matchId: string;
      data: Record<string, unknown>;
    }
  | {
      type: 'prediction_scored';
      matchId: string;
      innings: number;
      over: number;
      data: Record<string, unknown>;
    }
  | {
      type: 'match_status';
      matchId: string;
      data: Record<string, unknown>;
    }
  | {
      type: 'replay_complete';
      matchId: string;
      recoveredCount: number;
      lastSeq: number;
    }
  | {
      type: 'pong';
      ts: number;
    }
  | {
      type: 'error';
      error: string;
    };

export interface WsSocketAttachment {
  matchId: string;
  lastSentSeq: number;
  connectedAt: number;
  userId?: string;
  role?: 'fan' | 'admin';
  messageTimestamps: number[];
}

export type AiRequestCategory = 'ask_ai' | 'ask_match' | 'commentary' | 'moderation' | 'background';
export type SearchGroundingStatus = 'available' | 'quota_exhausted' | 'disabled' | 'unknown';
