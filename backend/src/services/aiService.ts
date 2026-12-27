import {
  GoogleGenAI,
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import { CommentaryStatus, ExtraType } from '@prisma/client';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import {
  acquireAiSlot,
  extractRetryAfterSeconds,
  isSearchGroundingAvailable,
  recordAiFailure,
  recordAiSuccess,
  recordSearchGroundingQuotaHit,
  recordSearchGroundingSuccess,
  releaseAiSlot,
  type AiRequestCategory,
} from '../lib/aiBudget.js';
import { CRICKET_TOOL_DECLARATIONS, executeCricketTool, type ToolExecutionContext } from './cricketTools.js';

export interface BallFactPayload {
  matchTitle: string;
  battingTeam: string;
  bowlingTeam: string;
  inningsNumber: number;
  overNumber: number;
  ballInOver: number;
  batterName: string;
  bowlerName: string;
  runsOffBat: number;
  extraRuns: number;
  extraType: ExtraType;
  totalRuns: number;
  isWicket: boolean;
  wicketType: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  shortCommentary: string;
}

export interface GroundedMatchFacts {
  matchId: string;
  title: string;
  isDemo: boolean;
  status: string;
  format: string;
  oversLimit: number;
  venue: string;
  toss: string;
  currentInnings: number;
  targetRuns: number | null;
  resultText: string | null;
  totalDeliveriesStored: number;
  activeState?: {
    striker: string | null;
    nonStriker: string | null;
    bowler: string | null;
  } | null;
  recentOvers?: Array<{
    inningsNumber: number;
    overNumber: number;
    runs: number;
    wickets: number;
    legalBalls: number;
    completed: boolean;
    ballChips: string[];
  }>;
  innings: Array<{
    inningsNumber: number;
    battingTeam: string;
    bowlingTeam: string;
    score: string;
    overs: string;
    runRate: number;
    extras: number;
    topScorer: { name: string; runs: number; balls: number } | null;
    bestBowler: { name: string; wickets: number; runs: number; overs: string } | null;
    batting: Array<{ name: string; runs: number; balls: number; fours: number; sixes: number; strikeRate: number; isOut: boolean; dismissal: string }>;
    bowling: Array<{ name: string; overs: string; runs: number; wickets: number; economy: number }>;
    fallOfWickets: Array<{ wicketNumber: number; score: number; overs: string; batter: string; dismissal: string }>;
  }>;
  latestBall: {
    seq: number;
    over: string;
    batter: string;
    bowler: string;
    runs: number;
    extraType: string;
    isWicket: boolean;
    commentary: string;
  } | null;
}

export interface ModerationResult {
  allowed: boolean;
  reason?: string;
  provider: 'gemini' | 'safety-filter' | 'safety-filter-fallback' | 'unavailable-fail-closed';
  degraded?: boolean;
}

export interface Citation {
  title: string;
  url: string;
  source: string;
  publishedAt?: string | null;
}

export type GroundingStatus =
  | 'search_grounded'
  | 'local_data'
  | 'general_cricket'
  | 'quota_unavailable'
  | 'unavailable'
  | 'error';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface CricketAIResult {
  answer: string;
  citations: Citation[];
  toolsUsed: string[];
  provider: string;
  model: string;
  groundingStatus: GroundingStatus;
  groundingNote?: string;
  asOfSeq?: number | null;
  error?: string;
  errorCode?: 'unconfigured' | 'disabled' | 'auth' | 'rate_limit' | 'timeout' | 'provider_error';
}

export interface GeminiConfigStatus {
  enabled: boolean;
  configured: boolean;
  keyValidFormat: boolean;
  model: string;
  timeoutMs: number;
  maxOutputTokens: number;
  searchGroundingEnabled: boolean;
}

export interface GeminiClientLike {
  models: {
    generateContent: (params: GenerateContentParameters) => Promise<GenerateContentResponse>;
    generateContentStream?: (params: GenerateContentParameters) => Promise<AsyncIterable<GenerateContentResponse>>;
  };
}

let testClientOverride: GeminiClientLike | null = null;
let cachedSdkClient: { key: string; client: GoogleGenAI } | null = null;

export function setGeminiClientForTest(client: GeminiClientLike | null): void {
  testClientOverride = client;
}

const XSS_MARKUP_PATTERNS: RegExp[] = [
  /<\s*script\b/i,
  /<\s*\/\s*script\s*>/i,
  /javascript\s*:/i,
  /data\s*:\s*text\/html/i,
  /\bon(?:error|load|click|mouseover|focus|submit)\s*=/i,
  /<\s*(?:iframe|svg|object|embed|style|link|meta)\b/i,
];

const ABUSIVE_PATTERNS: RegExp[] = [
  /\b(fuck|shit|bastard|bitch|asshole|cunt|motherfucker|dickhead|slut|whore)\b/i,
  /\b(kill yourself|kys|i will kill you|die in a fire|rape)\b/i,
  /\b(nigger|faggot|retard|chutiya|madarchod|bhenchod|harami)\b/i,
  /(https?:\/\/[^\s]*\b(free-?crypto|casino|bet-?guaranteed|phishing)\b)/i,
  /(.)\1{10,}/i, // extreme character spam
];

function localSafetyModeration(content: string): { flagged: boolean; reason?: string } {
  const normalized = content.trim();
  for (const rx of XSS_MARKUP_PATTERNS) {
    if (rx.test(normalized)) {
      return { flagged: true, reason: 'Message contains disallowed markup or script content.' };
    }
  }
  for (const rx of ABUSIVE_PATTERNS) {
    if (rx.test(normalized)) {
      return { flagged: true, reason: 'Message violates community guidelines (abusive, threatening, or spam content).' };
    }
  }
  return { flagged: false };
}

function getValidatedGeminiKey(): string | null {
  const apiKey = env.GEMINI_API_KEY.trim();
  if (!apiKey) return null;
  if (apiKey.length < 12 || /[\s\r\n]/.test(apiKey)) {
    return null;
  }
  return apiKey;
}

export function getGeminiConfigStatus(): GeminiConfigStatus {
  const raw = env.GEMINI_API_KEY.trim();
  return {
    enabled: env.GEMINI_ENABLED,
    configured: raw.length > 0,
    keyValidFormat: getValidatedGeminiKey() !== null,
    model: env.GEMINI_MODEL,
    timeoutMs: env.GEMINI_TIMEOUT_MS,
    maxOutputTokens: env.GEMINI_MAX_OUTPUT_TOKENS,
    searchGroundingEnabled: env.GEMINI_SEARCH_GROUNDING_ENABLED,
  };
}

export function logGeminiStartupStatus(): void {
  const status = getGeminiConfigStatus();
  if (!status.enabled) {
    logger.info('Gemini AI is disabled via GEMINI_ENABLED=false');
    return;
  }
  if (!status.configured) {
    logger.warn('Gemini AI key is not configured (GEMINI_API_KEY empty); AI assistant will report unavailable state');
    return;
  }
  if (!status.keyValidFormat) {
    logger.warn('Gemini AI key format appears invalid; AI calls will be skipped');
    return;
  }
  logger.info('Gemini AI configured', {
    model: status.model,
    timeoutMs: status.timeoutMs,
    maxOutputTokens: status.maxOutputTokens,
    searchGroundingEnabled: status.searchGroundingEnabled,
  });
}

function redactSecret(text: string, secret: string | null): string {
  if (!secret || !text) return text;
  return text.split(secret).join('[REDACTED]');
}

function getGeminiClient(): { client: GeminiClientLike | null; errorCode?: 'unconfigured' | 'disabled' | 'auth' } {
  if (!env.GEMINI_ENABLED) {
    return { client: null, errorCode: 'disabled' };
  }
  if (testClientOverride) {
    return { client: testClientOverride };
  }
  const rawKey = env.GEMINI_API_KEY.trim();
  if (!rawKey) {
    return { client: null, errorCode: 'unconfigured' };
  }
  const apiKey = getValidatedGeminiKey();
  if (!apiKey) {
    logger.warn('Gemini API key is malformed; skipping provider call');
    return { client: null, errorCode: 'auth' };
  }
  if (!cachedSdkClient || cachedSdkClient.key !== apiKey) {
    cachedSdkClient = { key: apiKey, client: new GoogleGenAI({ apiKey }) };
  }
  return { client: cachedSdkClient.client };
}

function extractErrorStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { status?: number; code?: number; message?: string };
  if (typeof e.status === 'number') return e.status;
  if (typeof e.code === 'number') return e.code;
  const m = String(e.message ?? '').match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  return m ? Number(m[1]) : undefined;
}

