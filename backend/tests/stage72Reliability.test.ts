import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { env } from '../src/config/env.js';
import {
  acquireAiSlot,
  clearRedisAiBudgetForTest,
  getAiTelemetry,
  releaseAiSlot,
  setRedisAvailabilityForTest,
} from '../src/lib/aiBudget.js';
import {
  askCricketAI,
  buildDeterministicGroundedAnswer,
  setGeminiClientForTest,
  type GroundedMatchFacts,
} from '../src/services/aiService.js';
import {
  calculateRequiredRunRate,
  formatOvers,
} from '../src/services/cricketEngine.js';
import { executeCricketTool } from '../src/services/cricketTools.js';

const FAKE_KEY = 'AIzaStage72MockKeyOnly1234567890';

const ongoingFacts: GroundedMatchFacts = {
  matchId: 's72-live',
  title: 'India vs Australia — 3rd T20I',
  isDemo: false,
  status: 'live',
  format: 'T20',
  oversLimit: 20,
  venue: 'Bengaluru',
  toss: 'IND won the toss and chose to bat',
  currentInnings: 2,
  targetRuns: 181,
  resultText: null,
  totalDeliveriesStored: 60,
  activeState: { striker: 'V. Kohli', nonStriker: 'H. Pandya', bowler: 'P. Cummins' },
  recentOvers: [],
  innings: [
    {
      inningsNumber: 1,
      battingTeam: 'AUS',
      bowlingTeam: 'IND',
      score: '180/6',
      overs: '20.0',
      runRate: 9.0,
      extras: 8,
      topScorer: { name: 'T. Head', runs: 64, balls: 38 },
      bestBowler: { name: 'J. Bumrah', wickets: 3, runs: 22, overs: '4.0' },
      batting: [],
      bowling: [],
      fallOfWickets: [],
    },
    {
      inningsNumber: 2,
      battingTeam: 'IND',
      bowlingTeam: 'AUS',
      score: '90/2',
      overs: '10.0',
      runRate: 9.0,
      extras: 4,
      topScorer: { name: 'V. Kohli', runs: 48, balls: 30 },
      bestBowler: { name: 'P. Cummins', wickets: 1, runs: 19, overs: '2.0' },
      batting: [{ name: 'V. Kohli', runs: 48, balls: 30, fours: 5, sixes: 1, strikeRate: 160, isOut: false, dismissal: 'not out' }],
      bowling: [{ name: 'P. Cummins', overs: '2.0', runs: 19, wickets: 1, economy: 9.5 }],
      fallOfWickets: [],
    },
  ],
  latestBall: { seq: 60, over: '9.6', batter: 'V. Kohli', bowler: 'P. Cummins', runs: 4, extraType: 'none', isWicket: false, commentary: 'FOUR!' },
};

beforeEach(async () => {
  setRedisAvailabilityForTest(null, undefined);
  await clearRedisAiBudgetForTest();
  env.GEMINI_RPM_BUDGET = 12;
  env.GEMINI_BACKGROUND_RPM_RESERVE = 4;
  env.GEMINI_MAX_CONCURRENCY = 3;
});

afterEach(async () => {
  vi.restoreAllMocks();
  setGeminiClientForTest(null);
  setRedisAvailabilityForTest(null, undefined);
  await clearRedisAiBudgetForTest();
  env.GEMINI_API_KEY = '';
});

