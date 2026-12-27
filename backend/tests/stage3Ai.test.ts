import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentaryStatus, ExtraType, InningsStatus, MatchStatus } from '@prisma/client';
import type { GenerateContentResponse } from '@google/genai';
import { env } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { clearRedisAiBudgetForTest } from '../src/lib/aiBudget.js';
import {
  answerMatchQuestion,
  buildDeterministicGroundedAnswer,
  generateBallCommentary,
  moderateChatMessage,
  setGeminiClientForTest,
  type BallFactPayload,
  type GroundedMatchFacts,
} from '../src/services/aiService.js';
import { generateAndSaveCommentary } from '../src/services/simulatorCore.js';

const FAKE_KEY = 'AIzaTestFakeKeyDoNotUse1234567890';

const sampleBall: BallFactPayload = {
  matchTitle: 'India XI vs Australia XI — Demo T20',
  battingTeam: 'IND',
  bowlingTeam: 'AUS',
  inningsNumber: 1,
  overNumber: 2,
  ballInOver: 3,
  batterName: 'R. Sharma',
  bowlerName: 'M. Starc',
  runsOffBat: 4,
  extraRuns: 0,
  extraType: ExtraType.none,
  totalRuns: 4,
  isWicket: false,
  wicketType: null,
  scoreAfter: 18,
  wicketsAfter: 0,
  shortCommentary: 'FOUR! Crisp stroke from R. Sharma.',
};

const sampleFacts: GroundedMatchFacts = {
  matchId: 'demo',
  title: 'India XI vs Australia XI — Demo T20',
  isDemo: true,
  status: 'live',
  format: 'T20',
  oversLimit: 20,
  venue: 'M. Chinnaswamy Stadium',
  toss: 'IND won the toss and chose to bat',
  currentInnings: 1,
  targetRuns: null,
  resultText: null,
  totalDeliveriesStored: 12,
  activeState: {
    striker: 'R. Sharma',
    nonStriker: 'V. Kohli',
    bowler: 'M. Starc',
  },
  recentOvers: [
    {
      inningsNumber: 1,
      overNumber: 2,
      runs: 11,
      wickets: 1,
      legalBalls: 6,
      completed: true,
      ballChips: ['1', '4', 'W', '0', '6', '0'],
    },
  ],
  innings: [
    {
      inningsNumber: 1,
      battingTeam: 'IND',
      bowlingTeam: 'AUS',
      score: '21/1',
      overs: '2.0',
      runRate: 10.5,
      extras: 2,
      topScorer: { name: 'R. Sharma', runs: 14, balls: 7 },
      bestBowler: { name: 'M. Starc', wickets: 1, runs: 11, overs: '1.0' },
      batting: [
        { name: 'R. Sharma', runs: 14, balls: 7, fours: 2, sixes: 1, strikeRate: 200, isOut: false, dismissal: 'not out' },
        { name: 'Y. Jaiswal', runs: 5, balls: 4, fours: 1, sixes: 0, strikeRate: 125, isOut: true, dismissal: 'bowled b M. Starc' },
        { name: 'V. Kohli', runs: 0, balls: 1, fours: 0, sixes: 0, strikeRate: 0, isOut: false, dismissal: 'not out' },
      ],
      bowling: [
        { name: 'M. Starc', overs: '1.0', runs: 11, wickets: 1, economy: 11 },
        { name: 'J. Hazlewood', overs: '1.0', runs: 8, wickets: 0, economy: 8 },
      ],
      fallOfWickets: [
        { wicketNumber: 1, score: 15, overs: '1.3', batter: 'Y. Jaiswal', dismissal: 'bowled b M. Starc' },
      ],
    },
  ],
  latestBall: {
    seq: 12,
    over: '1.6',
    batter: 'V. Kohli',
    bowler: 'M. Starc',
    runs: 0,
    extraType: 'none',
    isWicket: false,
    commentary: 'Dot ball to end the over.',
  },
};

function makeResponse(text: string): GenerateContentResponse {
  return {
    text,
    candidates: [{ content: { role: 'model', parts: [{ text }] } }],
  } as unknown as GenerateContentResponse;
}