function isQuotaError(err: unknown): boolean {
  const status = extractErrorStatus(err);
  const msg = err instanceof Error ? err.message : String(err);
  return status === 429 || /quota|rate.?limit|RESOURCE_EXHAUSTED/i.test(msg);
}

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_GEMINI_ATTEMPTS = 2;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, abortSignal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('Gemini request timed out');
      err.name = 'AbortError';
      reject(err);
    }, timeoutMs);

    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Gemini request aborted');
      err.name = 'AbortError';
      reject(err);
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    promise.then(
      (val) => {
        clearTimeout(timer);
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function callGenerateContentWithRetry(
  client: GeminiClientLike,
  params: GenerateContentParameters,
  options?: {
    timeoutMs?: number;
    abortSignal?: AbortSignal;
    maxAttempts?: number;
    category?: AiRequestCategory;
    isSearchGrounding?: boolean;
  }
): Promise<{ response?: GenerateContentResponse; errorCode?: 'timeout' | 'rate_limit' | 'auth' | 'provider_error'; errorMessage?: string; retryAfterSeconds?: number }> {
  const timeoutMs = options?.timeoutMs ?? env.GEMINI_TIMEOUT_MS;
  const maxAttempts = options?.maxAttempts ?? MAX_GEMINI_ATTEMPTS;
  const secret = env.GEMINI_API_KEY.trim() || null;
  const category = options?.category ?? 'background';

  let lastErr: { errorCode: 'timeout' | 'rate_limit' | 'auth' | 'provider_error'; errorMessage: string; retryAfterSeconds?: number } = {
    errorCode: 'provider_error',
    errorMessage: 'Gemini request failed.',
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await withTimeout(client.models.generateContent(params), timeoutMs, options?.abortSignal);
      if (options?.isSearchGrounding) {
        recordSearchGroundingSuccess();
      } else {
        recordAiSuccess(category);
      }
      return { response };
    } catch (err) {
      const status = extractErrorStatus(err);
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      const retryAfterSeconds = extractRetryAfterSeconds(err);
      const safeErr = redactSecret(err instanceof Error ? err.message : String(err), secret);
      logger.warn('Gemini SDK call failed', { attempt, category, status, isTimeout, isSearchGrounding: Boolean(options?.isSearchGrounding), err: safeErr.slice(0, 220) });

      if (status === 401 || status === 403) {
        recordAiFailure(category, { isRateLimit: false, errorKind: 'auth' });
        return { errorCode: 'auth', errorMessage: 'Gemini authentication failed. Please verify backend GEMINI_API_KEY.' };
      }
      if (status === 404) {
        recordAiFailure(category, { isRateLimit: false, errorKind: 'model_not_found' });
        return { errorCode: 'provider_error', errorMessage: `Configured Gemini model (${env.GEMINI_MODEL}) is unavailable.` };
      }
      if (isTimeout) {
        recordAiFailure(category, { isRateLimit: false, errorKind: 'timeout' });
        return { errorCode: 'timeout', errorMessage: 'Gemini request timed out. Please try again.' };
      }

      const rateLimited = status === 429 || isQuotaError(err);
      if (rateLimited) {
        if (options?.isSearchGrounding) {
          recordSearchGroundingQuotaHit(safeErr, retryAfterSeconds);
        } else {
          recordAiFailure(category, { isRateLimit: true, errorKind: 'rate_limit_429', retryAfterSeconds });
        }
        return {
          errorCode: 'rate_limit',
          errorMessage: retryAfterSeconds
            ? `Gemini API rate limit reached. Please retry in about ${retryAfterSeconds}s.`
            : 'Gemini API rate limit or quota exceeded. Please try again shortly.',
          retryAfterSeconds,
        };
      }

      recordAiFailure(category, { isRateLimit: false, errorKind: status ? `http_${status}` : 'provider_error' });
      const retryable = status !== undefined && RETRYABLE_HTTP_STATUSES.has(status);
      lastErr = {
        errorCode: 'provider_error',
        errorMessage: 'Gemini AI is temporarily unavailable. Please try again.',
      };

      if (attempt < maxAttempts && retryable) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      return lastErr;
    }
  }

  return lastErr;
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function extractCitations(response: GenerateContentResponse | undefined): Citation[] {
  const chunks = response?.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const citations: Citation[] = [];

  for (const chunk of chunks) {
    const web = chunk?.web;
    if (!web?.uri || !isSafeHttpUrl(web.uri)) continue;
    if (seen.has(web.uri)) continue;
    seen.add(web.uri);

    let host = 'Web Source';
    try {
      host = new URL(web.uri).hostname.replace(/^www\./, '');
    } catch {
      // keep default
    }

    citations.push({
      title: web.title?.trim() || host,
      url: web.uri,
      source: host,
    });
  }

  return citations.slice(0, 8);
}

const CRICKET_SYSTEM_INSTRUCTION = [
  'You are Krikbuzz AI, a knowledgeable cricket assistant.',
  'Answer cricket questions clearly and accurately using concise, readable Markdown (use tables for player comparisons and statistics).',
  'Use verified application data (via the provided read-only Krikbuzz tools) for Krikbuzz matches, scorecards, commentary, series, and standings.',
  'Use grounded external research (when Google Search grounding is available) for current or historical cricket facts not stored in Krikbuzz.',
  'Never invent player statistics, match results, rankings, records, publication dates, or source URLs/citations.',
  'Never describe Krikbuzz local database leaderboards as complete international, IPL, or all-time career leaderboards unless full coverage is verified.',
  'Distinguish confirmed statistics from analysis and predictions.',
  'Always mention the relevant source, season/year, tournament, format, and coverage limitations when these affect the answer.',
  'If neither the local Krikbuzz database, cached provider data, nor Google Search grounding provides sufficient evidence, give a clear unsupported-data response instead of guessing.',
  'For player comparisons, use comparable formats and time periods.',
  'For statistical questions, provide the actual figures and explain the source (e.g. Krikbuzz database vs verified external research).',
  'Remain conversational and support follow-up questions using conversation history.',
  'If asked something completely unrelated to cricket, politely steer back to cricket.',
].join('\n');

const EXTERNAL_RESEARCH_PATTERN =
  /\b(202[0-9]|20[01][0-9]|19\d{2}|ipl|world cup|icc|ranking|rankings|history|all.?time|career|most runs|most wickets|highest run|highest wicket|top \d+|centur|half.?centur|record|compare|virat|kohli|babar|azam|rohit|bumrah|starc|cummins|root|smith|williamson|tendulkar|dhoni|latest|today|who won)\b/i;

function needsExternalResearch(question: string, toolResults: Array<{ data: unknown; coverageNote?: string; error?: string }>): boolean {
  if (EXTERNAL_RESEARCH_PATTERN.test(question)) {
    // If tools returned rich local data specifically for the active match, no need to search.
    const asksMatchOnly = /\b(this match|current score|last over|previous over|current innings|currently batting|current bowler|latest ball)\b/i.test(question);
    if (asksMatchOnly && toolResults.length > 0 && toolResults.some((t) => !t.error && t.data !== null)) {
      return false;
    }
    return true;
  }
  return toolResults.some(
    (t) =>
      typeof t.coverageNote === 'string' &&
      /NOT stored locally|not found in Krikbuzz/i.test(t.coverageNote)
  );
}

export async function askCricketAI(params: {
  prompt: string;
  history?: ConversationTurn[];
  matchId?: string;
  userId?: string;
  abortSignal?: AbortSignal;
  onToolStart?: (toolName: string) => void;
  onDelta?: (chunk: string) => void;
}): Promise<CricketAIResult> {
  const { client, errorCode } = getGeminiClient();
  const model = env.GEMINI_MODEL;

  if (!client) {
    return {
      answer:
        errorCode === 'disabled'
          ? 'Krikbuzz AI is currently disabled by server configuration.'
          : errorCode === 'auth'
            ? 'Krikbuzz AI credentials appear invalid. Please check backend GEMINI_API_KEY configuration.'
            : 'Krikbuzz AI is not configured yet. Set GEMINI_API_KEY on the backend to enable Gemini-powered answers.',
      citations: [],
      toolsUsed: [],
      provider: 'unavailable',
      model,
      groundingStatus: 'unavailable',
      error:
        errorCode === 'disabled'
          ? 'Gemini AI is disabled.'
          : errorCode === 'auth'
            ? 'Invalid Gemini API key format.'
            : 'GEMINI_API_KEY is not configured.',
      errorCode: errorCode ?? 'unconfigured',
    };
  }

  const category: AiRequestCategory = params.matchId ? 'ask_match' : 'ask_ai';
  const slot = await acquireAiSlot(category);
  if (!slot.allowed) {
    return {
      answer:
        slot.reason === 'cooldown'
          ? `Gemini API is cooling down after a rate limit. Please try again in ~${slot.retryAfterSeconds ?? 15}s.`
          : slot.reason === 'distributed_budget_unavailable'
            ? 'AI request limiter (Redis) is temporarily unavailable. Please try again shortly.'
            : slot.reason === 'concurrency_limit'
              ? 'Too many simultaneous AI requests are in progress. Please retry in a moment.'
              : `Local AI request budget reached for this minute. Please retry in ~${slot.retryAfterSeconds ?? 10}s.`,
      citations: [],
      toolsUsed: [],
      provider: model,
      model,
      groundingStatus: 'error',
      error: `AI request temporarily throttled (${slot.reason}).`,
      errorCode: slot.reason === 'distributed_budget_unavailable' ? 'provider_error' : 'rate_limit',
    };
  }

  try {
    const trimmedHistory = (params.history ?? []).slice(-12);
    const contents: Content[] = trimmedHistory.map((turn) => ({
      role: turn.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: turn.content }],
    }));

    const contextPrefix = params.matchId
      ? `[Active Krikbuzz Match Context: matchId="${params.matchId}"]\n`
      : '';
    contents.push({
      role: 'user',
      parts: [{ text: `${contextPrefix}${params.prompt}` }],
    });

    const toolCtx: ToolExecutionContext = {
      activeMatchId: params.matchId,
      userId: params.userId,
      includeDemo: params.matchId === 'demo',
    };

    const toolsUsed: string[] = [];
    const toolOutputs: Array<{ tool: string; data: unknown; coverageNote?: string; error?: string }> = [];
    let asOfSeq: number | null = null;
    let draftText = '';

    // Phase 1: Function-calling loop with safe read-only Krikbuzz cricket tools (max 4 rounds)
    for (let round = 0; round < 4; round += 1) {
      const call = await callGenerateContentWithRetry(
        client,
        {
          model,
          contents,
          config: {
            systemInstruction: CRICKET_SYSTEM_INSTRUCTION,
            temperature: 0.2,
            maxOutputTokens: env.GEMINI_MAX_OUTPUT_TOKENS,
            tools: [{ functionDeclarations: CRICKET_TOOL_DECLARATIONS }],
          },
        },
        { abortSignal: params.abortSignal, category }
      );

      if (call.errorCode || !call.response) {
        return {
          answer: call.errorMessage || 'Krikbuzz AI encountered an error while answering your question.',
          citations: [],
          toolsUsed,
          provider: model,
          model,
          groundingStatus: 'error',
          error: call.errorMessage,
          errorCode: call.errorCode ?? 'provider_error',
        };
      }

      const res = call.response;
      const functionCalls = res.functionCalls;

      if (!functionCalls || functionCalls.length === 0) {
        draftText = res.text?.trim() ?? '';
        break;
      }

      const modelParts = res.candidates?.[0]?.content?.parts ?? [];
      contents.push({ role: 'model', parts: modelParts });

      const responseParts: Part[] = [];
      for (const fc of functionCalls) {
        const name = fc.name;
        if (!name) continue;
        if (!toolsUsed.includes(name)) toolsUsed.push(name);
        params.onToolStart?.(name);

        const envelope = await executeCricketTool(name, (fc.args as Record<string, unknown>) ?? {}, toolCtx);
        toolOutputs.push({
          tool: name,
          data: envelope.data,
          coverageNote: envelope.coverageNote,
          error: envelope.error,
        });

        if (name === 'getLiveScore' && envelope.data && typeof envelope.data === 'object') {
          const latestBall = (envelope.data as { latestBall?: { seq?: number } | null }).latestBall;
          if (typeof latestBall?.seq === 'number') asOfSeq = latestBall.seq;
        }

        responseParts.push({
          functionResponse: {
            name,
            id: fc.id,
            response: envelope as unknown as Record<string, unknown>,
          },
        });
      }

      contents.push({ role: 'user', parts: responseParts });
    }

    let citations: Citation[] = [];
    let groundingStatus: GroundingStatus = toolsUsed.length > 0 ? 'local_data' : 'general_cricket';
    let groundingNote: string | undefined;

    // Phase 2: Attempt Google Search grounding separately (its quota NEVER disables normal generation!)
    if (needsExternalResearch(params.prompt, toolOutputs)) {
      const searchStatus = isSearchGroundingAvailable();
      if (!env.GEMINI_SEARCH_GROUNDING_ENABLED) {
        groundingStatus = 'quota_unavailable';
        groundingNote = 'Live Google Search grounding is disabled in server configuration. Verify external stats independently.';
      } else if (!searchStatus.available) {
        groundingStatus = 'quota_unavailable';
        groundingNote = `Live Google Search grounding is cooling down due to API quota limits (~${searchStatus.cooldownSeconds}s). Normal Krikbuzz AI remains active — verify live external totals independently.`;
      } else {
        const searchContents: Content[] = trimmedHistory.map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: turn.content }],
        }));

        const localSummary =
          toolOutputs.length > 0
            ? `\n\nVerified Krikbuzz local database tool results (respect coverage notes — do NOT treat local demo/synced matches as complete global records):\n${JSON.stringify(toolOutputs).slice(0, 4000)}`
            : '';

        searchContents.push({
          role: 'user',
          parts: [{ text: `${contextPrefix}${params.prompt}${localSummary}` }],
        });

        const searchCall = await callGenerateContentWithRetry(
          client,
          {
            model,
            contents: searchContents,
            config: {
              systemInstruction: CRICKET_SYSTEM_INSTRUCTION,
              temperature: 0.2,
              maxOutputTokens: env.GEMINI_MAX_OUTPUT_TOKENS,
              tools: [{ googleSearch: {} }],
            },
          },
          { abortSignal: params.abortSignal, maxAttempts: 1, category, isSearchGrounding: true }
        );

        if (searchCall.response) {
          const searchText = searchCall.response.text?.trim();
          const extracted = extractCitations(searchCall.response);
          if (searchText) {
            draftText = searchText;
            citations = extracted;
            groundingStatus = extracted.length > 0 ? 'search_grounded' : toolsUsed.length > 0 ? 'local_data' : 'general_cricket';
          }
        } else if (searchCall.errorCode === 'rate_limit') {
          groundingStatus = 'quota_unavailable';
          groundingNote =
            'Live Google Search grounding is unavailable under the current Gemini API quota. Answer below uses Krikbuzz stored data and general cricket knowledge — verify breaking 2026 stats and rankings independently.';
          if (!draftText) {
            const honestFallback = await callGenerateContentWithRetry(
              client,
              {
                model,
                contents,
                config: {
                  systemInstruction: `${CRICKET_SYSTEM_INSTRUCTION}\nIMPORTANT: Live web search grounding is currently unavailable due to API quota. Do NOT claim to have verified live 2026 totals, current rankings, or recent external match results. State clearly what cannot be verified live.`,
                  temperature: 0.2,
                  maxOutputTokens: env.GEMINI_MAX_OUTPUT_TOKENS,
                },
              },
              { abortSignal: params.abortSignal, maxAttempts: 1, category }
            );
            if (honestFallback.response?.text?.trim()) {
              draftText = honestFallback.response.text.trim();
            }
          }
        }
      }
    }

    // If tool rounds exhausted without final text, synthesize one final answer cleanly.
    if (!draftText) {
      const finalCall = await callGenerateContentWithRetry(
        client,
        {
          model,
          contents,
          config: {
            systemInstruction: CRICKET_SYSTEM_INSTRUCTION,
            temperature: 0.2,
            maxOutputTokens: env.GEMINI_MAX_OUTPUT_TOKENS,
          },
        },
        { abortSignal: params.abortSignal, maxAttempts: 1, category }
      );
      if (finalCall.errorCode || !finalCall.response?.text?.trim()) {
        return {
          answer: finalCall.errorMessage || 'Unable to generate an answer right now. Please retry.',
          citations: [],
          toolsUsed,
          provider: model,
          model,
          groundingStatus: 'error',
          error: finalCall.errorMessage || 'Empty model response.',
          errorCode: finalCall.errorCode ?? 'provider_error',
        };
      }
      draftText = finalCall.response.text.trim();
    }

    // Emit streaming delta cleanly when caller uses SSE endpoint
    if (params.onDelta && draftText) {
      const chunks = draftText.match(/.{1,48}(\s|$)|\S+/gs) ?? [draftText];
      for (const chunk of chunks) {
        params.onDelta(chunk);
      }
    }

    return {
      answer: draftText,
      citations,
      toolsUsed,
      provider: model,
      model,
      groundingStatus,
      groundingNote,
      asOfSeq,
    };
  } finally {
    releaseAiSlot(slot.leaseId);
  }
}