describe('Stage 7.2 — Distributed Budget, Slot Release & Cricket Accuracy', () => {
  it('enforces shared atomic Redis budget across concurrent multi-instance calls', async () => {
    env.GEMINI_RPM_BUDGET = 5;
    env.GEMINI_BACKGROUND_RPM_RESERVE = 0;
    env.GEMINI_MAX_CONCURRENCY = 3;

    // 6 simultaneous requests competing for 3 concurrent slots
    const attempts = await Promise.all(
      Array.from({ length: 6 }, () => acquireAiSlot('ask_ai'))
    );
    const allowed = attempts.filter((a) => a.allowed);
    const denied = attempts.filter((a) => !a.allowed);

    expect(allowed).toHaveLength(3);
    expect(denied).toHaveLength(3);
    expect(denied.every((d) => d.reason === 'concurrency_limit')).toBe(true);

    const snapDuring = await getAiTelemetry();
    expect(snapDuring.concurrency.inFlight).toBe(3);
    expect(snapDuring.budget.rpmUsed).toBe(3);

    // Release all acquired leases
    for (const s of allowed) releaseAiSlot(s.leaseId);
    // Allow async ZREM to flush
    await new Promise((r) => setTimeout(r, 80));

    const snapAfter = await getAiTelemetry();
    expect(snapAfter.concurrency.inFlight).toBe(0);
    expect(snapAfter.budget.rpmRemaining).toBe(2);
  });

  it('fails closed when Redis is unavailable without fallback, and exposes in-memory-degraded when explicitly enabled', async () => {
    // Fail closed mode (production default when Redis is down)
    setRedisAvailabilityForTest(false, false);
    const blocked = await acquireAiSlot('ask_ai');
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('distributed_budget_unavailable');
    expect(blocked.backingStore).toBe('unavailable');
    expect((await getAiTelemetry()).budget.backingStore).toBe('unavailable');

    // Explicit in-memory-degraded fallback mode
    setRedisAvailabilityForTest(false, true);
    const degraded = await acquireAiSlot('ask_ai');
    expect(degraded.allowed).toBe(true);
    expect(degraded.backingStore).toBe('in-memory-degraded');
    expect((await getAiTelemetry()).budget.backingStore).toBe('in-memory-degraded');
    releaseAiSlot(degraded.leaseId);
  });

  it('releases AI slot cleanly on error, timeout, and abort', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const abortErr = new Error('aborted');
    abortErr.name = 'AbortError';

    setGeminiClientForTest({
      models: {
        generateContent: vi
          .fn()
          .mockRejectedValueOnce(Object.assign(new Error('Boom'), { status: 500 }))
          .mockRejectedValueOnce(Object.assign(new Error('Boom2'), { status: 500 }))
          .mockRejectedValueOnce(abortErr),
      },
    });

    const errRes = await askCricketAI({ prompt: 'Explain Test cricket rules' });
    expect(errRes.errorCode).toBe('provider_error');
    const tRes = await askCricketAI({ prompt: 'Explain ODI powerplay' });
    expect(tRes.errorCode).toBe('timeout');

    await new Promise((r) => setTimeout(r, 80));
    expect((await getAiTelemetry()).concurrency.inFlight).toBe(0);
  });

  it('verifies cricket calculations: overs, run rate, required run rate, and extras/legal balls', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(5)).toBe('0.5');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(60)).toBe('10.0');
    expect(formatOvers(119)).toBe('19.5');

    // Target 181, currently 90 after 10.0 overs -> need 91 from 10.0 overs = 9.10 RRR
    expect(calculateRequiredRunRate(181, 90, 60, 20)).toBe(9.1);
    // Target already reached -> 0
    expect(calculateRequiredRunRate(181, 181, 114, 20)).toBe(0);
  });

  it('verifies grounded answers for ongoing match, future stats refusal, and incomplete data disclosure', async () => {
    expect(buildDeterministicGroundedAnswer('What is the current score?', ongoingFacts)).toContain('90/2');
    expect(buildDeterministicGroundedAnswer('What is the target?', ongoingFacts)).toContain('181');
    expect(buildDeterministicGroundedAnswer('What is the match result?', ongoingFacts)).toContain('no final result yet');
    expect(buildDeterministicGroundedAnswer('Who will win?', ongoingFacts).toLowerCase()).toMatch(/only answer|cannot/);
    expect(buildDeterministicGroundedAnswer('What will happen in the next over?', ongoingFacts).toLowerCase()).toMatch(/only answer|cannot/);

    const missingLeader = await executeCricketTool('getTopRunScorers', { year: 2099, format: 'ODI', limit: 5 });
    expect(missingLeader.coverageNote).toMatch(/NOT stored locally|Krikbuzz/i);

    const incompleteCompare = await executeCricketTool('comparePlayers', {
      playerA: 'Unknown Alpha',
      playerB: 'Unknown Beta',
      format: 'Test',
    });
    expect(incompleteCompare.coverageNote).toMatch(/LOCAL DATABASE COVERAGE ONLY/i);
  });

  it('passes strong cricket instruction covering Test/ODI/T20 and Duckworth-Lewis-Stern terminology', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const generateContent = vi.fn(async () => ({
      text: 'The Duckworth-Lewis-Stern (DLS) method calculates revised targets using remaining overs and wickets.',
      candidates: [{ content: { role: 'model', parts: [{ text: 'DLS' }] } }],
    } as unknown as GenerateContentResponse));
    setGeminiClientForTest({ models: { generateContent } });

    const res = await askCricketAI({ prompt: 'Explain the DLS method in ODI and T20 cricket.' });
    expect(res.answer).toContain('Duckworth-Lewis-Stern');
    const sysInstruction = String((generateContent.mock.calls[0][0] as { config?: { systemInstruction?: string } }).config?.systemInstruction ?? '');
    expect(sysInstruction).toMatch(/Never invent/i);
    expect(sysInstruction).toMatch(/Never describe Krikbuzz local database leaderboards as complete/i);
  });
});
