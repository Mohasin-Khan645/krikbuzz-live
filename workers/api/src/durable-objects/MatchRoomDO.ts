import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types/env.js';
import {
  WS_CLIENT_MSG_WINDOW_MS,
  WS_MAX_CLIENT_MSGS_PER_WINDOW,
  WS_MAX_CONNECTIONS_PER_ROOM,
  WS_MAX_PAYLOAD_BYTES,
  wsClientMessageSchema,
  type WsServerEvent,
  type WsSocketAttachment,
} from '../types/realtime.js';
import { isValidMatchId } from '../utils/wsSecurity.js';

const MAX_JOURNAL_EVENTS = 500;
const MAX_REPLAY_BATCH = 1000;
const STALE_PENDING_MS = 15_000;
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000; // 24h
const RECONCILE_ALARM_MS = 15_000;
const MAX_BUFFERED_DELIVERY_BATCH = 256;

interface D1BallJoinRow {
  id: string;
  match_id: string;
  innings_number: number;
  seq: number;
  over_number: number;
  ball_in_over: number;
  is_legal: number;
  batter_name: string;
  non_striker_name: string;
  bowler_name: string;
  runs_off_bat: number;
  extra_runs: number;
  extra_type: string;
  total_runs: number;
  is_boundary: number;
  is_wicket: number;
  wicket_type: string | null;
  dismissed_batter: string | null;
  score_after: number;
  wickets_after: number;
  legal_balls_after: number;
  short_commentary: string;
  created_at: string;
  ai_text: string | null;
  ai_status: string | null;
  ai_provider: string | null;
  ai_error: string | null;
}

function formatOvers(legalBalls: number): string {
  const safeBalls = Math.max(0, Math.floor(legalBalls));
  return `${Math.floor(safeBalls / 6)}.${safeBalls % 6}`;
}

function ballChipLabel(row: {
  runs_off_bat: number;
  extra_runs: number;
  extra_type: string;
  is_wicket: number;
  total_runs: number;
}): string {
  if (row.is_wicket === 1) {
    if (row.extra_type === 'noball') return 'NB+W';
    if (row.extra_type === 'wide') return 'Wd+W';
    return 'W';
  }
  if (row.extra_type === 'wide') return row.total_runs > 1 ? `${row.total_runs}Wd` : 'Wd';
  if (row.extra_type === 'noball') return row.runs_off_bat > 0 ? `${row.total_runs}Nb` : 'Nb';
  if (row.extra_type === 'bye') return `${row.extra_runs}B`;
  if (row.extra_type === 'legbye') return `${row.extra_runs}Lb`;
  return String(row.runs_off_bat);
}

function serializeD1Ball(row: D1BallJoinRow): Record<string, unknown> {
  return {
    id: row.id,
    matchId: row.match_id,
    inningsNumber: row.innings_number,
    seq: row.seq,
    overNumber: row.over_number,
    ballInOver: row.ball_in_over,
    overLabel: `${row.over_number - 1}.${row.ball_in_over}`,
    oversAfter: formatOvers(row.legal_balls_after),
    isLegal: row.is_legal === 1,
    batterName: row.batter_name,
    nonStrikerName: row.non_striker_name,
    bowlerName: row.bowler_name,
    runsOffBat: row.runs_off_bat,
    extraRuns: row.extra_runs,
    extraType: row.extra_type,
    totalRuns: row.total_runs,
    isBoundary: row.is_boundary === 1,
    isWicket: row.is_wicket === 1,
    wicketType: row.wicket_type,
    dismissedBatter: row.dismissed_batter,
    scoreAfter: row.score_after,
    wicketsAfter: row.wickets_after,
    legalBallsAfter: row.legal_balls_after,
    chipLabel: ballChipLabel(row),
    shortCommentary: row.short_commentary,
    aiCommentary: row.ai_text !== null
      ? {
          text: row.ai_text,
          status: row.ai_status ?? 'pending',
          provider: row.ai_provider ?? 'gemini',
          error: row.ai_error,
        }
      : null,
    createdAt: row.created_at,
  };
}

function byteLength(message: string | ArrayBuffer): number {
  if (typeof message === 'string') {
    return new TextEncoder().encode(message).byteLength;
  }
  return message.byteLength;
}

/**
 * MatchRoomDO — Single-match, SQLite-backed Durable Object using the
 * Cloudflare WebSocket Hibernation API.
 *
 * Responsibilities:
 *  1. Preserves exact `/ws?matchId=<id>&since=<SEQ>` wire protocol.
 *  2. Isolates one match room per deterministic DO ID (`idFromName(matchId)`).
 *  3. Persists per-socket state (`lastSentSeq`, rate-limit timestamps, auth metadata)
 *     in `serializeAttachment()` so sockets survive DO hibernation & eviction.
 *  4. Maintains a bounded SQLite journal of committed ball events (last 500) with
 *     automatic D1 fallback replay for older/missing sequences or post-restart gaps.
 *  5. Implements two-phase sequence allocation (`allocate` -> D1 batch write -> `commit`
 *     or `rollback`) with idempotency keys and `alarm()`-driven crash reconciliation.
 */