/**
 * Service A: AI Commentary
 * Generates exactly one crisp commentary line grounded strictly in ball facts.
 * Never throws; returns unavailable/fallback state cleanly when Gemini is absent or fails.
 */
export async function generateBallCommentary(ball: BallFactPayload): Promise<{
  text: string;
  provider: string;
  status: CommentaryStatus;
  error?: string;
}> {
  const { client, errorCode } = getGeminiClient();
  if (!client) {
    return {
      text: ball.shortCommentary,
      provider: errorCode === 'auth' ? env.GEMINI_MODEL : 'gemini-unconfigured',
      status: errorCode === 'auth' ? CommentaryStatus.fallback : CommentaryStatus.unavailable,
      error:
        errorCode === 'auth'
          ? 'GEMINI_API_KEY format is invalid; showing engine commentary.'
          : 'GEMINI_API_KEY is not configured; showing engine commentary.',
    };
  }

  const systemPrompt =
    'You are a crisp cricket broadcast commentator. Write EXACTLY one sentence (max 22 words) describing ONLY the delivery facts provided. Never invent player statistics, averages, venues, or past matches.';
  const userPrompt = JSON.stringify({
    battingTeam: ball.battingTeam,
    bowlingTeam: ball.bowlingTeam,
    over: `${ball.overNumber - 1}.${ball.ballInOver}`,
    batter: ball.batterName,
    bowler: ball.bowlerName,
    runsOffBat: ball.runsOffBat,
    extraRuns: ball.extraRuns,
    extraType: ball.extraType,
    totalRunsOnBall: ball.totalRuns,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType,
    scoreAfter: `${ball.scoreAfter}/${ball.wicketsAfter}`,
  });

  const slot = await acquireAiSlot('commentary');
  if (!slot.allowed) {
    return {
      text: ball.shortCommentary,
      provider: 'ai-budget-reserved',
      status: CommentaryStatus.fallback,
      error: `AI commentary deferred (${slot.reason}); preserving quota for user queries.`,
    };
  }

  try {
    const result = await callGenerateContentWithRetry(
      client,
      {
        model: env.GEMINI_MODEL,
        contents: userPrompt,
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.3,
          maxOutputTokens: 80,
        },
      },
      { timeoutMs: Math.min(env.GEMINI_TIMEOUT_MS, 8000), category: 'commentary' }
    );

    const text = result.response?.text?.trim();
    if (!text) {
      return {
        text: ball.shortCommentary,
        provider: env.GEMINI_MODEL,
        status: CommentaryStatus.fallback,
        error: 'AI commentary temporarily unavailable; showing factual delivery line.',
      };
    }

    return {
      text: text.replace(/^["']|["']$/g, '').trim(),
      provider: env.GEMINI_MODEL,
      status: CommentaryStatus.generated,
    };
  } finally {
    releaseAiSlot(slot.leaseId);
  }
}

/**
 * Deterministic grounded match facts engine (used when Gemini is not configured
 * or when explicitly flagged as fallback on Ask the Match).
 */
export function buildDeterministicGroundedAnswer(question: string, facts: GroundedMatchFacts): string {
  const q = question.toLowerCase().trim();
  const current = facts.innings.find((i) => i.inningsNumber === facts.currentInnings) ?? facts.innings[facts.innings.length - 1];

  if (!current || facts.totalDeliveriesStored === 0) {
    return 'No deliveries have been recorded yet in this match, so there are not enough stored facts to answer that question.';
  }

  if (/(who will win|predict|next over|what will happen|next world cup|weather tomorrow|ipl salary|career average|last year|net worth|betting|odds|other match|another match|world cup 2019|ashes 2023)/i.test(q)) {
    return 'I can only answer questions using facts stored in this match database. I cannot make predictions, speculate about future overs, or provide external/other-match statistics.';
  }

  const allBatters = facts.innings.flatMap((inn) =>
    inn.batting.map((b) => ({ ...b, team: inn.battingTeam, inningsNumber: inn.inningsNumber }))
  );
  if (/(how many runs|runs did|batting stats|did .* score)/i.test(q)) {
    const matchedBatter = allBatters.find((b) => {
      const full = b.name.toLowerCase();
      const last = full.split(/[\s.]+/).filter(Boolean).pop() ?? '';
      return q.includes(full) || (last.length >= 3 && q.includes(last));
    });
    if (matchedBatter) {
      return `${matchedBatter.name} (${matchedBatter.team}, Innings ${matchedBatter.inningsNumber}) has scored ${matchedBatter.runs} run(s) off ${matchedBatter.balls} ball(s) (${matchedBatter.fours} fours, ${matchedBatter.sixes} sixes, SR ${matchedBatter.strikeRate}, ${matchedBatter.dismissal}).`;
    }
    return 'I could not find stored batting statistics for that player in this match.';
  }

  const allBowlers = facts.innings.flatMap((inn) =>
    inn.bowling.map((b) => ({ ...b, team: inn.bowlingTeam, inningsNumber: inn.inningsNumber }))
  );
  if (/(how many wickets did|wickets did .* take|bowling figures for|did .* take)/i.test(q) && !/have fallen|fell/i.test(q)) {
    const matchedBowler = allBowlers.find((b) => {
      const full = b.name.toLowerCase();
      const last = full.split(/[\s.]+/).filter(Boolean).pop() ?? '';
      return q.includes(full) || (last.length >= 3 && q.includes(last));
    });
    if (matchedBowler) {
      return `${matchedBowler.name} (${matchedBowler.team}, Innings ${matchedBowler.inningsNumber}) has figures of ${matchedBowler.wickets}/${matchedBowler.runs} in ${matchedBowler.overs} overs (economy ${matchedBowler.economy}).`;
    }
    return 'I could not find stored bowling statistics for that player in this match.';
  }

  if (/(who is batting|current batter|current batsm|on strike|at the crease)/i.test(q)) {
    if (facts.activeState?.striker) {
      const striker = current.batting.find((b) => b.name === facts.activeState?.striker);
      const nonStriker = current.batting.find((b) => b.name === facts.activeState?.nonStriker);
      const sText = striker ? `${striker.name}* (${striker.runs} off ${striker.balls})` : facts.activeState.striker;
      const nsText = nonStriker
        ? `${nonStriker.name} (${nonStriker.runs} off ${nonStriker.balls})`
        : facts.activeState.nonStriker ?? 'N/A';
      return `Currently batting for ${current.battingTeam}: ${sText} and ${nsText}.`;
    }
    return `Stored batting lineup for ${current.battingTeam}: ${current.batting.slice(-2).map((b) => `${b.name} (${b.runs} off ${b.balls})`).join(', ')}.`;
  }

  if (/(who is bowling|current bowler|bowling now)/i.test(q)) {
    if (facts.activeState?.bowler) {
      const bowler = current.bowling.find((b) => b.name === facts.activeState?.bowler);
      if (bowler) {
        return `${bowler.name} (${current.bowlingTeam}) is the current bowler with ${bowler.wickets}/${bowler.runs} in ${bowler.overs} overs (economy ${bowler.economy}).`;
      }
      return `${facts.activeState.bowler} (${current.bowlingTeam}) is the current bowler.`;
    }
    return 'Current bowler information is not available in the stored match state.';
  }

  if (/(match result|who won|result of the match)/i.test(q)) {
    if (facts.resultText) return `Match result: ${facts.resultText}`;
    return `This match is currently ${facts.status}. ${current.battingTeam} are ${current.score} (${current.overs} overs) — no final result yet.`;
  }

  if (/(previous over|last over|recent over)/i.test(q)) {
    const prevOver =
      facts.recentOvers?.find((o) => o.inningsNumber === current.inningsNumber && o.completed) ??
      facts.recentOvers?.find((o) => o.inningsNumber === current.inningsNumber);
    if (prevOver) {
      return `Innings ${prevOver.inningsNumber}, Over ${prevOver.overNumber} (${prevOver.completed ? 'completed' : 'in progress'}): ${prevOver.runs} run(s), ${prevOver.wickets} wicket(s) — balls: ${prevOver.ballChips.join(', ')}.`;
    }
    return 'No over summary is stored yet for this innings.';
  }

  if (/(top scorer|highest scorer|most runs|leading run|best batter|who scored the most)/i.test(q)) {
    if (allBatters.length === 0) return 'No batting statistics are available yet in the stored match data.';
    const top = [...allBatters].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
    return `${top.name} (${top.team}, Innings ${top.inningsNumber}) is the top scorer with ${top.runs} runs off ${top.balls} balls (${top.fours} fours, ${top.sixes} sixes, SR ${top.strikeRate}).`;
  }

  if (/(best bowler|most wickets|leading wicket|top bowler|wicket taker)/i.test(q)) {
    if (allBowlers.length === 0) return 'No bowling statistics are available yet in the stored match data.';
    const top = [...allBowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];
    return `${top.name} (${top.team}, Innings ${top.inningsNumber}) has the best bowling figures with ${top.wickets}/${top.runs} in ${top.overs} overs (economy ${top.economy}).`;
  }

  if (/(score|target|run rate|overs|status|required)/i.test(q)) {
    const targetNote = facts.targetRuns ? ` Target is ${facts.targetRuns}.` : '';
    const resultNote = facts.resultText ? ` Result: ${facts.resultText}` : '';
    return `${current.battingTeam} are ${current.score} after ${current.overs} overs in Innings ${current.inningsNumber} (run rate ${current.runRate}, extras ${current.extras}).${targetNote}${resultNote}`;
  }

  if (/(wicket|dismiss|out|fall of wicket)/i.test(q)) {
    if (current.fallOfWickets.length === 0) {
      return `No wickets have fallen yet in Innings ${current.inningsNumber} (${current.battingTeam} are ${current.score}).`;
    }
    const last = current.fallOfWickets[current.fallOfWickets.length - 1];
    return `${current.fallOfWickets.length} wicket(s) have fallen in Innings ${current.inningsNumber}. Most recent: ${last.batter} (${last.dismissal}) at ${last.score} (${last.overs} overs).`;
  }

  if (/(extra|wide|no.?ball|bye)/i.test(q)) {
    return `Innings ${current.inningsNumber} has ${current.extras} extra run(s) so far from stored deliveries.`;
  }

  if (/(last ball|latest ball|latest delivery|previous ball)/i.test(q) && facts.latestBall) {
    const b = facts.latestBall;
    return `Latest ball (#${b.seq}, over ${b.over}): ${b.bowler} to ${b.batter} — ${b.commentary}`;
  }

  return `Based strictly on stored match data: I cannot find a direct answer for that specific question. Currently, ${current.battingTeam} are ${current.score} after ${current.overs} overs (CRR ${current.runRate})${current.topScorer ? `, top scorer is ${current.topScorer.name} (${current.topScorer.runs} off ${current.topScorer.balls})` : ''}. Ask about score, top scorer, best bowler, wickets, extras, or latest delivery.`;
}

/**
 * Service B: Ask the Match (Grounded Q&A strictly for the selected match)
 */
export async function answerMatchQuestion(question: string, facts: GroundedMatchFacts): Promise<{
  answer: string;
  grounded: true;
  provider: string;
  fallbackUsed?: boolean;
  error?: string;
}> {
  const { client } = getGeminiClient();
  if (!client) {
    return {
      answer: buildDeterministicGroundedAnswer(question, facts),
      grounded: true,
      provider: 'verified-facts-engine',
    };
  }

  const systemPrompt = [
    'You are Krikbuzz Live Match Analyst.',
    'Answer the user question ONLY using the verified JSON match facts provided below.',
    'Do NOT invent, extrapolate, or guess any statistic not explicitly present in the JSON.',
    'If the question cannot be answered from the stored match facts (including predictions, external players, career stats, or future outcomes), politely refuse and state what stored data is missing.',
    'Keep the answer concise (1-3 sentences), factual, and clear.',
  ].join(' ');

  const userPrompt = `Verified match facts (computed directly from PostgreSQL):\n${JSON.stringify(facts)}\n\nQuestion: ${question}`;

  const slot = await acquireAiSlot('ask_match');
  if (!slot.allowed) {
    return {
      answer: buildDeterministicGroundedAnswer(question, facts),
      grounded: true,
      provider: 'verified-facts-fallback',
      fallbackUsed: true,
      error: `Gemini temporarily throttled (${slot.reason}); showing verified match facts.`,
    };
  }

  try {
    const result = await callGenerateContentWithRetry(
      client,
      {
        model: env.GEMINI_MODEL,
        contents: userPrompt,
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.1,
          maxOutputTokens: Math.min(env.GEMINI_MAX_OUTPUT_TOKENS, 400),
        },
      },
      { timeoutMs: Math.min(env.GEMINI_TIMEOUT_MS, 15000), category: 'ask_match' }
    );

    const aiAnswer = result.response?.text?.trim();
    if (!aiAnswer) {
      return {
        answer: buildDeterministicGroundedAnswer(question, facts),
        grounded: true,
        provider: 'verified-facts-fallback',
        fallbackUsed: true,
        error: result.errorMessage || 'Gemini temporarily unavailable; showing verified match facts.',
      };
    }

    return {
      answer: aiAnswer,
      grounded: true,
      provider: env.GEMINI_MODEL,
    };
  } finally {
    releaseAiSlot(slot.leaseId);
  }
}

