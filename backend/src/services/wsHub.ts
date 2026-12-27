import type { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import { eventBus, type PubSubEvent } from '../lib/pubsub.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getBallsSince } from './matchService.js';

interface ManagedClient {
  ws: WebSocket;
  matchId: string;
  isAlive: boolean;
  replaying: boolean;
  lastSentSeq: number;
  buffer: PubSubEvent[];
  connectedAt: number;
  messageTimestamps: number[];
}

const MAX_BUFFER_SIZE = 256;
const MAX_BUFFERED_AMOUNT_BYTES = 1024 * 1024; // 1MB backpressure guard
const HEARTBEAT_INTERVAL_MS = 25_000;
const MATCH_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;
const MATCH_EXISTS_CACHE_TTL_MS = 15_000;
const MAX_CLIENT_MSGS_PER_WINDOW = 20;
const CLIENT_MSG_WINDOW_MS = 10_000;

const clientMessageSchema = z.object({
  type: z.enum(['ping', 'ack']),
  seq: z.number().int().nonnegative().optional(),
});

class WebSocketHub {
  private wss: WebSocketServer | null = null;
  private clients = new Set<ManagedClient>();
  private clientsByMatch = new Map<string, Set<ManagedClient>>();
  private validMatchCache = new Map<string, number>();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private unsubscribeBus: (() => void) | null = null;

  private async verifyMatchExists(matchId: string): Promise<boolean> {
    const cachedUntil = this.validMatchCache.get(matchId);
    if (cachedUntil && cachedUntil > Date.now()) {
      return true;
    }
    const exists = await prisma.match.findUnique({ where: { id: matchId }, select: { id: true } });
    if (!exists) {
      this.validMatchCache.delete(matchId);
      return false;
    }
    this.validMatchCache.set(matchId, Date.now() + MATCH_EXISTS_CACHE_TTL_MS);
    return true;
  }

  attach(server: HttpServer): void {
    this.wss = new WebSocketServer({
      server,
      path: '/ws',
      maxPayload: 16 * 1024,
      verifyClient: (info, callback) => {
        let url: URL;
        try {
          url = new URL(info.req.url ?? '/ws', 'http://localhost');
        } catch {
          callback(false, 400, 'Invalid connection URL');
          return;
        }

        const matchId = (url.searchParams.get('matchId') || 'demo').trim();
        if (!MATCH_ID_PATTERN.test(matchId)) {
          callback(false, 400, 'Invalid matchId');
          return;
        }

        // Reject cross-site browser WebSocket upgrades in production (CSWSH defense)
        const originHeader = info.req.headers.origin;
        if (env.NODE_ENV === 'production' && originHeader) {
          const allowed = env.CORS_ORIGIN.split(',')
            .map((o) => o.trim())
            .filter(Boolean);
          let sameHost = false;
          try {
            sameHost = new URL(originHeader).host === info.req.headers.host;
          } catch {
            sameHost = false;
          }
          if (!sameHost && !allowed.includes(originHeader)) {
            logger.warn('WS upgrade rejected due to disallowed origin', { origin: originHeader });
            callback(false, 403, 'Forbidden origin');
            return;
          }
        }

        this.verifyMatchExists(matchId)
          .then((exists) => {
            if (!exists) {
              callback(false, 404, 'Match not found');
              return;
            }
            callback(true);
          })
          .catch((err) => {
            logger.warn('WS match lookup failed', {
              matchId,
              err: err instanceof Error ? err.message : String(err),
            });
            callback(false, 503, 'Unable to validate match');
          });
      },
    });

    this.wss.on('connection', (ws, req) => {
      void this.handleConnection(ws, req.url ?? '/ws');
    });

    this.unsubscribeBus = eventBus.onEvent((event) => {
      this.broadcastEvent(event);
    });

    this.heartbeatTimer = setInterval(() => {
      for (const client of this.clients) {
        if (!client.isAlive) {
          this.cleanupClient(client);
          try {
            client.ws.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          this.cleanupClient(client);
        }
      }
    }, HEARTBEAT_INTERVAL_MS);

    logger.info('WebSocket hub attached at /ws');
  }

  getConnectedCount(matchId?: string): number {
    if (matchId) {
      return this.clientsByMatch.get(matchId)?.size ?? 0;
    }
    return this.clients.size;
  }

  getStats() {
    const byMatch: Record<string, number> = {};
    for (const [m, set] of this.clientsByMatch.entries()) {
      byMatch[m] = set.size;
    }
    return { totalConnected: this.clients.size, byMatch };
  }

  private async handleConnection(ws: WebSocket, rawUrl: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://localhost');
    } catch {
      ws.close(1008, 'Invalid connection URL');
      return;
    }

    const matchId = (url.searchParams.get('matchId') || 'demo').trim();
    const sinceParam = url.searchParams.get('since');
    let sinceSeq = 0;

    if (sinceParam !== null && sinceParam !== '') {
      const parsed = Number(sinceParam);
      if (!Number.isInteger(parsed) || parsed < 0) {
        ws.close(1008, 'Invalid since sequence number');
        return;
      }
      sinceSeq = parsed;
    }

    const client: ManagedClient = {
      ws,
      matchId,
      isAlive: true,
      replaying: true,
      lastSentSeq: sinceSeq,
      buffer: [],
      connectedAt: Date.now(),
      messageTimestamps: [],
    };

    // 1. Register immediately and buffer live events during DB replay so NO ball is ever lost.
    this.clients.add(client);
    let room = this.clientsByMatch.get(matchId);
    if (!room) {
      room = new Set();
      this.clientsByMatch.set(matchId, room);
    }
    room.add(client);

    ws.on('pong', () => {
      client.isAlive = true;
    });

    ws.on('message', (data) => {
      const now = Date.now();
      client.messageTimestamps = client.messageTimestamps.filter((t) => now - t < CLIENT_MSG_WINDOW_MS);
      if (client.messageTimestamps.length >= MAX_CLIENT_MSGS_PER_WINDOW) {
        this.sendSafe(client, { type: 'error', error: 'Rate limit exceeded' });
        return;
      }
      client.messageTimestamps.push(now);

      try {
        const parsed = clientMessageSchema.safeParse(JSON.parse(data.toString()));
        if (!parsed.success) {
          this.sendSafe(client, { type: 'error', error: 'Invalid message payload' });
          return;
        }
        if (parsed.data.type === 'ping') {
          this.sendSafe(client, { type: 'pong', ts: Date.now() });
        }
      } catch {
        this.sendSafe(client, { type: 'error', error: 'Malformed JSON message' });
      }
    });

    ws.on('close', () => {
      this.cleanupClient(client);
    });

    ws.on('error', (err) => {
      logger.debug('WS client error', { err: err.message });
      this.cleanupClient(client);
    });

    // Notify client about connection and online fan count
    this.sendSafe(client, {
      type: 'connected',
      matchId,
      since: sinceSeq,
      onlineCount: this.getConnectedCount(matchId),
    });

    this.broadcastPresence(matchId);

    // 2. Replay missed persisted balls in strictly ascending sequence order.
    try {
      const missedBalls = await getBallsSince(matchId, sinceSeq, 1000);
      if (ws.readyState !== WebSocket.OPEN) {
        this.cleanupClient(client);
        return;
      }

      for (const ball of missedBalls) {
        if (ball.seq <= client.lastSentSeq) continue;
        this.sendSafe(client, {
          type: 'ball',
          seq: ball.seq,
          matchId,
          data: ball,
        });
        client.lastSentSeq = ball.seq;
      }

      // 3. Flush buffered live events in ascending sequence order, deduplicating against replayed balls.
      const bufferedBalls = client.buffer
        .filter((e): e is Extract<PubSubEvent, { type: 'ball' }> => e.type === 'ball')
        .sort((a, b) => a.seq - b.seq);

      const otherBuffered = client.buffer.filter((e) => e.type !== 'ball');

      for (const evt of bufferedBalls) {
        if (evt.seq <= client.lastSentSeq) continue;
        this.sendSafe(client, evt);
        client.lastSentSeq = evt.seq;
      }

      for (const evt of otherBuffered) {
        this.sendSafe(client, evt);
      }

      client.buffer = [];
      client.replaying = false;

      if (missedBalls.length > 0 && sinceSeq > 0) {
        this.sendSafe(client, {
          type: 'replay_complete',
          matchId,
          recoveredCount: missedBalls.length,
          lastSeq: client.lastSentSeq,
        });
      }
    } catch (err) {
      logger.warn('WS replay failed', {
        matchId,
        sinceSeq,
        err: err instanceof Error ? err.message : String(err),
      });
      this.sendSafe(client, { type: 'error', error: 'Failed to replay missed deliveries' });
      client.replaying = false;
      client.buffer = [];
    }
  }

  private broadcastEvent(event: PubSubEvent): void {
    const room = this.clientsByMatch.get(event.matchId);
    if (!room || room.size === 0) return;

    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        this.cleanupClient(client);
        continue;
      }

      if (client.replaying) {
        if (client.buffer.length < MAX_BUFFER_SIZE) {
          client.buffer.push(event);
        }
        continue;
      }

      if (event.type === 'ball') {
        if (event.seq <= client.lastSentSeq) continue; // Deduplicate strictly
        this.sendSafe(client, event);
        client.lastSentSeq = event.seq;
      } else {
        this.sendSafe(client, event);
      }
    }
  }

  private broadcastPresence(matchId: string): void {
    const room = this.clientsByMatch.get(matchId);
    if (!room) return;
    const payload = JSON.stringify({
      type: 'presence',
      matchId,
      onlineCount: room.size,
    });
    for (const client of room) {
      if (client.ws.readyState === WebSocket.OPEN && client.ws.bufferedAmount < MAX_BUFFERED_AMOUNT_BYTES) {
        client.ws.send(payload);
      }
    }
  }

  private sendSafe(client: ManagedClient, payload: unknown): void {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    // Backpressure protection: drop/close chronically stalled clients so healthy fans are never delayed.
    if (client.ws.bufferedAmount > MAX_BUFFERED_AMOUNT_BYTES) {
      logger.warn('Closing slow WS client due to backpressure', { matchId: client.matchId });
      this.cleanupClient(client);
      try {
        client.ws.close(1013, 'Slow consumer backpressure');
      } catch {
        // ignore
      }
      return;
    }
    try {
      client.ws.send(JSON.stringify(payload));
    } catch {
      this.cleanupClient(client);
    }
  }

  private cleanupClient(client: ManagedClient): void {
    const wasPresent = this.clients.delete(client);
    if (!wasPresent) return;

    const room = this.clientsByMatch.get(client.matchId);
    if (room) {
      room.delete(client);
      if (room.size === 0) {
        this.clientsByMatch.delete(client.matchId);
      } else {
        this.broadcastPresence(client.matchId);
      }
    }
  }

  async close(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
    for (const client of this.clients) {
      try {
        client.ws.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.clientsByMatch.clear();
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
  }
}

export const wsHub = new WebSocketHub();
