import type { Env } from '../types/env.js';
import type { AiRequestCategory } from '../types/realtime.js';
import { cacheGet, cacheSet } from '../utils/cache.js';
import {
  acquireAiSlot,
  getAiTelemetry,
  recordAiOutcome,
  releaseAiSlot,
} from '../utils/coordinator.js';
import { isSafeHttpUrl, redactSecret } from '../utils/http.js';
import type { GroundedMatchFacts } from './matchService.js';
import { executeCricketTool, type ToolExecutionContext, type ToolResultEnvelope } from './cricketTools.js';
import { classifyCricketIntent, type CricketIntent } from './aiIntentRouter.js';
import type { ExtraType } from './cricketEngine.js';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export type CommentaryStatus = 'pending' | 'generated' | 'fallback' | 'unavailable';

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

interface GeminiPart {
  text?: string;
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiRestResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    groundingMetadata?: {
      groundingChunks?: Array<{ web?: { uri?: string; title?: string } }>;
    };
  }>;
  error?: { code?: number; message?: string; status?: string };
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
  /\b(fuck(?:ing|er|ed|s)?|shit(?:ty|head)?|bastard|bitch(?:es|ing)?|asshole|cunt|motherfucker|dickhead|slut|whore)\b/i,
  /\b(kill yourself|kys|i will kill you|die in a fire|rape)\b/i,
  /\b(nigger|faggot|retard|chutiya|madarchod|bhenchod|harami)\b/i,
  /(https?:\/\/[^\s]*\b(free-?crypto|casino|bet-?guaranteed|phishing)\b)/i,
  /(.)\1{10,}/i,
];

export function localSafetyModeration(content: string): { flagged: boolean; reason?: string } {
  const normalized = content.trim();
  for (const rx of XSS_MARKUP_PATTERNS) {
    if (rx.test(normalized)) {
      return { flagged: true, reason: 'Message contains disallowed markup or script content.' };
    }
  }
  for (const rx of ABUSIVE_PATTERNS) {
    if (rx.test(normalized)) {
      return {
        flagged: true,
        reason: 'Message violates community guidelines (abusive, threatening, or spam content).',
      };
    }
  }
  return { flagged: false };
}

function getValidatedGeminiKey(env: Env): string | null {
  const apiKey = (env.GEMINI_API_KEY ?? '').trim();
  if (!apiKey) return null;
  if (apiKey.length < 12 || /[\s\r\n]/.test(apiKey)) return null;
  return apiKey;
}

export function getGeminiConfigStatus(env: Env): GeminiConfigStatus {
  const raw = (env.GEMINI_API_KEY ?? '').trim();
  return {
    enabled: env.GEMINI_ENABLED !== 'false',
    configured: raw.length > 0,
    keyValidFormat: getValidatedGeminiKey(env) !== null,
    model: env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    timeoutMs: Number(env.GEMINI_TIMEOUT_MS) || 30_000,
    maxOutputTokens: Number(env.GEMINI_MAX_OUTPUT_TOKENS) || 2048,
    searchGroundingEnabled: env.GEMINI_SEARCH_GROUNDING_ENABLED !== 'false',
  };
}

function extractTextFromResponse(res: GeminiRestResponse | undefined): string {
  const parts = res?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
    .trim();
}

function extractFunctionCalls(res: GeminiRestResponse | undefined): Array<{ id?: string; name: string; args?: Record<string, unknown> }> {
  const parts = res?.candidates?.[0]?.content?.parts ?? [];
  const calls: Array<{ id?: string; name: string; args?: Record<string, unknown> }> = [];
  for (const p of parts) {
    if (p.functionCall?.name) {
      calls.push({
        id: p.functionCall.id,
        name: p.functionCall.name,
        args: p.functionCall.args,
      });
    }
  }
  return calls;
}

export function extractCitations(response: GeminiRestResponse | undefined): Citation[] {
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
    citations.push({ title: web.title?.trim() || host, url: web.uri, source: host });
  }
  return citations.slice(0, 8);
}

function extractRetryAfterSeconds(res: Response, message: string): number | undefined {
  const header = res.headers.get('retry-after');
  if (header) {
    const n = Number(header);
    if (Number.isFinite(n) && n > 0) return Math.ceil(n);
  }
  const m = message.match(/retry[^\d]{0,15}(\d+(?:\.\d+)?)\s*s/i);
  return m ? Math.ceil(Number(m[1])) : undefined;
}

/**
 * Direct Gemini REST API call (zero `@google/genai` SDK overhead, native Workers `fetch()`).
 * Uses `x-goog-api-key` header so the API key never appears in URLs or logs.
 */
