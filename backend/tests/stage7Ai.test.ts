import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { CommentaryStatus, ExtraType, InningsStatus, MatchStatus } from '@prisma/client';
import type { GenerateContentResponse } from '@google/genai';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { signAuthToken } from '../src/middleware/auth.js';
import {
  acquireAiSlot,
  clearRedisAiBudgetForTest,
  getAiTelemetry,
  releaseAiSlot,
} from '../src/lib/aiBudget.js';
import {
  askCricketAI,
  extractCitations,
  moderateChatMessage,
  setGeminiClientForTest,
} from '../src/services/aiService.js';
import { executeCricketTool } from '../src/services/cricketTools.js';
import { generateAndSaveCommentary } from '../src/services/simulatorCore.js';

const FAKE_KEY = 'AIzaStage7MockKeyOnly1234567890';
const app = createApp();

function makeResp(
  text: string,
  extra?: Partial<GenerateContentResponse>
): GenerateContentResponse {
  return {
    text,
    candidates: [{ content: { role: 'model', parts: [{ text }] } }],
    ...extra,
  } as unknown as GenerateContentResponse;
}

beforeEach(async () => {
  await clearRedisAiBudgetForTest();
  env.GEMINI_RPM_BUDGET = 12;
  env.GEMINI_BACKGROUND_RPM_RESERVE = 4;
  env.GEMINI_MAX_CONCURRENCY = 3;
});

afterEach(async () => {
  vi.restoreAllMocks();
  setGeminiClientForTest(null);
  await clearRedisAiBudgetForTest();
  env.GEMINI_API_KEY = '';
  env.GEMINI_ENABLED = true;
  env.GEMINI_SEARCH_GROUNDING_ENABLED = true;
  env.GEMINI_RPM_BUDGET = 12;
  env.GEMINI_BACKGROUND_RPM_RESERVE = 4;
  env.GEMINI_MAX_CONCURRENCY = 3;
});