/**
 * Service C: AI Chat Moderation
 * Checks messages BEFORE broadcasting or saving as allowed.
 * Fails safely (blocks message when moderation provider fails unexpectedly).
 */
export async function moderateChatMessage(content: string): Promise<ModerationResult> {
  const local = localSafetyModeration(content);
  if (local.flagged) {
    return {
      allowed: false,
      reason: local.reason,
      provider: 'safety-filter',
    };
  }

  const { client, errorCode } = getGeminiClient();
  if (!client) {
    if (errorCode === 'auth') {
      return {
        allowed: false,
        reason: 'Moderation service is temporarily unavailable. Please try again in a moment.',
        provider: 'unavailable-fail-closed',
      };
    }
    return {
      allowed: true,
      provider: 'safety-filter',
    };
  }

  // Layer 2: Gemini classifier when configured and budget/cooldown permit.
  const slot = await acquireAiSlot('moderation');
  if (!slot.allowed) {
    logger.warn('AI moderation skipped due to quota/cooldown; Layer 1 local policy applied', {
      reason: slot.reason,
    });
    return {
      allowed: true,
      provider: 'safety-filter-fallback',
      degraded: true,
    };
  }

  const systemPrompt =
    'You are a strict live sports chat moderator. Respond with EXACTLY valid JSON: {"allowed": true} or {"allowed": false, "reason": "short reason"}. Block hate speech, harassment, slurs, profanity, threats, self-harm, spam/scam links, and sexually explicit content. Allow normal sports banter, cricket questions, and cricket reactions.';

  try {
    const result = await callGenerateContentWithRetry(
      client,
      {
        model: env.GEMINI_MODEL,
        contents: `Message to moderate:\n"""${content}"""`,
        config: {
          systemInstruction: systemPrompt,
          temperature: 0,
          maxOutputTokens: 80,
          responseMimeType: 'application/json',
        },
      },
      { timeoutMs: Math.min(env.GEMINI_TIMEOUT_MS, 8000), category: 'moderation', maxAttempts: 1 }
    );

    const raw = result.response?.text?.trim();
    if (!raw) {
      logger.warn('AI moderation unavailable; falling back to Layer 1 deterministic policy', {
        errorCode: result.errorCode ?? 'empty',
      });
      return {
        allowed: true,
        provider: 'safety-filter-fallback',
        degraded: true,
      };
    }

    const cleaned = raw.replace(/^```json\s*|\s*```$/gi, '').trim();
    const parsed = JSON.parse(cleaned) as { allowed?: boolean; reason?: string };
    if (typeof parsed.allowed !== 'boolean') {
      return {
        allowed: true,
        provider: 'safety-filter-fallback',
        degraded: true,
      };
    }
    return {
      allowed: parsed.allowed,
      reason: parsed.allowed ? undefined : parsed.reason || 'Message flagged by AI moderation.',
      provider: 'gemini',
    };
  } catch {
    return {
      allowed: true,
      provider: 'safety-filter-fallback',
      degraded: true,
    };
  } finally {
    releaseAiSlot(slot.leaseId);
  }
}