async function callGeminiRest(
  env: Env,
  body: Record<string, unknown>,
  options: {
    timeoutMs?: number;
    abortSignal?: AbortSignal;
    maxAttempts?: number;
    category: AiRequestCategory;
    isSearchGrounding?: boolean;
  }
): Promise<{
  response?: GeminiRestResponse;
  errorCode?: 'timeout' | 'rate_limit' | 'auth' | 'provider_error';
  errorMessage?: string;
  retryAfterSeconds?: number;
}> {
  const apiKey = getValidatedGeminiKey(env);
  if (!apiKey) {
    return { errorCode: 'auth', errorMessage: 'GEMINI_API_KEY is missing or malformed.' };
  }
  const model = env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const timeoutMs = options.timeoutMs ?? (Number(env.GEMINI_TIMEOUT_MS) || 30_000);
  const maxAttempts = options.maxAttempts ?? 2;

  let lastErr: { errorCode: 'timeout' | 'rate_limit' | 'auth' | 'provider_error'; errorMessage: string } = {
    errorCode: 'provider_error',
    errorMessage: 'Gemini request failed.',
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    if (options.abortSignal) {
      if (options.abortSignal.aborted) {
        clearTimeout(timer);
        return { errorCode: 'timeout', errorMessage: 'Gemini request aborted.' };
      }
      options.abortSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = redactSecret(await res.text().catch(() => ''), apiKey);
        const status = res.status;
        if (status === 401 || status === 403) {
          await recordAiOutcome(env, { category: options.category, ok: false, errorKind: 'auth' });
          return { errorCode: 'auth', errorMessage: 'Gemini authentication failed. Please verify backend GEMINI_API_KEY.' };
        }
        if (status === 404) {
          await recordAiOutcome(env, { category: options.category, ok: false, errorKind: 'model_not_found' });
          return { errorCode: 'provider_error', errorMessage: `Configured Gemini model (${model}) is unavailable.` };
        }
        if (status === 429 || /quota|rate.?limit|RESOURCE_EXHAUSTED/i.test(errText)) {
          const retryAfterSeconds = extractRetryAfterSeconds(res, errText);
          if (options.isSearchGrounding) {
            await recordAiOutcome(env, {
              category: options.category,
              ok: false,
              searchGroundingQuotaHit: true,
              searchGroundingError: errText.slice(0, 180),
              retryAfterSeconds,
            });
          } else {
            await recordAiOutcome(env, {
              category: options.category,
              ok: false,
              isRateLimit: true,
              errorKind: 'rate_limit_429',
              retryAfterSeconds,
            });
          }
          return {
            errorCode: 'rate_limit',
            errorMessage: retryAfterSeconds
              ? `Gemini API rate limit reached. Please retry in about ${retryAfterSeconds}s.`
              : 'Gemini API rate limit or quota exceeded. Please try again shortly.',
            retryAfterSeconds,
          };
        }

        await recordAiOutcome(env, { category: options.category, ok: false, errorKind: `http_${status}` });
        lastErr = {
          errorCode: 'provider_error',
          errorMessage: 'Gemini AI is temporarily unavailable. Please try again.',
        };
        if (attempt < maxAttempts && [500, 502, 503, 504].includes(status)) {
          await new Promise((r) => setTimeout(r, 250 * attempt));
          continue;
        }
        return lastErr;
      }

      const data = (await res.json()) as GeminiRestResponse;
      await recordAiOutcome(env, {
        category: options.category,
        ok: true,
        searchGrounded: Boolean(options.isSearchGrounding),
      });
      return { response: data };
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      await recordAiOutcome(env, {
        category: options.category,
        ok: false,
        errorKind: isTimeout ? 'timeout' : 'network_error',
      });
      if (isTimeout) {
        return { errorCode: 'timeout', errorMessage: 'Gemini request timed out. Please try again.' };
      }
      lastErr = {
        errorCode: 'provider_error',
        errorMessage: 'Gemini AI is temporarily unavailable. Please try again.',
      };
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 250 * attempt));
        continue;
      }
      return lastErr;
    } finally {
      clearTimeout(timer);
      if (options.abortSignal) options.abortSignal.removeEventListener('abort', onParentAbort);
    }
  }

  return lastErr;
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