export class MatchRoomDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private d1Hydrated = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;

    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS room_events (
          seq INTEGER PRIMARY KEY,
          event_type TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS room_idempotency (
          idempotency_key TEXT PRIMARY KEY,
          seq INTEGER NOT NULL UNIQUE,
          committed INTEGER NOT NULL DEFAULT 0,
          payload TEXT,
          created_at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_room_idem_pending ON room_idempotency(committed, created_at_ms);

        CREATE TABLE IF NOT EXISTS room_nonball_events (
          event_id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    });
  }

  private getMeta(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>(
      `SELECT value FROM room_meta WHERE key = ? LIMIT 1`,
      key
    ).toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      `INSERT INTO room_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key,
      value
    );
  }

  private getNumMeta(key: string): number {
    const raw = this.getMeta(key);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  }

  private assertOrBindMatchId(matchId: string): boolean {
    const existing = this.getMeta('match_id');
    if (existing && existing !== matchId) {
      return false;
    }
    if (!existing) {
      this.setMeta('match_id', matchId);
    }
    return true;
  }

  private getActiveSockets(exclude?: WebSocket): WebSocket[] {
    return this.ctx.getWebSockets().filter((ws) => {
      if (exclude && ws === exclude) return false;
      // readyState === 1 (OPEN) in workerd; guard defensively
      return ws.readyState === WebSocket.OPEN;
    });
  }

  private readAttachment(ws: WebSocket): WsSocketAttachment {
    const raw = ws.deserializeAttachment() as WsSocketAttachment | null;
    if (raw && typeof raw.matchId === 'string') {
      return {
        matchId: raw.matchId,
        lastSentSeq: Number.isInteger(raw.lastSentSeq) && raw.lastSentSeq >= 0 ? raw.lastSentSeq : 0,
        connectedAt: typeof raw.connectedAt === 'number' ? raw.connectedAt : Date.now(),
        userId: raw.userId,
        role: raw.role,
        messageTimestamps: Array.isArray(raw.messageTimestamps) ? raw.messageTimestamps : [],
      };
    }
    return {
      matchId: this.getMeta('match_id') ?? '',
      lastSentSeq: 0,
      connectedAt: Date.now(),
      messageTimestamps: [],
    };
  }

  private sendJson(ws: WebSocket, event: WsServerEvent): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(event));
      return true;
    } catch {
      try {
        ws.close(1011, 'Send failed');
      } catch {
        // ignore
      }
      return false;
    }
  }

  private broadcastPresence(matchId: string, exclude?: WebSocket): void {
    const sockets = this.getActiveSockets(exclude);
    const payload = JSON.stringify({
      type: 'presence',
      matchId,
      onlineCount: sockets.length,
    } satisfies WsServerEvent);
    for (const ws of sockets) {
      try {
        ws.send(payload);
      } catch {
        // ignore broken socket; close handler will clean up
      }
    }
  }

  private async ensureHydratedFromD1(matchId: string): Promise<void> {
    if (this.d1Hydrated) return;
    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.d1Hydrated) return;
      const localLast = this.getNumMeta('last_seq');
      const localHigh = this.getNumMeta('high_water_seq');
      const row = await this.env.DB.prepare(
        `SELECT MAX(seq) AS max_seq FROM balls WHERE match_id = ?`
      )
        .bind(matchId)
        .first<{ max_seq: number | null }>();
      const d1Max = Number(row?.max_seq ?? 0);
      if (d1Max > localLast) {
        this.setMeta('last_seq', String(d1Max));
      }
      if (Math.max(d1Max, localLast) > localHigh) {
        this.setMeta('high_water_seq', String(Math.max(d1Max, localLast)));
      }
      this.d1Hydrated = true;
    });
  }

  private async fetchBallsFromD1(
    matchId: string,
    sinceSeq: number,
    limit = MAX_REPLAY_BATCH
  ): Promise<Array<{ seq: number; data: Record<string, unknown> }>> {
    const safeLimit = Math.min(Math.max(1, limit), MAX_REPLAY_BATCH);
    const result = await this.env.DB.prepare(
      `SELECT
         b.id, b.match_id, b.innings_number, b.seq, b.over_number, b.ball_in_over,
         b.is_legal, b.batter_name, b.non_striker_name, b.bowler_name,
         b.runs_off_bat, b.extra_runs, b.extra_type, b.total_runs,
         b.is_boundary, b.is_wicket, b.wicket_type, b.dismissed_batter,
         b.score_after, b.wickets_after, b.legal_balls_after,
         b.short_commentary, b.created_at,
         ac.text AS ai_text, ac.status AS ai_status, ac.provider AS ai_provider, ac.error AS ai_error
       FROM balls b
       LEFT JOIN ai_commentaries ac ON ac.ball_id = b.id
       WHERE b.match_id = ? AND b.seq > ?
       ORDER BY b.seq ASC
       LIMIT ?`
    )
      .bind(matchId, sinceSeq, safeLimit)
      .all<D1BallJoinRow>();

    return (result.results ?? []).map((row) => ({
      seq: row.seq,
      data: serializeD1Ball(row),
    }));
  }

  private getJournalStats(): { count: number; minSeq: number | null; maxSeq: number | null } {
    const row = this.sql.exec<{ cnt: number; min_seq: number | null; max_seq: number | null }>(
      `SELECT COUNT(*) AS cnt, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM room_events`
    ).one();
    return {
      count: Number(row.cnt ?? 0),
      minSeq: row.min_seq !== null ? Number(row.min_seq) : null,
      maxSeq: row.max_seq !== null ? Number(row.max_seq) : null,
    };
  }

  private upsertJournalBall(seq: number, event: Extract<WsServerEvent, { type: 'ball' }>): void {
    this.sql.exec(
      `INSERT INTO room_events (seq, event_type, payload, created_at)
       VALUES (?, 'ball', ?, ?)
       ON CONFLICT(seq) DO NOTHING`,
      seq,
      JSON.stringify(event),
      new Date().toISOString()
    );
    // Prune journal keeping last MAX_JOURNAL_EVENTS entries
    const count = Number(this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM room_events`).one().cnt);
    if (count > MAX_JOURNAL_EVENTS) {
      this.sql.exec(
        `DELETE FROM room_events WHERE seq NOT IN (
           SELECT seq FROM room_events ORDER BY seq DESC LIMIT ?
         )`,
        MAX_JOURNAL_EVENTS
      );
    }
  }

  private broadcastBall(matchId: string, seq: number, event: Extract<WsServerEvent, { type: 'ball' }>): number {
    const serialized = JSON.stringify(event);
    let delivered = 0;
    for (const ws of this.getActiveSockets()) {
      const att = this.readAttachment(ws);
      if (att.matchId && att.matchId !== matchId) continue;
      if (seq <= att.lastSentSeq) continue; // Strict monotonic dedup
      try {
        ws.send(serialized);
        att.lastSentSeq = seq;
        ws.serializeAttachment(att);
        delivered += 1;
      } catch {
        try {
          ws.close(1011, 'Send failed');
        } catch {
          // ignore
        }
      }
    }
    return delivered;
  }

  private appendNonBallJournal(event: WsServerEvent): number {
    this.sql.exec(
      `INSERT INTO room_nonball_events (event_type, payload, created_at) VALUES (?, ?, ?)`,
      event.type,
      JSON.stringify(event),
      new Date().toISOString()
    );
    const id = Number(
      this.sql.exec<{ id: number }>(`SELECT last_insert_rowid() AS id`).one().id
    );
    const count = Number(
      this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM room_nonball_events`).one().cnt
    );
    if (count > 200) {
      this.sql.exec(
        `DELETE FROM room_nonball_events WHERE event_id NOT IN (
           SELECT event_id FROM room_nonball_events ORDER BY event_id DESC LIMIT 200
         )`
      );
    }
    return id;
  }

  private getLatestNonBallEventId(): number {
    const row = this.sql.exec<{ m: number | null }>(
      `SELECT MAX(event_id) AS m FROM room_nonball_events`
    ).one();
    return Number(row.m ?? 0);
  }

  private broadcastNonBall(matchId: string, event: WsServerEvent): number {
    const serialized = JSON.stringify(event);
    let delivered = 0;
    for (const ws of this.getActiveSockets()) {
      const att = this.readAttachment(ws);
      if (att.matchId && att.matchId !== matchId) continue;
      try {
        ws.send(serialized);
        delivered += 1;
      } catch {
        try {
          ws.close(1011, 'Send failed');
        } catch {
          // ignore
        }
      }
    }
    return delivered;
  }

  private async ensureReconcileAlarm(delayMs = RECONCILE_ALARM_MS): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    const target = Date.now() + delayMs;
    if (!existing || existing > target) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  // ------------------------------------------------------------
  // WebSocket Upgrade Handler (Hibernation API)
  // ------------------------------------------------------------
  private async handleWebSocketUpgrade(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get('upgrade');
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'Expected WebSocket upgrade' }, { status: 426 });
    }

    const url = new URL(request.url);
    const matchId = (
      request.headers.get('x-verified-match-id') ||
      url.searchParams.get('matchId') ||
      ''
    ).trim();

    if (!matchId || !isValidMatchId(matchId)) {
      return Response.json({ error: 'Invalid matchId' }, { status: 400 });
    }

    if (!this.assertOrBindMatchId(matchId)) {
      return Response.json({ error: 'MatchRoomDO matchId mismatch' }, { status: 400 });
    }

    const sinceRaw = url.searchParams.get('since');
    let sinceSeq = 0;
    if (sinceRaw !== null && sinceRaw !== '') {
      const parsed = Number(sinceRaw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return Response.json({ error: 'Invalid since sequence number' }, { status: 400 });
      }
      sinceSeq = parsed;
    }

    if (this.getActiveSockets().length >= WS_MAX_CONNECTIONS_PER_ROOM) {
      return Response.json({ error: 'Match room at connection capacity' }, { status: 503 });
    }

    const userId = request.headers.get('x-verified-user-id') || undefined;
    const rawRole = request.headers.get('x-verified-role');
    const role = rawRole === 'admin' ? 'admin' : rawRole === 'fan' ? 'fan' : undefined;

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, [matchId]);
    const attachment: WsSocketAttachment = {
      matchId,
      lastSentSeq: sinceSeq,
      connectedAt: Date.now(),
      userId,
      role,
      messageTimestamps: [],
    };
    server.serializeAttachment(attachment);

    // Send connected greeting + updated presence count
    const onlineCount = this.getActiveSockets().length;
    this.sendJson(server, {
      type: 'connected',
      matchId,
      since: sinceSeq,
      onlineCount,
    });
    this.broadcastPresence(matchId);

    // Replay missed deliveries without gaps
    await this.replayForSocket(server, matchId, sinceSeq);

    // Optional durable non-ball event replay when caller passes ?sinceEventId=<N>
    // (chat, commentary, prediction_scored, match_status)
    const sinceEventRaw = url.searchParams.get('sinceEventId');
    if (sinceEventRaw !== null && sinceEventRaw !== '') {
      const parsedEventId = Number(sinceEventRaw);
      if (Number.isInteger(parsedEventId) && parsedEventId >= 0) {
        const missedNonBall = this.sql.exec<{ event_id: number; payload: string }>(
          `SELECT event_id, payload FROM room_nonball_events WHERE event_id > ? ORDER BY event_id ASC LIMIT 200`,
          parsedEventId
        ).toArray();
        for (const row of missedNonBall) {
          if (server.readyState !== WebSocket.OPEN) break;
          try {
            server.send(row.payload);
          } catch {
            break;
          }
        }
      }
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private async replayForSocket(ws: WebSocket, matchId: string, sinceSeq: number): Promise<void> {
    try {
      const journal = this.getJournalStats();
      const lastKnownSeq = this.getNumMeta('last_seq');
      const eventsToSend: Array<Extract<WsServerEvent, { type: 'ball' }>> = [];

      // Fast path: journal covers the requested range without gaps
      const journalCoversSince =
        journal.count > 0 &&
        journal.minSeq !== null &&
        journal.maxSeq !== null &&
        sinceSeq >= journal.minSeq - 1 &&
        journal.maxSeq >= lastKnownSeq;

      if (journalCoversSince) {
        const rows = this.sql.exec<{ seq: number; payload: string }>(
          `SELECT seq, payload FROM room_events WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
          sinceSeq,
          MAX_REPLAY_BATCH
        ).toArray();

        // Verify no internal sequence gap inside journal rows
        let expected = sinceSeq + 1;
        let hasGap = false;
        for (const r of rows) {
          if (r.seq > expected) {
            hasGap = true;
            break;
          }
          expected = r.seq + 1;
        }

        if (!hasGap) {
          for (const r of rows) {
            const parsed = JSON.parse(r.payload) as Extract<WsServerEvent, { type: 'ball' }>;
            eventsToSend.push(parsed);
          }
        } else {
          // Fall back to D1 to bridge any missing seq gap
          const d1Balls = await this.fetchBallsFromD1(matchId, sinceSeq, MAX_REPLAY_BATCH);
          for (const b of d1Balls) {
            const evt: Extract<WsServerEvent, { type: 'ball' }> = {
              type: 'ball',
              seq: b.seq,
              matchId,
              data: b.data,
            };
            this.upsertJournalBall(b.seq, evt);
            eventsToSend.push(evt);
          }
        }
      } else {
        // Cold DO / evicted journal / older sinceSeq: load strictly ascending from D1
        const d1Balls = await this.fetchBallsFromD1(matchId, sinceSeq, MAX_REPLAY_BATCH);
        for (const b of d1Balls) {
          const evt: Extract<WsServerEvent, { type: 'ball' }> = {
            type: 'ball',
            seq: b.seq,
            matchId,
            data: b.data,
          };
          this.upsertJournalBall(b.seq, evt);
          eventsToSend.push(evt);
        }
        if (d1Balls.length > 0) {
          const maxD1Seq = d1Balls[d1Balls.length - 1].seq;
          if (maxD1Seq > this.getNumMeta('last_seq')) {
            this.setMeta('last_seq', String(maxD1Seq));
          }
          if (maxD1Seq > this.getNumMeta('high_water_seq')) {
            this.setMeta('high_water_seq', String(maxD1Seq));
          }
        }
      }

      if (ws.readyState !== WebSocket.OPEN) return;

      // Re-read attachment after any D1 await to deduplicate against concurrent live broadcasts
      const att = this.readAttachment(ws);
      let recoveredCount = 0;

      for (const evt of eventsToSend) {
        if (evt.seq <= att.lastSentSeq) continue;
        if (ws.readyState !== WebSocket.OPEN) break;
        if (this.sendJson(ws, evt)) {
          att.lastSentSeq = evt.seq;
          recoveredCount += 1;
        }
      }
      ws.serializeAttachment(att);

      if (recoveredCount > 0 && sinceSeq > 0) {
        this.sendJson(ws, {
          type: 'replay_complete',
          matchId,
          recoveredCount,
          lastSeq: att.lastSentSeq,
        });
      }
    } catch {
      this.sendJson(ws, { type: 'error', error: 'Failed to replay missed deliveries' });
    }
  }

  // ------------------------------------------------------------
  // Cloudflare WebSocket Hibernation API Callbacks
  // ------------------------------------------------------------
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (byteLength(message) > WS_MAX_PAYLOAD_BYTES) {
      this.sendJson(ws, { type: 'error', error: 'Payload too large' });
      return;
    }

    const now = Date.now();
    const att = this.readAttachment(ws);
    const recent = att.messageTimestamps.filter((ts) => now - ts < WS_CLIENT_MSG_WINDOW_MS);

    if (recent.length >= WS_MAX_CLIENT_MSGS_PER_WINDOW) {
      att.messageTimestamps = recent;
      ws.serializeAttachment(att);
      this.sendJson(ws, { type: 'error', error: 'Rate limit exceeded' });
      return;
    }
    recent.push(now);
    att.messageTimestamps = recent;
    ws.serializeAttachment(att);

    let text: string;
    try {
      text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    } catch {
      this.sendJson(ws, { type: 'error', error: 'Malformed message encoding' });
      return;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(text);
    } catch {
      this.sendJson(ws, { type: 'error', error: 'Malformed JSON message' });
      return;
    }

    const parsed = wsClientMessageSchema.safeParse(rawJson);
    if (!parsed.success) {
      this.sendJson(ws, { type: 'error', error: 'Invalid message payload' });
      return;
    }

    if (parsed.data.type === 'ping') {
      this.sendJson(ws, { type: 'pong', ts: now });
    }
    // `ack` is accepted per protocol contract without allowing the client to skip unsent server balls.
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    const att = this.readAttachment(ws);
    try {
      const safeCode = code === 1005 || code === 1006 || code === 1015 ? 1000 : code;
      ws.close(safeCode, reason || 'Normal closure');
    } catch {
      // socket already closed
    }
    if (att.matchId) {
      this.broadcastPresence(att.matchId, ws);
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    const att = this.readAttachment(ws);
    if (att.matchId) {
      this.broadcastPresence(att.matchId, ws);
    }
  }

  // ------------------------------------------------------------
  // Two-Phase D1 <-> DO Sequence Allocation & Delivery Broadcast
  // ------------------------------------------------------------
  private async handleAllocate(body: {
    matchId: string;
    idempotencyKey?: string;
    d1MaxSeq?: number;
  }): Promise<Response> {
    const { matchId, idempotencyKey, d1MaxSeq } = body;
    if (!matchId || !isValidMatchId(matchId)) {
      return Response.json({ error: 'Invalid matchId' }, { status: 400 });
    }
    if (!this.assertOrBindMatchId(matchId)) {
      return Response.json({ error: 'MatchRoomDO matchId mismatch' }, { status: 400 });
    }

    await this.ensureHydratedFromD1(matchId);

    const key = idempotencyKey?.trim() || `auto-${crypto.randomUUID()}`;
    const existing = this.sql.exec<{ seq: number; committed: number; payload: string | null }>(
      `SELECT seq, committed, payload FROM room_idempotency WHERE idempotency_key = ? LIMIT 1`,
      key
    ).toArray();

    if (existing.length > 0) {
      const row = existing[0];
      if (row.committed === 1) {
        return Response.json({
          status: 'duplicate',
          seq: row.seq,
          idempotencyKey: key,
          committed: true,
          payload: row.payload ? JSON.parse(row.payload) : null,
        });
      }
      return Response.json({
        status: 'pending',
        seq: row.seq,
        idempotencyKey: key,
        committed: false,
      });
    }

    const localLast = this.getNumMeta('last_seq');
    const localHigh = this.getNumMeta('high_water_seq');
    const providedD1 = typeof d1MaxSeq === 'number' && Number.isInteger(d1MaxSeq) && d1MaxSeq >= 0 ? d1MaxSeq : 0;
    const nextSeq = Math.max(localLast, localHigh, providedD1) + 1;

    this.sql.exec(
      `INSERT INTO room_idempotency (idempotency_key, seq, committed, payload, created_at_ms)
       VALUES (?, ?, 0, NULL, ?)`,
      key,
      nextSeq,
      Date.now()
    );
    this.setMeta('high_water_seq', String(nextSeq));
    await this.ensureReconcileAlarm(RECONCILE_ALARM_MS);

    return Response.json({
      status: 'allocated',
      seq: nextSeq,
      idempotencyKey: key,
      committed: false,
    });
  }

  private async handleCommit(body: {
    matchId: string;
    seq: number;
    idempotencyKey?: string;
    ballData: Record<string, unknown>;
  }): Promise<Response> {
    const { matchId, seq, idempotencyKey, ballData } = body;
    if (!matchId || !isValidMatchId(matchId)) {
      return Response.json({ error: 'Invalid matchId' }, { status: 400 });
    }
    if (!this.assertOrBindMatchId(matchId)) {
      return Response.json({ error: 'MatchRoomDO matchId mismatch' }, { status: 400 });
    }
    if (!Number.isInteger(seq) || seq <= 0) {
      return Response.json({ error: 'Invalid seq' }, { status: 400 });
    }

    const event: Extract<WsServerEvent, { type: 'ball' }> = {
      type: 'ball',
      seq,
      matchId,
      data: ballData,
    };
    const eventJson = JSON.stringify(event);

    // Duplicate check via idempotency table OR existing journal seq
    if (idempotencyKey) {
      const idem = this.sql.exec<{ committed: number }>(
        `SELECT committed FROM room_idempotency WHERE idempotency_key = ? LIMIT 1`,
        idempotencyKey
      ).toArray();
      if (idem.length > 0 && idem[0].committed === 1) {
        return Response.json({ ok: true, seq, duplicate: true, deliveredCount: 0 });
      }
    }

    const existingEvent = this.sql.exec<{ seq: number }>(
      `SELECT seq FROM room_events WHERE seq = ? LIMIT 1`,
      seq
    ).toArray();
    if (existingEvent.length > 0) {
      if (idempotencyKey) {
        this.sql.exec(
          `INSERT INTO room_idempotency (idempotency_key, seq, committed, payload, created_at_ms)
           VALUES (?, ?, 1, ?, ?)
           ON CONFLICT(idempotency_key) DO UPDATE SET committed = 1, payload = excluded.payload`,
          idempotencyKey,
          seq,
          eventJson,
          Date.now()
        );
      }
      return Response.json({ ok: true, seq, duplicate: true, deliveredCount: 0 });
    }

    this.upsertJournalBall(seq, event);

    if (idempotencyKey) {
      this.sql.exec(
        `INSERT INTO room_idempotency (idempotency_key, seq, committed, payload, created_at_ms)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT(idempotency_key) DO UPDATE SET committed = 1, payload = excluded.payload`,
        idempotencyKey,
        seq,
        eventJson,
        Date.now()
      );
    }

    if (seq > this.getNumMeta('last_seq')) {
      this.setMeta('last_seq', String(seq));
    }
    if (seq > this.getNumMeta('high_water_seq')) {
      this.setMeta('high_water_seq', String(seq));
    }

    const deliveredCount = this.broadcastBall(matchId, seq, event);
    return Response.json({ ok: true, seq, duplicate: false, deliveredCount });
  }

  private handleRollback(body: { seq: number; idempotencyKey?: string }): Response {
    const { seq, idempotencyKey } = body;
    if (!Number.isInteger(seq) || seq <= 0) {
      return Response.json({ error: 'Invalid seq' }, { status: 400 });
    }

    const row = idempotencyKey
      ? this.sql.exec<{ seq: number; committed: number }>(
          `SELECT seq, committed FROM room_idempotency WHERE idempotency_key = ? LIMIT 1`,
          idempotencyKey
        ).toArray()
      : this.sql.exec<{ seq: number; committed: number }>(
          `SELECT seq, committed FROM room_idempotency WHERE seq = ? LIMIT 1`,
          seq
        ).toArray();

    if (row.length === 0) {
      return Response.json({ ok: true, rolledBack: false });
    }
    if (row[0].committed === 1) {
      // Never roll back an already committed delivery!
      return Response.json({ ok: true, rolledBack: false, alreadyCommitted: true });
    }

    if (idempotencyKey) {
      this.sql.exec(
        `DELETE FROM room_idempotency WHERE idempotency_key = ? AND committed = 0`,
        idempotencyKey
      );
    } else {
      this.sql.exec(
        `DELETE FROM room_idempotency WHERE seq = ? AND committed = 0`,
        seq
      );
    }

    // Safely step back high_water_seq if no higher committed/pending seq exists
    const maxPending = Number(
      this.sql.exec<{ m: number | null }>(`SELECT MAX(seq) AS m FROM room_idempotency`).one().m ?? 0
    );
    const lastCommitted = this.getNumMeta('last_seq');
    const safeHigh = Math.max(lastCommitted, maxPending);
    this.setMeta('high_water_seq', String(safeHigh));

    return Response.json({ ok: true, rolledBack: true, highWaterSeq: safeHigh });
  }

  private async handleBroadcast(body: { event: WsServerEvent }): Promise<Response> {
    const event = body.event;
    if (!event || typeof event.type !== 'string') {
      return Response.json({ error: 'Invalid event payload' }, { status: 400 });
    }
    if ('matchId' in event) {
      if (!isValidMatchId(event.matchId)) {
        return Response.json({ error: 'Invalid event matchId' }, { status: 400 });
      }
      if (!this.assertOrBindMatchId(event.matchId)) {
        // Prevent cross-match event leakage!
        return Response.json({ error: 'Cross-match event rejected' }, { status: 400 });
      }
    }

    if (event.type === 'ball') {
      // Idempotent duplicate protection even on direct /broadcast
      const existing = this.sql.exec<{ seq: number }>(
        `SELECT seq FROM room_events WHERE seq = ? LIMIT 1`,
        event.seq
      ).toArray();
      if (existing.length > 0) {
        return Response.json({ ok: true, duplicate: true, deliveredCount: 0 });
      }
      this.upsertJournalBall(event.seq, event);
      if (event.seq > this.getNumMeta('last_seq')) {
        this.setMeta('last_seq', String(event.seq));
      }
      if (event.seq > this.getNumMeta('high_water_seq')) {
        this.setMeta('high_water_seq', String(event.seq));
      }
      const deliveredCount = this.broadcastBall(event.matchId, event.seq, event);
      return Response.json({ ok: true, duplicate: false, deliveredCount });
    }

    const matchId = 'matchId' in event ? event.matchId : this.getMeta('match_id') ?? '';
    const durableTypes = new Set(['commentary', 'chat', 'prediction_scored', 'match_status']);
    const eventId = durableTypes.has(event.type) ? this.appendNonBallJournal(event) : null;
    const deliveredCount = this.broadcastNonBall(matchId, event);
    return Response.json({ ok: true, deliveredCount, eventId });
  }

  private async reconcilePendingWithD1(forceStaleCleanup = false): Promise<{
    promoted: number[];
    cleared: number[];
    remainingPending: number;
  }> {
    const matchId = this.getMeta('match_id');
    if (!matchId) {
      return { promoted: [], cleared: [], remainingPending: 0 };
    }

    const now = Date.now();
    const pendingRows = this.sql.exec<{
      idempotency_key: string;
      seq: number;
      created_at_ms: number;
    }>(
      `SELECT idempotency_key, seq, created_at_ms
       FROM room_idempotency
       WHERE committed = 0
       ORDER BY seq ASC
       LIMIT ?`,
      MAX_BUFFERED_DELIVERY_BATCH
    ).toArray();

    const promoted: number[] = [];
    const cleared: number[] = [];

    for (const row of pendingRows) {
      // Check D1 to distinguish "crashed after D1 commit" vs "crashed before D1 write"
      const d1Ball = await this.env.DB.prepare(
        `SELECT
           b.id, b.match_id, b.innings_number, b.seq, b.over_number, b.ball_in_over,
           b.is_legal, b.batter_name, b.non_striker_name, b.bowler_name,
           b.runs_off_bat, b.extra_runs, b.extra_type, b.total_runs,
           b.is_boundary, b.is_wicket, b.wicket_type, b.dismissed_batter,
           b.score_after, b.wickets_after, b.legal_balls_after,
           b.short_commentary, b.created_at,
           ac.text AS ai_text, ac.status AS ai_status, ac.provider AS ai_provider, ac.error AS ai_error
         FROM balls b
         LEFT JOIN ai_commentaries ac ON ac.ball_id = b.id
         WHERE b.match_id = ? AND b.seq = ?
         LIMIT 1`
      )
        .bind(matchId, row.seq)
        .first<D1BallJoinRow>();

      if (d1Ball) {
        const evt: Extract<WsServerEvent, { type: 'ball' }> = {
          type: 'ball',
          seq: d1Ball.seq,
          matchId,
          data: serializeD1Ball(d1Ball),
        };
        this.upsertJournalBall(d1Ball.seq, evt);
        this.sql.exec(
          `UPDATE room_idempotency SET committed = 1, payload = ? WHERE idempotency_key = ?`,
          JSON.stringify(evt),
          row.idempotency_key
        );
        if (d1Ball.seq > this.getNumMeta('last_seq')) {
          this.setMeta('last_seq', String(d1Ball.seq));
        }
        if (d1Ball.seq > this.getNumMeta('high_water_seq')) {
          this.setMeta('high_water_seq', String(d1Ball.seq));
        }
        this.broadcastBall(matchId, d1Ball.seq, evt);
        promoted.push(d1Ball.seq);
      } else if (forceStaleCleanup || now - row.created_at_ms >= STALE_PENDING_MS) {
        // Worker crashed before committing to D1 (or rolled back silently)
        this.sql.exec(
          `DELETE FROM room_idempotency WHERE idempotency_key = ? AND committed = 0`,
          row.idempotency_key
        );
        cleared.push(row.seq);
      }
    }

    // Reconcile last_seq if D1 moved ahead out-of-band (e.g., seeded/imported balls)
    const maxRow = await this.env.DB.prepare(
      `SELECT MAX(seq) AS max_seq FROM balls WHERE match_id = ?`
    )
      .bind(matchId)
      .first<{ max_seq: number | null }>();
    const d1Max = Number(maxRow?.max_seq ?? 0);
    if (d1Max > this.getNumMeta('last_seq')) {
      this.setMeta('last_seq', String(d1Max));
    }

    const maxPending = Number(
      this.sql.exec<{ m: number | null }>(`SELECT MAX(seq) AS m FROM room_idempotency`).one().m ?? 0
    );
    const safeHigh = Math.max(this.getNumMeta('last_seq'), maxPending);
    this.setMeta('high_water_seq', String(safeHigh));

    const remainingPending = Number(
      this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM room_idempotency WHERE committed = 0`).one().cnt
    );

    return { promoted, cleared, remainingPending };
  }

  async alarm(): Promise<void> {
    const result = await this.reconcilePendingWithD1(false);

    // Prune committed idempotency records older than retention window
    const cutoff = Date.now() - IDEMPOTENCY_RETENTION_MS;
    this.sql.exec(`DELETE FROM room_idempotency WHERE committed = 1 AND created_at_ms < ?`, cutoff);

    // Re-arm only if uncommitted allocations remain
    if (result.remainingPending > 0) {
      await this.ctx.storage.setAlarm(Date.now() + RECONCILE_ALARM_MS);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/ws') {
        return await this.handleWebSocketUpgrade(request);
      }
      if (url.pathname === '/internal/allocate' && request.method === 'POST') {
        const body = (await request.json()) as {
          matchId: string;
          idempotencyKey?: string;
          d1MaxSeq?: number;
        };
        return await this.handleAllocate(body);
      }
      if (url.pathname === '/internal/commit' && request.method === 'POST') {
        const body = (await request.json()) as {
          matchId: string;
          seq: number;
          idempotencyKey?: string;
          ballData: Record<string, unknown>;
        };
        return await this.handleCommit(body);
      }
      if (url.pathname === '/internal/rollback' && request.method === 'POST') {
        const body = (await request.json()) as { seq: number; idempotencyKey?: string };
        return this.handleRollback(body);
      }
      if (url.pathname === '/internal/broadcast' && request.method === 'POST') {
        const body = (await request.json()) as { event: WsServerEvent };
        return await this.handleBroadcast(body);
      }
      if (url.pathname === '/internal/reconcile' && request.method === 'POST') {
        const body = (await request.json().catch(() => ({}))) as { forceStaleCleanup?: boolean };
        return Response.json(await this.reconcilePendingWithD1(Boolean(body.forceStaleCleanup)));
      }
      if (url.pathname === '/internal/state' && request.method === 'GET') {
        const journal = this.getJournalStats();
        const pendingCount = Number(
          this.sql.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM room_idempotency WHERE committed = 0`).one().cnt
        );
        return Response.json({
          matchId: this.getMeta('match_id'),
          lastSeq: this.getNumMeta('last_seq'),
          highWaterSeq: this.getNumMeta('high_water_seq'),
          pendingCount,
          onlineCount: this.getActiveSockets().length,
          journalCount: journal.count,
          minJournalSeq: journal.minSeq,
          maxJournalSeq: journal.maxSeq,
          latestEventId: this.getLatestNonBallEventId(),
        });
      }
      return Response.json({ error: 'Not found' }, { status: 404 });
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : 'MatchRoomDO error' },
        { status: 500 }
      );
    }
  }
}
