import http from 'http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { eventBus } from '../src/lib/pubsub.js';
import { wsHub } from '../src/services/wsHub.js';
import { simulateNextBall } from '../src/services/simulatorCore.js';

let server: http.Server;
let port = 0;

beforeAll(async () => {
  await prisma.$connect();
  await eventBus.initSubscriber();
  const app = createApp();
  server = http.createServer(app);
  wsHub.attach(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve();
    });
  });
});

afterAll(async () => {
  await wsHub.close();
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await eventBus.close();
  await prisma.$disconnect();
});

function connectClient(matchId: string, since: number): Promise<{
  ws: WebSocket;
  receivedSeqs: number[];
  timings: Map<number, number>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=${matchId}&since=${since}`);
    const receivedSeqs: number[] = [];
    const timings = new Map<number, number>();

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type: string; seq?: number };
        if (msg.type === 'ball' && typeof msg.seq === 'number') {
          receivedSeqs.push(msg.seq);
          timings.set(msg.seq, Date.now());
        }
      } catch {
        // ignore
      }
    });

    ws.once('open', () => resolve({ ws, receivedSeqs, timings }));
    ws.once('error', reject);
  });
}

describe('WebSocket 50-Client Realtime & Replay Verification', () => {
  it('delivers balls to 50 simultaneous clients with zero gaps, zero duplicates, strict ordering, and <1s latency', async () => {
    const matchBefore = await prisma.match.findUniqueOrThrow({ where: { id: 'demo' } });
    const startSeq = matchBefore.currentSeq;

    // Open 50 simultaneous clients subscribed from startSeq
    const clients = await Promise.all(
      Array.from({ length: 50 }, () => connectClient('demo', startSeq))
    );

    expect(wsHub.getConnectedCount('demo')).toBeGreaterThanOrEqual(50);

    // Emit 3 sequential deliveries and track latency
    const publishedAt = new Map<number, number>();
    const expectedSeqs: number[] = [];

    for (let i = 0; i < 3; i += 1) {
      const startedAt = Date.now();
      const outcome = await simulateNextBall('demo');
      if (!outcome.skipped) {
        expectedSeqs.push(outcome.ball.seq);
        publishedAt.set(outcome.ball.seq, startedAt);
      }
    }

    // Wait briefly for fanout across all 50 sockets
    await new Promise((r) => setTimeout(r, 400));

    let maxLatencyMs = 0;
    const allLatencies: number[] = [];
    let totalMissing = 0;
    let totalDuplicates = 0;

    for (const c of clients) {
      // Exact expected sequences, no duplicates, strictly ascending
      const unique = new Set(c.receivedSeqs);
      totalDuplicates += c.receivedSeqs.length - unique.size;
      for (const seq of expectedSeqs) {
        if (!unique.has(seq)) totalMissing += 1;
        const latency = (c.timings.get(seq) ?? Infinity) - (publishedAt.get(seq) ?? 0);
        if (Number.isFinite(latency)) allLatencies.push(latency);
        if (latency > maxLatencyMs) maxLatencyMs = latency;
      }
      expect(c.receivedSeqs).toEqual(expectedSeqs);
      expect(unique.size).toBe(expectedSeqs.length);
      c.ws.close();
    }

    const sortedLat = [...allLatencies].sort((a, b) => a - b);
    const pct = (p: number) => sortedLat[Math.min(sortedLat.length - 1, Math.floor((p / 100) * sortedLat.length))] ?? 0;
    console.log(
      JSON.stringify({
        ws50Metrics: {
          clients: clients.length,
          ballsBroadcast: expectedSeqs.length,
          totalDeliveries: sortedLat.length,
          missingSequences: totalMissing,
          duplicateDeliveries: totalDuplicates,
          latencyMs: {
            min: sortedLat[0] ?? 0,
            p50: pct(50),
            p95: pct(95),
            max: maxLatencyMs,
          },
        },
      })
    );

    expect(maxLatencyMs).toBeLessThan(1000);

    // Reconnection replay test: connect a late client at startSeq and verify ALL 3 missed balls arrive in order
    const reconnecting = await connectClient('demo', startSeq);
    await new Promise((r) => setTimeout(r, 300));
    expect(reconnecting.receivedSeqs).toEqual(expectedSeqs);
    reconnecting.ws.close();
  });
});