function needsExternalResearch(
  question: string,
  toolResults: Array<{ data: unknown; coverageNote?: string; error?: string }>
): boolean {
  if (EXTERNAL_RESEARCH_PATTERN.test(question)) {
    const asksMatchOnly =
      /\b(this match|current score|last over|previous over|current innings|currently batting|current bowler|latest ball)\b/i.test(
        question
      );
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

export interface AiPerformanceMetrics {
  intent: CricketIntent;
  totalMs: number;
  ttfbMs: number | null;
  geminiCalls: number;
  toolCalls: number;
  dedupedToolCalls: number;
  toolsDeclared: number;
  cacheHit: boolean;
}

function stableStringify(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const obj = val as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

function canonicalToolKey(name: string, args: Record<string, unknown> | undefined): string {
  return `${name}:${stableStringify(args ?? {})}`;
}

export async function askCricketAI(
  env: Env,
  params: {
    prompt: string;
    history?: ConversationTurn[];
    matchId?: string;
    userId?: string;
    abortSignal?: AbortSignal;
    onToolStart?: (toolName: string) => void;
    onDelta?: (chunk: string) => void;
    onMetrics?: (metrics: AiPerformanceMetrics) => void;
  }
): Promise<CricketAIResult> {
  const cfg = getGeminiConfigStatus(env);
  const model = cfg.model;

  if (!cfg.enabled) {
    return {
      answer: 'Krikbuzz AI is currently disabled by server configuration.',
      citations: [],
      toolsUsed: [],
      provider: 'unavailable',
      model,
      groundingStatus: 'unavailable',
      error: 'Gemini AI is disabled.',
      errorCode: 'disabled',
    };
  }
  if (!cfg.configured) {
    return {
      answer: 'Krikbuzz AI is not configured yet. Set GEMINI_API_KEY on the backend to enable Gemini-powered answers.',
      citations: [],
      toolsUsed: [],
      provider: 'unavailable',
      model,
      groundingStatus: 'unavailable',
      error: 'GEMINI_API_KEY is not configured.',
      errorCode: 'unconfigured',
    };
  }
  if (!cfg.keyValidFormat) {
    return {
      answer: 'Krikbuzz AI credentials appear invalid. Please check backend GEMINI_API_KEY configuration.',
      citations: [],
      toolsUsed: [],
      provider: 'unavailable',
      model,
      groundingStatus: 'unavailable',
      error: 'Invalid Gemini API key format.',
      errorCode: 'auth',
    };
  }

  const startMs = Date.now();
  let ttfbMs: number | null = null;
  let geminiCalls = 0;
  let toolCallsCount = 0;
  let dedupedToolCalls = 0;

  const trimmedHistory = (params.history ?? []).slice(-12);
  const intentPlan = classifyCricketIntent(params.prompt, {
    hasActiveMatchId: Boolean(params.matchId),
    hasHistoryDb: Boolean(env.HISTORY_DB),
  });
  const emitMetrics = (cacheHit: boolean) => {
    params.onMetrics?.({
      intent: intentPlan.intent,
      totalMs: Date.now() - startMs,
      ttfbMs,
      geminiCalls,
      toolCalls: toolCallsCount,
      dedupedToolCalls,
      toolsDeclared: intentPlan.allowedTools.length,
      cacheHit,
    });
  };
  const emitDeltas = (text: string) => {
    if (!params.onDelta || !text) return;
    const chunks = text.match(/.{1,48}(\s|$)|\S+/gs) ?? [text];
    for (const chunk of chunks) {
      if (ttfbMs === null) ttfbMs = Date.now() - startMs;
      params.onDelta(chunk);
    }
  };

  // Safe isolate-local cache for stateless repeatable NON-LIVE queries only
  const canUseResponseCache = intentPlan.cacheTtlSeconds > 0 && trimmedHistory.length === 0;
  const responseCacheKey = `aians:v1:${intentPlan.intent}:${params.matchId ?? ''}:${params.prompt
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')}`;
  if (canUseResponseCache) {
    const cached = cacheGet<CricketAIResult>(responseCacheKey);
    if (cached && cached.groundingStatus !== 'error' && cached.groundingStatus !== 'unavailable') {
      emitDeltas(cached.answer);
      emitMetrics(true);
      return cached;
    }
  }

  // Fast-path for ambiguous/off-topic prompts with zero Gemini or DB round-trips
  if (intentPlan.intent === 'ambiguous_insufficient' && trimmedHistory.length === 0 && params.prompt.trim().split(/\s+/).length <= 2) {
    const quick: CricketAIResult = {
      answer: intentPlan.missingDataGuidance,
      citations: [],
      toolsUsed: [],
      provider: 'intent-router',
      model,
      groundingStatus: 'general_cricket',
    };
    emitDeltas(quick.answer);
    emitMetrics(false);
    return quick;
  }

  const category: AiRequestCategory = params.matchId ? 'ask_match' : 'ask_ai';
  const slot = await acquireAiSlot(env, category);
  if (!slot.allowed) {
    return {
      answer:
        slot.reason === 'cooldown'
          ? `Gemini API is cooling down after a rate limit. Please try again in ~${slot.retryAfterSeconds ?? 15}s.`
          : slot.reason === 'distributed_budget_unavailable'
            ? 'AI request limiter is temporarily unavailable. Please try again shortly.'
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
    const contents: GeminiContent[] = trimmedHistory.map((turn) => ({
      role: turn.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: turn.content }],
    }));

    const systemInstructionText = `${CRICKET_SYSTEM_INSTRUCTION}\n\n${intentPlan.systemGuidance}`;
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
    const turnToolCache = new Map<string, Promise<ToolResultEnvelope>>();
    let asOfSeq: number | null = null;
    let draftText = '';

    // Check Search grounding availability upfront for external-only intents (avoids wasted rounds)
    const shouldCheckSearch =
      intentPlan.needsExternalResearch || needsExternalResearch(params.prompt, []);
    const telemetry = shouldCheckSearch ? await getAiTelemetry(env).catch(() => null) : null;
    const groundingCoolingDown =
      !cfg.searchGroundingEnabled || Boolean(telemetry && telemetry.searchGroundingCooldownSeconds > 0);

    // Fast honest response for historical-only questions when external grounding is unavailable
    if (intentPlan.intent === 'historical_records' && intentPlan.allowedTools.length === 0 && groundingCoolingDown) {
      const result: CricketAIResult = {
        answer: intentPlan.missingDataGuidance,
        citations: [],
        toolsUsed: [],
        provider: model,
        model,
        groundingStatus: 'quota_unavailable',
        groundingNote: !cfg.searchGroundingEnabled
          ? 'Live Google Search grounding is disabled in server configuration.'
          : `Live Google Search grounding is cooling down due to API quota limits (~${telemetry?.searchGroundingCooldownSeconds ?? 0}s).`,
      };
      emitDeltas(result.answer);
      emitMetrics(false);
      return result;
    }

    // Phase 1: Scoped function-calling loop with dedup & parallel execution
    // Skip tool rounds completely when intent needs 0 tools (rules_general, historical_records, ambiguous)
    const maxRounds = intentPlan.allowedTools.length === 0 ? 1 : intentPlan.maxToolRounds;
    for (let round = 0; round < maxRounds; round += 1) {
      geminiCalls += 1;
      const callBody: Record<string, unknown> = {
        system_instruction: { parts: [{ text: systemInstructionText }] },
        contents,
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: cfg.maxOutputTokens,
        },
      };
      if (intentPlan.allowedTools.length > 0) {
        callBody.tools = [{ function_declarations: intentPlan.allowedTools }];
      }

      const call = await callGeminiRest(env, callBody, { abortSignal: params.abortSignal, category });

      if (call.errorCode || !call.response) {
        emitMetrics(false);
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

      const functionCalls = extractFunctionCalls(call.response);
      if (functionCalls.length === 0 || intentPlan.allowedTools.length === 0) {
        draftText = extractTextFromResponse(call.response);
        break;
      }

      const modelParts = call.response.candidates?.[0]?.content?.parts ?? [];
      contents.push({ role: 'model', parts: modelParts });

      // Execute independent read-only tool calls in parallel, deduplicating equivalent args within this turn
      const allowedSet = new Set(intentPlan.allowedToolNames);
      const executions = await Promise.all(
        functionCalls.map(async (fc) => {
          if (!allowedSet.has(fc.name)) {
            return {
              fc,
              envelope: {
                tool: fc.name,
                source: 'intent-router',
                dataTimestamp: new Date().toISOString(),
                data: null,
                error: `Tool ${fc.name} skipped as outside ${intentPlan.intent} scope.`,
              } as ToolResultEnvelope,
              deduped: true,
            };
          }
          const key = canonicalToolKey(fc.name, fc.args);
          const existingPromise = turnToolCache.get(key);
          if (existingPromise) {
            dedupedToolCalls += 1;
            const envelope = await existingPromise;
            return { fc, envelope, deduped: true };
          }
          if (!toolsUsed.includes(fc.name)) toolsUsed.push(fc.name);
          params.onToolStart?.(fc.name);
          toolCallsCount += 1;
          const promise = executeCricketTool(env, fc.name, fc.args ?? {}, toolCtx).then((rawEnvelope) =>
            rawEnvelope && typeof rawEnvelope === 'object'
              ? rawEnvelope
              : {
                  tool: fc.name,
                  source: 'krikbuzz-tools',
                  dataTimestamp: new Date().toISOString(),
                  data: null,
                  error: 'Malformed tool result.',
                }
          );
          turnToolCache.set(key, promise);
          const envelope = await promise;
          return { fc, envelope, deduped: false };
        })
      );

      const responseParts: GeminiPart[] = [];
      for (const { fc, envelope, deduped } of executions) {
        if (!deduped) {
          toolOutputs.push({
            tool: fc.name,
            data: envelope.data,
            coverageNote: envelope.coverageNote,
            error: envelope.error,
          });
        }

        if (fc.name === 'getLiveScore' && envelope.data && typeof envelope.data === 'object') {
          const latestBall = (envelope.data as { latestBall?: { seq?: number } | null }).latestBall;
          if (typeof latestBall?.seq === 'number') asOfSeq = latestBall.seq;
        }

        responseParts.push({
          functionResponse: {
            ...(fc.id ? { id: fc.id } : {}),
            name: fc.name,
            response: envelope as unknown as Record<string, unknown>,
          },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
    }

    let citations: Citation[] = [];
    let groundingStatus: GroundingStatus = toolsUsed.length > 0 ? 'local_data' : 'general_cricket';
    let groundingNote: string | undefined;

    // Phase 2: Attempt Google Search grounding independently only when needed
    if (intentPlan.needsExternalResearch || needsExternalResearch(params.prompt, toolOutputs)) {
      if (!cfg.searchGroundingEnabled) {
        groundingStatus = 'quota_unavailable';
        groundingNote =
          'Live Google Search grounding is disabled in server configuration. Verify external stats independently.';
      } else if (telemetry && telemetry.searchGroundingCooldownSeconds > 0) {
        groundingStatus = 'quota_unavailable';
        groundingNote = `Live Google Search grounding is cooling down due to API quota limits (~${telemetry.searchGroundingCooldownSeconds}s). Normal Krikbuzz AI remains active — verify live external totals independently.`;
      } else {
        const searchContents: GeminiContent[] = trimmedHistory.map((turn) => ({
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

        geminiCalls += 1;
        const searchCall = await callGeminiRest(
          env,
          {
            system_instruction: { parts: [{ text: systemInstructionText }] },
            contents: searchContents,
            generationConfig: {
              temperature: 0.2,
              maxOutputTokens: cfg.maxOutputTokens,
            },
            tools: [{ google_search: {} }],
          },
          { abortSignal: params.abortSignal, maxAttempts: 1, category, isSearchGrounding: true }
        );

        if (searchCall.response) {
          const searchText = extractTextFromResponse(searchCall.response);
          const extracted = extractCitations(searchCall.response);
          if (searchText) {
            draftText = searchText;
            citations = extracted;
            groundingStatus =
              extracted.length > 0 ? 'search_grounded' : toolsUsed.length > 0 ? 'local_data' : 'general_cricket';
          }
        } else if (searchCall.errorCode === 'rate_limit') {
          groundingStatus = 'quota_unavailable';
          groundingNote =
            'Live Google Search grounding is unavailable under the current Gemini API quota. Answer below uses Krikbuzz stored data and general cricket knowledge — verify breaking 2026 stats and rankings independently.';
          if (!draftText && intentPlan.missingDataGuidance && toolOutputs.length === 0) {
            draftText = intentPlan.missingDataGuidance;
          } else if (!draftText) {
            geminiCalls += 1;
            const honestFallback = await callGeminiRest(
              env,
              {
                system_instruction: {
                  parts: [
                    {
                      text: `${systemInstructionText}\nIMPORTANT: Live web search grounding is currently unavailable due to API quota. Do NOT claim to have verified live 2026 totals, current rankings, or recent external match results. State clearly what cannot be verified live.`,
                    },
                  ],
                },
                contents: [
                  ...trimmedHistory.map((turn) => ({
                    role: turn.role === 'assistant' ? 'model' : 'user',
                    parts: [{ text: turn.content }],
                  }) as GeminiContent),
                  { role: 'user', parts: [{ text: `${contextPrefix}${params.prompt}${localSummary}` }] },
                ],
                generationConfig: {
                  temperature: 0.2,
                  maxOutputTokens: cfg.maxOutputTokens,
                },
              },
              { abortSignal: params.abortSignal, maxAttempts: 1, category }
            );
            const fallbackText = extractTextFromResponse(honestFallback.response);
            if (fallbackText) draftText = fallbackText;
          }
        }
      }
    }

    if (!draftText) {
      const synthesisContents: GeminiContent[] = trimmedHistory.map((turn) => ({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.content }],
      }));
      const toolContextJson =
        toolOutputs.length > 0
          ? `\n\nVerified Krikbuzz database tool results (use ONLY these facts; never invent missing scores, players, or stats; state clearly if data is insufficient):\n${JSON.stringify(toolOutputs).slice(0, 6000)}`
          : '';
      synthesisContents.push({
        role: 'user',
        parts: [{ text: `${contextPrefix}${params.prompt}${toolContextJson}` }],
      });

      geminiCalls += 1;
      const finalCall = await callGeminiRest(
        env,
        {
          system_instruction: {
            parts: [
              {
                text: `${systemInstructionText}\nIMPORTANT: Do NOT emit tool calls. Respond directly in clear text using only verified facts provided.`,
              },
            ],
          },
          contents: synthesisContents,
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: cfg.maxOutputTokens,
          },
        },
        { abortSignal: params.abortSignal, maxAttempts: 1, category }
      );
      const finalText = extractTextFromResponse(finalCall.response);
      if (finalText) {
        draftText = finalText;
      } else if (toolOutputs.length > 0) {
        draftText = buildToolSummaryFallback(toolOutputs);
        groundingStatus = groundingStatus === 'quota_unavailable' ? 'quota_unavailable' : 'local_data';
        groundingNote =
          groundingNote ??
          'Narrative AI synthesis returned an empty response after tool execution; showing verified Krikbuzz database records directly.';
      } else {
        emitMetrics(false);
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
    }

    const result: CricketAIResult = {
      answer: draftText,
      citations,
      toolsUsed,
      provider: model,
      model,
      groundingStatus,
      groundingNote,
      asOfSeq,
    };

    if (canUseResponseCache && groundingStatus !== 'quota_unavailable') {
      cacheSet(responseCacheKey, result, intentPlan.cacheTtlSeconds);
    }

    emitDeltas(draftText);
    emitMetrics(false);
    return result;
  } finally {
    await releaseAiSlot(env, slot.leaseId);
  }
}

export function buildToolSummaryFallback(
  toolOutputs: Array<{ tool: string; data: unknown; coverageNote?: string; error?: string }>
): string {
  const lines: string[] = [];
  const notes = new Set<string>();

  for (const out of toolOutputs) {
    if (out.coverageNote) notes.add(out.coverageNote);
    if (out.error) {
      lines.push(`- ${out.tool}: unavailable (${out.error})`);
      continue;
    }
    if (out.data === null || out.data === undefined) continue;

    if (out.tool === 'searchMatches' && Array.isArray(out.data)) {
      if (out.data.length === 0) {
        lines.push('- No matching stored matches were found in the Krikbuzz database.');
      } else {
        const items = out.data.slice(0, 6) as Array<{
          title?: string;
          status?: string;
          liveScore?: string | null;
          resultText?: string | null;
        }>;
        lines.push(`- Stored matches retrieved (${out.data.length}):`);
        for (const m of items) {
          const scoreOrResult = m.resultText || m.liveScore || m.status || '';
          lines.push(`  • ${m.title ?? 'Match'}${scoreOrResult ? ` — ${scoreOrResult}` : ''}`);
        }
      }
      continue;
    }

    if (out.tool === 'getLiveScore' && typeof out.data === 'object') {
      const d = out.data as {
        title?: string;
        status?: string;
        currentScore?: string | null;
        resultText?: string | null;
      };
      lines.push(
        `- ${d.title ?? 'Match'} (${d.status ?? 'unknown'}): ${d.currentScore || d.resultText || 'no live score stored yet'}`
      );
      continue;
    }

    if (out.tool === 'getMatchDetails' && typeof out.data === 'object') {
      const d = out.data as {
        title?: string;
        status?: string;
        resultText?: string | null;
        scoreSummary?: Array<{ inningLabel?: string; runs?: number; wickets?: number; overs?: number }>;
      };
      const sum =
        Array.isArray(d.scoreSummary) && d.scoreSummary.length > 0
          ? d.scoreSummary
              .map((s) => `${s.inningLabel ?? 'Innings'}: ${s.runs ?? 0}/${s.wickets ?? 0} (${s.overs ?? 0})`)
              .join('; ')
          : d.resultText || d.status || '';
      lines.push(`- ${d.title ?? 'Match'}${sum ? ` — ${sum}` : ''}`);
    }
  }

  if (lines.length === 0 && notes.size === 0) {
    return 'I retrieved database records for your question, but could not synthesize a complete final answer right now. Please try a more specific question.';
  }

  const parts = [
    'I retrieved the following verified records from the Krikbuzz database, though a full narrative summary could not be generated on this attempt:',
    ...lines,
  ];
  for (const note of notes) {
    parts.push('', `Note: ${note}`);
  }
  return parts.join('\n');
}

export async function generateBallCommentary(
  env: Env,
  ball: BallFactPayload
): Promise<{ text: string; provider: string; status: CommentaryStatus; error?: string }> {
  const cfg = getGeminiConfigStatus(env);
  if (!cfg.enabled || !cfg.configured || !cfg.keyValidFormat) {
    return {
      text: ball.shortCommentary,
      provider: cfg.configured && !cfg.keyValidFormat ? cfg.model : 'gemini-unconfigured',
      status: cfg.configured && !cfg.keyValidFormat ? 'fallback' : 'unavailable',
      error:
        cfg.configured && !cfg.keyValidFormat
          ? 'GEMINI_API_KEY format is invalid; showing engine commentary.'
          : 'GEMINI_API_KEY is not configured; showing engine commentary.',
    };
  }

  const slot = await acquireAiSlot(env, 'commentary');
  if (!slot.allowed) {
    return {
      text: ball.shortCommentary,
      provider: 'ai-budget-reserved',
      status: 'fallback',
      error: `AI commentary deferred (${slot.reason}); preserving quota for user queries.`,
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

  try {
    const res = await callGeminiRest(
      env,
      {
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 80 },
      },
      { timeoutMs: Math.min(cfg.timeoutMs, 8000), category: 'commentary' }
    );
    const text = extractTextFromResponse(res.response);
    if (!text) {
      return {
        text: ball.shortCommentary,
        provider: cfg.model,
        status: 'fallback',
        error: 'AI commentary temporarily unavailable; showing factual delivery line.',
      };
    }
    return {
      text: text.replace(/^["']|["']$/g, '').trim(),
      provider: cfg.model,
      status: 'generated',
    };
  } finally {
    await releaseAiSlot(env, slot.leaseId);
  }
}

export function buildDeterministicGroundedAnswer(question: string, facts: GroundedMatchFacts): string {
  const q = question.toLowerCase().trim();
  const current =
    facts.innings.find((i) => i.inningsNumber === facts.currentInnings) ??
    facts.innings[facts.innings.length - 1];

  if (!current || facts.totalDeliveriesStored === 0) {
    return 'No deliveries have been recorded yet in this match, so there are not enough stored facts to answer that question.';
  }
  if (
    /(who will win|predict|next over|what will happen|next world cup|weather tomorrow|ipl salary|career average|last year|net worth|betting|odds|other match|another match|world cup 2019|ashes 2023)/i.test(
      q
    )
  ) {
    return 'I can only answer questions using facts stored in this match database. I cannot make predictions, speculate about future overs, or provide external/other-match statistics.';
  }

  const allBatters = facts.innings.flatMap((inn) =>
    inn.batting.map((b) => ({ ...b, team: inn.battingTeam, inningsNumber: inn.inningsNumber }))
  );
  if (/(how many runs|runs did|batting stats|did .* score)/i.test(q)) {
    const matched = allBatters.find((b) => {
      const full = b.name.toLowerCase();
      const last = full.split(/[\s.]+/).filter(Boolean).pop() ?? '';
      return q.includes(full) || (last.length >= 3 && q.includes(last));
    });
    if (matched) {
      return `${matched.name} (${matched.team}, Innings ${matched.inningsNumber}) has scored ${matched.runs} run(s) off ${matched.balls} ball(s) (${matched.fours} fours, ${matched.sixes} sixes, SR ${matched.strikeRate}, ${matched.dismissal}).`;
    }
    return 'I could not find stored batting statistics for that player in this match.';
  }

  const allBowlers = facts.innings.flatMap((inn) =>
    inn.bowling.map((b) => ({ ...b, team: inn.bowlingTeam, inningsNumber: inn.inningsNumber }))
  );
  if (
    /(how many wickets did|wickets did .* take|bowling figures for|did .* take)/i.test(q) &&
    !/have fallen|fell/i.test(q)
  ) {
    const matched = allBowlers.find((b) => {
      const full = b.name.toLowerCase();
      const last = full.split(/[\s.]+/).filter(Boolean).pop() ?? '';
      return q.includes(full) || (last.length >= 3 && q.includes(last));
    });
    if (matched) {
      return `${matched.name} (${matched.team}, Innings ${matched.inningsNumber}) has figures of ${matched.wickets}/${matched.runs} in ${matched.overs} overs (economy ${matched.economy}).`;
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
    return `Stored batting lineup for ${current.battingTeam}: ${current.batting
      .slice(-2)
      .map((b) => `${b.name} (${b.runs} off ${b.balls})`)
      .join(', ')}.`;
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

export async function answerMatchQuestion(
  env: Env,
  question: string,
  facts: GroundedMatchFacts
): Promise<{
  answer: string;
  grounded: true;
  provider: string;
  fallbackUsed?: boolean;
  error?: string;
}> {
  const cfg = getGeminiConfigStatus(env);
  if (!cfg.enabled || !cfg.configured || !cfg.keyValidFormat) {
    return {
      answer: buildDeterministicGroundedAnswer(question, facts),
      grounded: true,
      provider: 'verified-facts-engine',
    };
  }

  const slot = await acquireAiSlot(env, 'ask_match');
  if (!slot.allowed) {
    return {
      answer: buildDeterministicGroundedAnswer(question, facts),
      grounded: true,
      provider: 'verified-facts-fallback',
      fallbackUsed: true,
      error: `Gemini temporarily throttled (${slot.reason}); showing verified match facts.`,
    };
  }

  const systemPrompt = [
    'You are Krikbuzz Live Match Analyst.',
    'Answer the user question ONLY using the verified JSON match facts provided below.',
    'Do NOT invent, extrapolate, or guess any statistic not explicitly present in the JSON.',
    'If the question cannot be answered from the stored match facts (including predictions, external players, career stats, or future outcomes), politely refuse and state what stored data is missing.',
    'Keep the answer concise (1-3 sentences), factual, and clear.',
  ].join(' ');
  const userPrompt = `Verified match facts (computed directly from D1):\n${JSON.stringify(facts)}\n\nQuestion: ${question}`;

  try {
    const result = await callGeminiRest(
      env,
      {
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.1,
          maxOutputTokens: Math.min(cfg.maxOutputTokens, 400),
        },
      },
      { timeoutMs: Math.min(cfg.timeoutMs, 15_000), category: 'ask_match' }
    );
    const aiAnswer = extractTextFromResponse(result.response);
    if (!aiAnswer) {
      return {
        answer: buildDeterministicGroundedAnswer(question, facts),
        grounded: true,
        provider: 'verified-facts-fallback',
        fallbackUsed: true,
        error: result.errorMessage || 'Gemini temporarily unavailable; showing verified match facts.',
      };
    }
    return { answer: aiAnswer, grounded: true, provider: cfg.model };
  } finally {
    await releaseAiSlot(env, slot.leaseId);
  }
}

export async function moderateChatMessage(env: Env, content: string): Promise<ModerationResult> {
  const local = localSafetyModeration(content);
  if (local.flagged) {
    return { allowed: false, reason: local.reason, provider: 'safety-filter' };
  }

  const cfg = getGeminiConfigStatus(env);
  if (!cfg.enabled || !cfg.configured) {
    return { allowed: true, provider: 'safety-filter' };
  }
  if (!cfg.keyValidFormat) {
    return {
      allowed: false,
      reason: 'Moderation service is temporarily unavailable. Please try again in a moment.',
      provider: 'unavailable-fail-closed',
    };
  }

  const slot = await acquireAiSlot(env, 'moderation');
  if (!slot.allowed) {
    return { allowed: true, provider: 'safety-filter-fallback', degraded: true };
  }

  const systemPrompt =
    'You are a strict live sports chat moderator. Respond with EXACTLY valid JSON: {"allowed": true} or {"allowed": false, "reason": "short reason"}. Block hate speech, harassment, slurs, profanity, threats, self-harm, spam/scam links, and sexually explicit content. Allow normal sports banter, cricket questions, and cricket reactions.';

  try {
    const result = await callGeminiRest(
      env,
      {
        system_instruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: `Message to moderate:\n"""${content}"""` }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 80,
          responseMimeType: 'application/json',
        },
      },
      { timeoutMs: Math.min(cfg.timeoutMs, 8000), category: 'moderation', maxAttempts: 1 }
    );
    const raw = extractTextFromResponse(result.response);
    if (!raw) {
      return { allowed: true, provider: 'safety-filter-fallback', degraded: true };
    }
    const cleaned = raw.replace(/^```json\s*|\s*```$/gi, '').trim();
    const parsed = JSON.parse(cleaned) as { allowed?: boolean; reason?: string };
    if (typeof parsed.allowed !== 'boolean') {
      return { allowed: true, provider: 'safety-filter-fallback', degraded: true };
    }
    return {
      allowed: parsed.allowed,
      reason: parsed.allowed ? undefined : parsed.reason || 'Message flagged by AI moderation.',
      provider: 'gemini',
    };
  } catch {
    return { allowed: true, provider: 'safety-filter-fallback', degraded: true };
  } finally {
    await releaseAiSlot(env, slot.leaseId);
  }
}