describe('Stage 7 & 7.1 — Gemini Cricket AI, Quota Prioritization, Grounding & Isolation', () => {
  it('returns unconfigured/disabled status clearly without returning canned answers', async () => {
    env.GEMINI_API_KEY = '';
    const unconf = await askCricketAI({ prompt: 'Explain the DLS method' });
    expect(unconf.groundingStatus).toBe('unavailable');
    expect(unconf.errorCode).toBe('unconfigured');

    env.GEMINI_ENABLED = false;
    env.GEMINI_API_KEY = FAKE_KEY;
    const disabled = await askCricketAI({ prompt: 'Explain the DLS method' });
    expect(disabled.groundingStatus).toBe('unavailable');
    expect(disabled.errorCode).toBe('disabled');
  });

  it('handles 401 auth error, timeout, 429 cooldown, and transient 503 retry', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const generateContent = vi.fn();
    setGeminiClientForTest({ models: { generateContent } });

    // 401 -> no retry, explicit error
    generateContent.mockRejectedValueOnce(Object.assign(new Error('Invalid API key'), { status: 401 }));
    const authRes = await askCricketAI({ prompt: 'Explain LBW rule' });
    expect(authRes.groundingStatus).toBe('error');
    expect(authRes.errorCode).toBe('auth');
    expect(generateContent).toHaveBeenCalledTimes(1);

    // Timeout -> explicit timeout error
    generateContent.mockReset();
    const abortErr = new Error('timeout');
    abortErr.name = 'AbortError';
    generateContent.mockRejectedValueOnce(abortErr);
    const tRes = await askCricketAI({ prompt: 'Explain free hit rule' });
    expect(tRes.errorCode).toBe('timeout');

    // 429 -> activates generation cooldown so next call skips SDK
    generateContent.mockReset();
    generateContent.mockRejectedValueOnce(Object.assign(new Error('RESOURCE_EXHAUSTED retryDelay: 20s'), { status: 429 }));
    const rlRes = await askCricketAI({ prompt: 'Explain powerplay rules' });
    expect(rlRes.errorCode).toBe('rate_limit');
    expect(generateContent).toHaveBeenCalledTimes(1);

    const cooledRes = await askCricketAI({ prompt: 'Explain LBW again' });
    expect(cooledRes.errorCode).toBe('rate_limit');
    expect(cooledRes.answer).toMatch(/cooling down/i);
    expect(generateContent).toHaveBeenCalledTimes(1); // did NOT hit provider during cooldown!

    // 503 transient -> bounded retry succeeds after clearing cooldown
    await clearRedisAiBudgetForTest();
    generateContent.mockReset();
    generateContent
      .mockRejectedValueOnce(Object.assign(new Error('Temporary outage'), { status: 503 }))
      .mockResolvedValueOnce(makeResp('Powerplays restrict fielders outside the 30-yard circle.'));
    const okRes = await askCricketAI({ prompt: 'Explain powerplay rules' });
    expect(okRes.answer).toContain('30-yard');
    expect(okRes.errorCode).toBeUndefined();
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it('Stage 7.1: simulated match does NOT call Gemini commentary, while genuine match DOES', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const generateContent = vi.fn(async () => makeResp('Crisp boundary on a genuine match!'));
    setGeminiClientForTest({ models: { generateContent } });

    const ts = Date.now();
    const demoId = `s71-demo-${ts}`;
    const realId = `s71-real-${ts}`;

    try {
      for (const [id, isDemo, providerName] of [
        [demoId, true, 'demo-simulator'],
        [realId, false, 'admin-managed'],
      ] as const) {
        await prisma.match.create({
          data: {
            id,
            title: id,
            seriesName: 'Test',
            category: isDemo ? 'demo' : 'international',
            venue: 'Test',
            format: 'T20',
            oversLimit: 20,
            isDemo,
            providerName,
            status: MatchStatus.live,
            teamAName: 'A',
            teamAShort: 'AAA',
            teamAFlag: '',
            teamBName: 'B',
            teamBShort: 'BBB',
            teamBFlag: '',
            tossWinner: 'AAA',
            tossDecision: 'bat',
          },
        });
        const inn = await prisma.innings.create({
          data: { matchId: id, inningsNumber: 1, battingTeam: 'AAA', bowlingTeam: 'BBB', status: InningsStatus.active },
        });
        const ball = await prisma.ball.create({
          data: {
            matchId: id,
            inningsId: inn.id,
            inningsNumber: 1,
            seq: 1,
            overNumber: 1,
            ballInOver: 1,
            isLegal: true,
            batterName: 'R. Sharma',
            nonStrikerName: 'V. Kohli',
            bowlerName: 'M. Starc',
            runsOffBat: 4,
            extraRuns: 0,
            extraType: ExtraType.none,
            totalRuns: 4,
            isBoundary: true,
            isWicket: false,
            scoreAfter: 4,
            wicketsAfter: 0,
            legalBallsAfter: 1,
            shortCommentary: 'FOUR! Engine deterministic line.',
          },
        });

        const saved = await generateAndSaveCommentary({
          ballId: ball.id,
          matchId: id,
          seq: 1,
          matchTitle: id,
          battingTeam: 'AAA',
          bowlingTeam: 'BBB',
          inningsNumber: 1,
          overNumber: 1,
          ballInOver: 1,
          batterName: 'R. Sharma',
          bowlerName: 'M. Starc',
          runsOffBat: 4,
          extraRuns: 0,
          extraType: ExtraType.none,
          totalRuns: 4,
          isWicket: false,
          wicketType: null,
          scoreAfter: 4,
          wicketsAfter: 0,
          shortCommentary: 'FOUR! Engine deterministic line.',
        });

        if (isDemo) {
          expect(saved?.provider).toBe('deterministic-demo');
          expect(saved?.status).toBe(CommentaryStatus.fallback);
          expect(generateContent).toHaveBeenCalledTimes(0);
        } else {
          expect(saved?.status).toBe(CommentaryStatus.generated);
          expect(saved?.text).toBe('Crisp boundary on a genuine match!');
          expect(generateContent).toHaveBeenCalledTimes(1);
        }
      }
    } finally {
      await prisma.match.deleteMany({ where: { id: { in: [demoId, realId] } } });
    }
  });

  it('Stage 7.1: prioritizes Ask AI over background commentary and enforces bounded concurrency', async () => {
    env.GEMINI_RPM_BUDGET = 4;
    env.GEMINI_BACKGROUND_RPM_RESERVE = 2; // commentary stops at 2, Ask AI can still use 3 & 4!
    env.GEMINI_MAX_CONCURRENCY = 2;

    const c1 = await acquireAiSlot('commentary');
    const c2 = await acquireAiSlot('commentary');
    expect(c1.allowed).toBe(true);
    expect(c2.allowed).toBe(true);

    // Concurrency limit hit at 2 in-flight
    const concBlocked = await acquireAiSlot('ask_ai');
    expect(concBlocked.allowed).toBe(false);
    expect(concBlocked.reason).toBe('concurrency_limit');

    releaseAiSlot(c1.leaseId);
    releaseAiSlot(c2.leaseId);

    // 3rd commentary call is deferred to preserve reserve for Ask AI
    const c3 = await acquireAiSlot('commentary');
    expect(c3.allowed).toBe(false);
    expect(c3.reason).toBe('reserved_for_priority');

    // Ask AI CAN still proceed using reserved headroom!
    const ask1 = await acquireAiSlot('ask_ai');
    expect(ask1.allowed).toBe(true);
    releaseAiSlot(ask1.leaseId);

    const snap = await getAiTelemetry();
    expect(snap.budget.rpmUsed).toBe(3);
    expect(snap.budget.rpmRemaining).toBe(1);
    expect(snap.requests.commentary).toBe(2);
    expect(snap.requests.ask_ai).toBe(1);
  });

  it('Stage 7.1: Search Grounding 429 does NOT disable normal Gemini generation', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const generateContent = vi.fn();
    setGeminiClientForTest({ models: { generateContent } });

    // Phase 1 returns text, Phase 2 (googleSearch) hits 429 quota
    generateContent
      .mockResolvedValueOnce(makeResp('I cannot verify live 2026 totals without web search grounding.'))
      .mockRejectedValueOnce(Object.assign(new Error('You exceeded your current quota'), { status: 429 }))
      // Subsequent normal question (DLS) MUST still succeed cleanly!
      .mockResolvedValueOnce(makeResp('The DLS method adjusts target scores in rain-affected matches.'));

    const res2026 = await askCricketAI({
      prompt: 'Who scored the most runs in international cricket in 2026?',
    });
    expect(res2026.groundingStatus).toBe('quota_unavailable');
    expect(res2026.citations).toEqual([]);
    expect(res2026.groundingNote).toMatch(/quota/i);

    const telemetry = await getAiTelemetry();
    expect(telemetry.searchGroundingStatus).toBe('quota_exhausted');
    expect(telemetry.generationStatus).toBe('ok'); // Normal generation NOT cooled down!

    const dls = await askCricketAI({ prompt: 'Explain the DLS method.' });
    expect(dls.errorCode).toBeUndefined();
    expect(dls.answer).toContain('DLS');
  });

  it('Stage 7.1: layered chat moderation handles legit/abusive/XSS during Gemini 429', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    setGeminiClientForTest({
      models: { generateContent: vi.fn().mockRejectedValue(Object.assign(new Error('Quota 429'), { status: 429 })) },
    });

    const legit = await moderateChatMessage('What a cracking cover drive by Kohli!');
    expect(legit.allowed).toBe(true);
    expect(legit.provider).toBe('safety-filter-fallback');
    expect(legit.degraded).toBe(true);

    const abusive = await moderateChatMessage('You are a bastard');
    expect(abusive.allowed).toBe(false);
    expect(abusive.provider).toBe('safety-filter');

    const xss = await moderateChatMessage('Nice shot <img src=x onerror=alert(1)>');
    expect(xss.allowed).toBe(false);
    expect(xss.provider).toBe('safety-filter');
  });

  it('supports follow-up conversation context and match-specific tool calling', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const generateContent = vi.fn();
    setGeminiClientForTest({ models: { generateContent } });

    generateContent.mockResolvedValueOnce({
      functionCalls: [{ name: 'getLiveScore', id: 'c1', args: { matchId: 'demo' } }],
      candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'getLiveScore', args: { matchId: 'demo' } } }] } }],
    } as unknown as GenerateContentResponse);
    generateContent.mockResolvedValueOnce(makeResp('The demo match score was retrieved from Krikbuzz PostgreSQL.'));

    const res = await askCricketAI({
      prompt: 'What is the current score of this match?',
      matchId: 'demo',
      history: [{ role: 'user', content: 'Let us follow this T20.' }],
    });

    expect(res.toolsUsed).toContain('getLiveScore');
    expect(res.groundingStatus).toBe('local_data');
    expect(res.answer).toContain('demo match');
  });

  it('extracts only safe http/https citations from Google Search grounding metadata', () => {
    const resp = {
      candidates: [
        {
          groundingMetadata: {
            groundingChunks: [
              { web: { uri: 'https://www.espncricinfo.com/records', title: 'ESPNcricinfo Records' } },
              { web: { uri: 'javascript:alert(1)', title: 'Evil' } },
              { web: { uri: 'https://www.espncricinfo.com/records', title: 'Duplicate' } },
              { web: { uri: 'https://www.icc-cricket.com/rankings', title: 'ICC Rankings' } },
            ],
          },
        },
      ],
    } as unknown as GenerateContentResponse;

    const citations = extractCitations(resp);
    expect(citations).toHaveLength(2);
    expect(citations.map((c) => c.url)).toEqual([
      'https://www.espncricinfo.com/records',
      'https://www.icc-cricket.com/rankings',
    ]);
  });

  it('executes safe read-only cricket tools with honest coverage disclosure', async () => {
    const topRuns = await executeCricketTool('getTopRunScorers', { year: 2026, format: 'T20', limit: 5 });
    expect(topRuns.source).toBe('krikbuzz-postgres-balls');
    expect(topRuns.coverageNote).toMatch(/Krikbuzz|NOT/i);

    const compare = await executeCricketTool('comparePlayers', {
      playerA: 'Nonexistent Player A',
      playerB: 'Nonexistent Player B',
      format: 'T20',
    });
    expect(compare.source).toBe('krikbuzz-postgres-balls');
    expect(compare.coverageNote).toMatch(/LOCAL DATABASE COVERAGE ONLY/i);

    const bad = await executeCricketTool('dropDatabase' as string, {});
    expect(bad.error).toMatch(/Unsupported read-only tool/i);
  });

  it('enforces per-user conversation isolation, admin RBAC on /api/admin/ai, and zero secret exposure', async () => {
    const ts = Date.now();
    const userA = await prisma.user.create({
      data: { name: 'AI User A', email: `ai-a-${ts}@test.local`, passwordHash: 'hash', role: 'fan' },
    });
    const userB = await prisma.user.create({
      data: { name: 'AI User B', email: `ai-b-${ts}@test.local`, passwordHash: 'hash', role: 'fan' },
    });
    const admin = await prisma.user.create({
      data: { name: 'AI Admin', email: `ai-adm-${ts}@test.local`, passwordHash: 'hash', role: 'admin' },
    });
    const tokenA = signAuthToken(userA);
    const tokenB = signAuthToken(userB);
    const adminToken = signAuthToken(admin);

    try {
      env.GEMINI_API_KEY = FAKE_KEY;
      const statusRes = await request(app).get('/api/ai/status');
      expect(statusRes.status).toBe(200);
      expect(JSON.stringify(statusRes.body)).not.toContain(FAKE_KEY);
      expect(statusRes.body.searchGroundingStatus).toBeDefined();

      // Fan cannot access /api/admin/ai
      const fanAdm = await request(app).get('/api/admin/ai').set('Authorization', `Bearer ${tokenA}`);
      expect(fanAdm.status).toBe(403);

      // Admin CAN access /api/admin/ai without secrets
      const admRes = await request(app).get('/api/admin/ai').set('Authorization', `Bearer ${adminToken}`);
      expect(admRes.status).toBe(200);
      expect(admRes.body.budget).toBeDefined();
      expect(admRes.body.concurrency).toBeDefined();
      expect(admRes.body.requests).toBeDefined();
      expect(JSON.stringify(admRes.body)).not.toContain(FAKE_KEY);

      const created = await request(app)
        .post('/api/ai/conversations')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ title: 'User A Private Chat' });
      expect(created.status).toBe(201);
      const convId = created.body.conversation.id as string;

      expect((await request(app).get(`/api/ai/conversations/${convId}`).set('Authorization', `Bearer ${tokenB}`)).status).toBe(404);
      expect((await request(app).delete(`/api/ai/conversations/${convId}`).set('Authorization', `Bearer ${tokenB}`)).status).toBe(404);
      expect((await request(app).get(`/api/ai/conversations/${convId}`).set('Authorization', `Bearer ${tokenA}`)).status).toBe(200);
      expect((await request(app).delete(`/api/ai/conversations/${convId}`).set('Authorization', `Bearer ${tokenA}`)).status).toBe(200);
    } finally {
      await prisma.user.deleteMany({ where: { id: { in: [userA.id, userB.id, admin.id] } } });
    }
  });
});