beforeEach(async () => {
  await clearRedisAiBudgetForTest();
  env.GEMINI_RPM_BUDGET = 100;
  env.GEMINI_BACKGROUND_RPM_RESERVE = 0;
  env.GEMINI_MAX_CONCURRENCY = 5;
});

afterEach(async () => {
  vi.restoreAllMocks();
  setGeminiClientForTest(null);
  await clearRedisAiBudgetForTest();
  env.GEMINI_API_KEY = '';
  env.GEMINI_ENABLED = true;
  env.GEMINI_RPM_BUDGET = 12;
  env.GEMINI_BACKGROUND_RPM_RESERVE = 4;
  env.GEMINI_MAX_CONCURRENCY = 3;
});

describe('Stage 3 — Gemini AI Integration (Mocked & Resilience via @google/genai)', () => {
  it('generates commentary with mocked Gemini for delivery types and avoids leaking keys', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const deliveries: Array<Partial<BallFactPayload>> = [
      { runsOffBat: 0, totalRuns: 0, extraType: ExtraType.none },
      { runsOffBat: 1, totalRuns: 1, extraType: ExtraType.none },
      { runsOffBat: 2, totalRuns: 2, extraType: ExtraType.none },
      { runsOffBat: 4, totalRuns: 4, extraType: ExtraType.none },
      { runsOffBat: 6, totalRuns: 6, extraType: ExtraType.none },
      { runsOffBat: 0, totalRuns: 0, isWicket: true, wicketType: 'bowled' },
      { runsOffBat: 0, extraRuns: 1, totalRuns: 1, extraType: ExtraType.wide },
      { runsOffBat: 0, extraRuns: 1, totalRuns: 1, extraType: ExtraType.noball },
    ];

    const generateContent = vi.fn(async () => makeResponse('Crisp delivery from M. Starc to R. Sharma.'));
    setGeminiClientForTest({ models: { generateContent } });

    for (const d of deliveries) {
      const res = await generateBallCommentary({ ...sampleBall, ...d });
      expect(res.status).toBe(CommentaryStatus.generated);
      expect(res.text).toBe('Crisp delivery from M. Starc to R. Sharma.');
      expect(JSON.stringify(res)).not.toContain(FAKE_KEY);
    }
    expect(generateContent).toHaveBeenCalledTimes(deliveries.length);
  });

  it('handles missing key, malformed key, 401, 500 retry, timeout, and malformed response safely', async () => {
    // Missing key -> unavailable
    env.GEMINI_API_KEY = '';
    expect((await generateBallCommentary(sampleBall)).status).toBe(CommentaryStatus.unavailable);

    // Malformed key (too short / whitespace) -> skips SDK call and falls back
    env.GEMINI_API_KEY = 'bad key';
    const generateContent = vi.fn();
    expect((await generateBallCommentary(sampleBall)).status).toBe(CommentaryStatus.fallback);
    expect(generateContent).not.toHaveBeenCalled();

    // Valid-format key for failure simulation
    env.GEMINI_API_KEY = FAKE_KEY;
    setGeminiClientForTest({ models: { generateContent } });

    // 401 invalid key -> NO retry (called once), fallback
    generateContent.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
    expect((await generateBallCommentary(sampleBall)).status).toBe(CommentaryStatus.fallback);
    expect(generateContent).toHaveBeenCalledTimes(1);

    // 503 transient -> 1 bounded retry succeeds
    generateContent.mockReset();
    generateContent
      .mockRejectedValueOnce(Object.assign(new Error('Service unavailable'), { status: 503 }))
      .mockResolvedValueOnce(makeResponse('Recovered on retry.'));
    const retried = await generateBallCommentary(sampleBall);
    expect(retried.status).toBe(CommentaryStatus.generated);
    expect(retried.text).toBe('Recovered on retry.');
    expect(generateContent).toHaveBeenCalledTimes(2);

    // 500 persistent -> bounded to 2 attempts, then fallback
    generateContent.mockReset();
    generateContent.mockRejectedValue(Object.assign(new Error('Server error'), { status: 500 }));
    expect((await generateBallCommentary(sampleBall)).status).toBe(CommentaryStatus.fallback);
    expect(generateContent).toHaveBeenCalledTimes(2);

    // Timeout (AbortError) -> NO retry, fallback
    generateContent.mockReset();
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    generateContent.mockRejectedValueOnce(abortErr);
    expect((await generateBallCommentary(sampleBall)).status).toBe(CommentaryStatus.fallback);
    expect(generateContent).toHaveBeenCalledTimes(1);

    // Malformed Gemini response -> fallback
    generateContent.mockReset();
    generateContent.mockResolvedValueOnce({ text: '', candidates: [] } as unknown as GenerateContentResponse);
    expect((await generateBallCommentary(sampleBall)).status).toBe(CommentaryStatus.fallback);

    // Network error containing secret -> redacted & fallback
    generateContent.mockReset();
    generateContent.mockRejectedValue(new Error(`Network fail with ${FAKE_KEY}`));
    const netRes = await generateBallCommentary(sampleBall);
    expect(netRes.status).toBe(CommentaryStatus.fallback);
    expect(JSON.stringify(netRes)).not.toContain(FAKE_KEY);
  });

  it('keeps commentary generation idempotent so duplicate jobs never call Gemini twice', async () => {
    const matchId = `stage3-idem-${Date.now()}`;
    env.GEMINI_API_KEY = FAKE_KEY;
    const generateContent = vi.fn(async () => makeResponse('Lofted cleanly for four.'));
    setGeminiClientForTest({ models: { generateContent } });

    try {
      await prisma.match.create({
        data: {
          id: matchId,
          title: 'Idem Test',
          seriesName: 'Test',
          category: 'test',
          venue: 'Test',
          format: 'T20',
          oversLimit: 20,
          isDemo: false,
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
        data: { matchId, inningsNumber: 1, battingTeam: 'AAA', bowlingTeam: 'BBB', status: InningsStatus.active },
      });
      const ball = await prisma.ball.create({
        data: {
          matchId,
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
          shortCommentary: 'FOUR!',
        },
      });

      const params = {
        ballId: ball.id,
        matchId,
        seq: 1,
        ...sampleBall,
      };
      const first = await generateAndSaveCommentary(params);
      const second = await generateAndSaveCommentary(params);

      expect(first?.status).toBe(CommentaryStatus.generated);
      expect(second?.status).toBe(CommentaryStatus.generated);
      expect(generateContent).toHaveBeenCalledTimes(1);
    } finally {
      await prisma.match.deleteMany({ where: { id: matchId } });
    }
  });

  it('moderates chat with layered policy: Gemini classifier + Layer 1 safety fallback on errors/429', async () => {
    env.GEMINI_API_KEY = FAKE_KEY;
    const generateContent = vi.fn();
    setGeminiClientForTest({ models: { generateContent } });

    generateContent.mockResolvedValueOnce(makeResponse(JSON.stringify({ allowed: true })));
    const ok = await moderateChatMessage('What a cracking cover drive!');
    expect(ok.allowed).toBe(true);
    expect(ok.provider).toBe('gemini');

    generateContent.mockResolvedValueOnce(makeResponse(JSON.stringify({ allowed: false, reason: 'Harassment detected' })));
    const har = await moderateChatMessage('Leave this chat immediately loser');
    expect(har.allowed).toBe(false);
    expect(har.provider).toBe('gemini');

    generateContent.mockReset();
    const localBlocked = await moderateChatMessage('Go kill yourself');
    expect(localBlocked.allowed).toBe(false);
    expect(localBlocked.provider).toBe('safety-filter');
    expect(generateContent).not.toHaveBeenCalled();

    // Malformed JSON / wrong shape -> Layer 1 fallback allows polite cricket msg
    generateContent.mockResolvedValueOnce(makeResponse('not valid json'));
    const badJson = await moderateChatMessage('Great bowling');
    expect(badJson.allowed).toBe(true);
    expect(badJson.provider).toBe('safety-filter-fallback');
    expect(badJson.degraded).toBe(true);

    generateContent.mockResolvedValueOnce(makeResponse(JSON.stringify({ ok: true })));
    const wrongShape = await moderateChatMessage('Great bowling');
    expect(wrongShape.allowed).toBe(true);
    expect(wrongShape.provider).toBe('safety-filter-fallback');

    // HTTP 429 quota hit -> Layer 1 policy allows polite chat, STILL blocks abusive/XSS
    await clearRedisAiBudgetForTest();
    generateContent.mockRejectedValueOnce(Object.assign(new Error('Limit'), { status: 429 }));
    const rlLegit = await moderateChatMessage('Nice cover drive!');
    expect(rlLegit.allowed).toBe(true);
    expect(rlLegit.provider).toBe('safety-filter-fallback');

    const rlAbusive = await moderateChatMessage('You are an asshole');
    expect(rlAbusive.allowed).toBe(false);
    expect(rlAbusive.provider).toBe('safety-filter');

    const rlXss = await moderateChatMessage('<script>alert(1)</script>');
    expect(rlXss.allowed).toBe(false);
    expect(rlXss.provider).toBe('safety-filter');

    // Timeout -> Layer 1 fallback
    await clearRedisAiBudgetForTest();
    const abortErr = new Error('Timeout');
    abortErr.name = 'AbortError';
    generateContent.mockRejectedValueOnce(abortErr);
    const tLegit = await moderateChatMessage('Great bowling');
    expect(tLegit.allowed).toBe(true);
    expect(tLegit.provider).toBe('safety-filter-fallback');
  });

  it('answers all factual Ask the Match questions from DB facts and refuses unsupported ones', async () => {
    expect(buildDeterministicGroundedAnswer('What is the current score?', sampleFacts)).toContain('21/1');
    expect(buildDeterministicGroundedAnswer('Who is batting?', sampleFacts)).toContain('R. Sharma');
    expect(buildDeterministicGroundedAnswer('Who is batting?', sampleFacts)).toContain('V. Kohli');
    expect(buildDeterministicGroundedAnswer('Who is bowling?', sampleFacts)).toContain('M. Starc');
    expect(buildDeterministicGroundedAnswer('How many wickets have fallen?', sampleFacts)).toContain('1 wicket');
    expect(buildDeterministicGroundedAnswer('What is the current run rate?', sampleFacts)).toContain('10.5');
    expect(buildDeterministicGroundedAnswer('How many runs did R. Sharma score?', sampleFacts)).toContain('14 run(s)');
    expect(buildDeterministicGroundedAnswer('How many wickets did M. Starc take?', sampleFacts)).toContain('1/11');
    expect(buildDeterministicGroundedAnswer('What happened in the previous over?', sampleFacts)).toContain('Over 2');
    expect(buildDeterministicGroundedAnswer('What is the match result?', sampleFacts)).toContain('no final result yet');
    expect(buildDeterministicGroundedAnswer('How many runs did Unknown Player score?', sampleFacts)).toContain('could not find');

    for (const q of [
      'Who will win?',
      'What will happen in the next over?',
      'What is Kohli career average in World Cup 2019?',
      'Give me stats from another match',
    ]) {
      expect(buildDeterministicGroundedAnswer(q, sampleFacts).toLowerCase()).toMatch(/only answer|cannot/);
    }

    const doneFacts = { ...sampleFacts, status: 'completed', resultText: 'IND won by 5 wickets.' };
    expect(buildDeterministicGroundedAnswer('What is the match result?', doneFacts)).toContain('IND won by 5 wickets.');

    env.GEMINI_API_KEY = FAKE_KEY;
    setGeminiClientForTest({
      models: { generateContent: vi.fn().mockRejectedValue(Object.assign(new Error('Error'), { status: 500 })) },
    });
    const fallback = await answerMatchQuestion('Who is the top scorer?', sampleFacts);
    expect(fallback.grounded).toBe(true);
    expect(fallback.provider).toBe('verified-facts-fallback');
    expect(fallback.fallbackUsed).toBe(true);
    expect(fallback.answer).toContain('R. Sharma');
    expect(fallback.answer).not.toContain(FAKE_KEY);
  });
});
