import { EventEmitter } from 'events';
import { Redis } from 'ioredis';
import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from './logger.js';

export type PubSubEvent =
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
    };

const CHANNEL = 'krikbuzz_events';
const PG_NOTIFY_CHANNEL = 'krikbuzz_events';

/**
 * Cross-process event bus.
 * - Uses Redis Pub/Sub when REDIS_URL is configured (horizontal scaling ready).
 * - Otherwise uses PostgreSQL LISTEN/NOTIFY so the separate simulator worker
 *   process reliably pushes committed events to one or more API instances
 *   with sub-10ms latency and zero extra infrastructure.
 */
class EventBus {
  private emitter = new EventEmitter();
  private redisPub: Redis | null = null;
  private redisSub: Redis | null = null;
  private pgListener: pg.Client | null = null;
  private pgPublisher: pg.Pool | null = null;
  private mode: 'redis' | 'pg' | 'local' = 'local';
  private initialized = false;
  private shuttingDown = false;

  constructor() {
    this.emitter.setMaxListeners(500);
  }

  getMode() {
    return this.mode;
  }

  async initPublisher(): Promise<void> {
    if (this.redisPub || this.pgPublisher) return;

    if (env.REDIS_URL) {
      try {
        const pub = new Redis(env.REDIS_URL, {
          maxRetriesPerRequest: 3,
          lazyConnect: true,
          keepAlive: 30_000,
          retryStrategy: (times) => Math.min(times * 500, 10_000),
        });
        await pub.connect();
        pub.on('error', (err) => logger.warn('Redis publisher error', { err: err.message }));
        this.redisPub = pub;
        this.mode = 'redis';
        logger.info('EventBus publisher connected via Redis');
        return;
      } catch (err) {
        logger.warn('Redis publisher unavailable, falling back to PostgreSQL NOTIFY', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.pgPublisher = new pg.Pool({ connectionString: env.DATABASE_URL, max: 3 });
    this.mode = 'pg';
    logger.info('EventBus publisher using PostgreSQL NOTIFY');
  }

  async initSubscriber(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.initPublisher();

    if (env.REDIS_URL && this.mode === 'redis') {
      try {
        const sub = new Redis(env.REDIS_URL, {
          maxRetriesPerRequest: 3,
          lazyConnect: true,
          keepAlive: 30_000,
          retryStrategy: (times) => Math.min(times * 500, 10_000),
        });
        await sub.connect();
        sub.on('error', (err) => logger.warn('Redis subscriber error', { err: err.message }));
        sub.on('message', (_channel, raw) => {
          this.handleIncoming(raw);
        });
        await sub.subscribe(CHANNEL);
        this.redisSub = sub;
        logger.info('EventBus subscriber connected via Redis');
        return;
      } catch (err) {
        logger.warn('Redis subscriber unavailable, falling back to PostgreSQL LISTEN', {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await this.connectPgListener();
  }

  private async connectPgListener(): Promise<void> {
    if (this.shuttingDown) return;
    try {
      const client = new pg.Client({ connectionString: env.DATABASE_URL });
      client.on('error', (err) => {
        logger.warn('PostgreSQL LISTEN client error', { err: err.message });
        this.schedulePgReconnect();
      });
      client.on('end', () => {
        if (!this.shuttingDown) {
          this.schedulePgReconnect();
        }
      });
      client.on('notification', (msg) => {
        if (msg.channel === PG_NOTIFY_CHANNEL && msg.payload) {
          this.handleIncoming(msg.payload);
        }
      });
      await client.connect();
      await client.query(`LISTEN ${PG_NOTIFY_CHANNEL}`);
      this.pgListener = client;
      this.mode = 'pg';
      logger.info('EventBus subscriber connected via PostgreSQL LISTEN');
    } catch (err) {
      logger.warn('PostgreSQL LISTEN failed, retrying', {
        err: err instanceof Error ? err.message : String(err),
      });
      this.schedulePgReconnect();
    }
  }

  private reconnectTimer: NodeJS.Timeout | null = null;
  private schedulePgReconnect() {
    if (this.shuttingDown || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectPgListener();
    }, 2000);
  }

  private handleIncoming(raw: string) {
    try {
      const event = JSON.parse(raw) as PubSubEvent;
      this.emitter.emit('event', event);
    } catch (err) {
      logger.warn('Failed to parse pubsub payload', {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  onEvent(handler: (event: PubSubEvent) => void): () => void {
    this.emitter.on('event', handler);
    return () => this.emitter.off('event', handler);
  }

  async publish(event: PubSubEvent): Promise<void> {
    const raw = JSON.stringify(event);

    // Emit locally immediately only if we don't have a subscriber loopback,
    // otherwise subscriber will deliver it to all instances (including self) once.
    if (this.redisPub && this.mode === 'redis') {
      try {
        await this.redisPub.publish(CHANNEL, raw);
        if (!this.redisSub) {
          this.emitter.emit('event', event);
        }
      } catch (err) {
        logger.warn('Redis publish failed, emitting locally', {
          type: event.type,
          matchId: event.matchId,
          err: err instanceof Error ? err.message : String(err),
        });
        this.emitter.emit('event', event);
      }
      return;
    }

    if (this.pgPublisher && this.mode === 'pg') {
      try {
        await this.pgPublisher.query('SELECT pg_notify($1, $2)', [PG_NOTIFY_CHANNEL, raw]);
        if (!this.pgListener) {
          this.emitter.emit('event', event);
        }
      } catch (err) {
        logger.warn('PostgreSQL NOTIFY failed, emitting locally', {
          type: event.type,
          matchId: event.matchId,
          err: err instanceof Error ? err.message : String(err),
        });
        this.emitter.emit('event', event);
      }
      return;
    }

    this.emitter.emit('event', event);
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    await Promise.allSettled([
      this.redisSub?.quit(),
      this.redisPub?.quit(),
      this.pgListener?.end(),
      this.pgPublisher?.end(),
    ]);
  }
}

export const eventBus = new EventBus();
