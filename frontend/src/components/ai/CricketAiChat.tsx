import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  Copy,
  Database,
  ExternalLink,
  Globe2,
  MessageSquarePlus,
  RefreshCw,
  Send,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { apiRequest } from '../../lib/api';
import { API_BASE_URL } from '../../lib/config';
import { useAuthStore } from '../../stores/authStore';
import { Badge, Button, Input, Panel } from '../ui/Primitives';
import { MarkdownContent } from './MarkdownContent';

interface Citation {
  title: string;
  url: string;
  source: string;
  publishedAt?: string | null;
}

interface ChatItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  citations?: Citation[];
  toolsUsed?: string[];
  provider?: string;
  groundingStatus?: string;
  groundingNote?: string;
  asOfSeq?: number | null;
  error?: boolean;
  retryPrompt?: string;
}

interface ConversationSummary {
  id: string;
  title: string;
  matchId: string | null;
  messageCount: number;
  updatedAt: string;
}

const EXAMPLE_QUESTIONS = [
  'Who scored the most runs in international cricket in 2026?',
  'Who are the top five T20I run scorers?',
  'Compare Virat Kohli and Babar Azam.',
  'Explain the DLS method.',
  "Analyse today's live match.",
  'Who has taken the most wickets in IPL history?',
  'Explain the last over of this match.',
];

const TOOL_LABELS: Record<string, string> = {
  searchMatches: 'Matches',
  getMatchDetails: 'Match details',
  getLiveScore: 'Live scoreboard',
  getMatchScorecard: 'Scorecard',
  getPlayerProfile: 'Player profile',
  getPlayerCareerStats: 'Stored player stats',
  comparePlayers: 'Player comparison',
  getSeriesDetails: 'Series details',
  getTournamentStandings: 'Standings',
  getTopRunScorers: 'Top run scorers',
  getTopWicketTakers: 'Top wicket takers',
  getTeamStatistics: 'Team records',
  getRecentCommentary: 'Ball commentary',
};

function groundingBadge(status?: string): { label: string; tone: 'success' | 'accent' | 'warning' | 'danger' | 'neutral' } {
  switch (status) {
    case 'search_grounded':
      return { label: 'Live web research', tone: 'success' };
    case 'local_data':
      return { label: 'Verified Krikbuzz data', tone: 'accent' };
    case 'quota_unavailable':
      return { label: 'Web search limited', tone: 'warning' };
    case 'unavailable':
    case 'error':
      return { label: 'Unavailable', tone: 'danger' };
    default:
      return { label: 'Cricket guide', tone: 'neutral' };
  }
}

export function CricketAiChat({
  matchId,
  compact = false,
}: {
  matchId?: string;
  compact?: boolean;
}) {
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const queryClient = useQueryClient();

  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatItem[]>([]);
  const [input, setInput] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const statusQuery = useQuery({
    queryKey: ['ai-status'],
    queryFn: () =>
      apiRequest<{
        enabled: boolean;
        configured: boolean;
        model: string;
        generationStatus?: string;
        searchGroundingEnabled: boolean;
        searchGroundingStatus?: string;
        rpmRemaining?: number;
      }>('/api/ai/status'),
    staleTime: 30_000,
  });

  const conversationsQuery = useQuery({
    queryKey: ['ai-conversations'],
    queryFn: () => apiRequest<{ conversations: ConversationSummary[] }>('/api/ai/conversations'),
    enabled: Boolean(token),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => apiRequest<{ deleted: boolean }>(`/api/ai/conversations/${id}`, { method: 'DELETE' }),
    onSuccess: (_data, id) => {
      if (conversationId === id) {
        setConversationId(null);
        setMessages([]);
      }
      void queryClient.invalidateQueries({ queryKey: ['ai-conversations'] });
    },
  });

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isStreaming]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const loadConversation = async (id: string) => {
    try {
      const res = await apiRequest<{
        conversation: {
          id: string;
          messages: Array<{
            id: string;
            role: 'user' | 'assistant';
            content: string;
            citations?: Citation[];
            toolsUsed?: string[];
            provider?: string;
            groundingStatus?: string;
            asOfSeq?: number | null;
          }>;
        };
      }>(`/api/ai/conversations/${id}`);
      setConversationId(res.conversation.id);
      setMessages(
        res.conversation.messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          citations: Array.isArray(m.citations) ? m.citations : [],
          toolsUsed: Array.isArray(m.toolsUsed) ? m.toolsUsed : [],
          provider: m.provider,
          groundingStatus: m.groundingStatus,
          asOfSeq: m.asOfSeq,
        }))
      );
    } catch {
      // ignore invalid selection
    }
  };

  const handleNewConversation = () => {
    abortRef.current?.abort();
    setIsStreaming(false);
    setActiveTool(null);
    setConversationId(null);
    setMessages([]);
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  const sendMessage = async (rawPrompt: string) => {
    const trimmed = rawPrompt.trim();
    if (trimmed.length < 2 || isStreaming) return;

    const userMsgId = `u-${Date.now()}`;
    const assistantMsgId = `a-${Date.now() + 1}`;

    const historyForGuest = !token
      ? messages
          .filter((m) => !m.error)
          .slice(-10)
          .map((m) => ({ role: m.role, content: m.content }))
      : undefined;

    setMessages((prev) => [
      ...prev,
      { id: userMsgId, role: 'user', content: trimmed },
      { id: assistantMsgId, role: 'assistant', content: '' },
    ]);
    setInput('');
    setIsStreaming(true);
    setActiveTool(null);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const url = `${API_BASE_URL}/api/ai/chat/stream`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await fetch(url, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          message: trimmed,
          ...(conversationId ? { conversationId } : {}),
          ...(matchId ? { matchId } : {}),
          ...(historyForGuest && historyForGuest.length > 0 ? { history: historyForGuest } : {}),
        }),
      });

      if (!res.ok || !res.body) {
        const errJson = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(errJson.error || `Request failed (${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentEvent = '';
      let streamedText = '';
      let receivedTerminalEvent = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const line = rawLine.trimEnd();
          if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const payloadRaw = line.slice(5).trim();
            if (!payloadRaw) continue;
            let payload: Record<string, unknown>;
            try {
              payload = JSON.parse(payloadRaw) as Record<string, unknown>;
            } catch {
              continue;
            }

            if (currentEvent === 'meta' && typeof payload.conversationId === 'string') {
              setConversationId(payload.conversationId);
            } else if (currentEvent === 'tool' && typeof payload.tool === 'string') {
              setActiveTool(payload.tool);
            } else if (currentEvent === 'delta' && typeof payload.text === 'string') {
              streamedText += payload.text;
              setMessages((prev) =>
                prev.map((m) => (m.id === assistantMsgId ? { ...m, content: streamedText } : m))
              );
            } else if (currentEvent === 'done') {
              receivedTerminalEvent = true;
              if (typeof payload.conversationId === 'string') {
                setConversationId(payload.conversationId);
              }
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        content: (payload.answer as string) || streamedText,
                        citations: Array.isArray(payload.citations) ? (payload.citations as Citation[]) : [],
                        toolsUsed: Array.isArray(payload.toolsUsed) ? (payload.toolsUsed as string[]) : [],
                        provider: typeof payload.provider === 'string' ? payload.provider : undefined,
                        groundingStatus:
                          typeof payload.groundingStatus === 'string' ? payload.groundingStatus : undefined,
                        groundingNote:
                          typeof payload.groundingNote === 'string' ? payload.groundingNote : undefined,
                        asOfSeq: typeof payload.asOfSeq === 'number' ? payload.asOfSeq : null,
                      }
                    : m
                )
              );
              if (token) void queryClient.invalidateQueries({ queryKey: ['ai-conversations'] });
            } else if (currentEvent === 'error') {
              receivedTerminalEvent = true;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === assistantMsgId
                    ? {
                        ...m,
                        content:
                          typeof payload.error === 'string'
                            ? payload.error
                            : 'Krikbuzz AI could not complete your request.',
                        error: true,
                        groundingStatus: 'error',
                        retryPrompt: trimmed,
                      }
                    : m
                )
              );
            }
          }
        }
      }
      if (!receivedTerminalEvent) {
        if (streamedText.trim()) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    content: streamedText,
                    groundingStatus: m.groundingStatus ?? 'general_cricket',
                  }
                : m
            )
          );
        } else {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    content: 'The AI response stream ended unexpectedly. Please retry.',
                    error: true,
                    groundingStatus: 'error',
                    retryPrompt: trimmed,
                  }
                : m
            )
          );
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === assistantMsgId
            ? {
                ...m,
                content: err instanceof Error ? err.message : 'Unable to reach Krikbuzz AI right now.',
                error: true,
                groundingStatus: 'error',
                retryPrompt: trimmed,
              }
            : m
        )
      );
    } finally {
      setIsStreaming(false);
      setActiveTool(null);
    }
  };

  const aiReady = statusQuery.data ? statusQuery.data.enabled && statusQuery.data.configured : true;

  return (
    <div className={compact ? 'space-y-4' : 'grid grid-cols-1 lg:grid-cols-[240px_minmax(0,1fr)] gap-4 items-start'}>
      {!compact && (
        <aside className="bg-surface border border-divider rounded-sm p-3 space-y-3">
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="w-full"
            onClick={handleNewConversation}
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>New conversation</span>
          </Button>

          {user ? (
            <div className="space-y-1.5">
              <div className="text-[10px] font-mono uppercase tracking-[0.1em] text-dim px-1">
                Your History
              </div>
              {conversationsQuery.isLoading ? (
                <p className="text-xs text-muted px-1">Loading...</p>
              ) : (conversationsQuery.data?.conversations ?? []).length === 0 ? (
                <p className="text-xs text-dim px-1">No saved chats yet.</p>
              ) : (
                <div className="space-y-1 max-h-[380px] overflow-y-auto">
                  {(conversationsQuery.data?.conversations ?? []).map((conv) => (
                    <div
                      key={conv.id}
                      className={`group flex items-center justify-between gap-1 rounded-sm px-2 py-1.5 border transition-colors ${
                        conversationId === conv.id
                          ? 'bg-accent-soft border-accent/40 text-ink'
                          : 'bg-canvas/50 border-transparent hover:border-divider text-muted hover:text-ink'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => void loadConversation(conv.id)}
                        className="text-left text-xs truncate flex-1"
                        title={conv.title}
                      >
                        {conv.title}
                      </button>
                      <button
                        type="button"
                        aria-label="Delete conversation"
                        onClick={() => deleteMutation.mutate(conv.id)}
                        className="text-dim hover:text-wicket p-0.5 shrink-0"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className="text-xs text-muted bg-canvas border border-divider rounded-sm p-2.5 space-y-2">
              <p>Sign in to save private AI conversations across sessions.</p>
              <Link to="/login" className="text-accent font-semibold hover:underline inline-block">
                Log in →
              </Link>
            </div>
          )}
        </aside>
      )}

      <Panel className="flex flex-col overflow-hidden min-h-[520px]">
        <div className="px-4 py-3 border-b border-divider flex flex-wrap items-center justify-between gap-2 bg-surface">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="h-4 w-4 text-accent shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-ink truncate">
                {matchId ? 'Krikbuzz AI — Match Assistant' : 'Krikbuzz AI'}
              </h2>
              <p className="text-[11px] text-muted truncate">
                {matchId
                  ? `Context linked to match "${matchId}" • Also answers rules, players, and global cricket`
                  : 'Cricket rules, players, teams, statistics, and Krikbuzz match analysis'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {compact && (
              <Button type="button" variant="ghost" size="sm" onClick={handleNewConversation}>
                <MessageSquarePlus className="h-3.5 w-3.5" />
                <span>New</span>
              </Button>
            )}
            <Badge tone={aiReady ? 'accent' : 'danger'}>
              <Database className="h-3 w-3" />
              <span>{statusQuery.data ? statusQuery.data.model : 'Gemini'}</span>
            </Badge>
            {statusQuery.data?.searchGroundingStatus === 'quota_exhausted' && (
              <Badge tone="warning">
                <Globe2 className="h-3 w-3" />
                <span>Search quota limited</span>
              </Badge>
            )}
          </div>
        </div>

        {!aiReady && (
          <div
            role="alert"
            className="px-4 py-2.5 bg-warning-soft border-b border-warning/35 text-xs text-warning flex items-center gap-2"
          >
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              Gemini AI is currently unavailable or not configured on the backend.
            </span>
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4 space-y-4">
          {messages.length === 0 ? (
            <div className="max-w-2xl mx-auto py-6 space-y-5">
              <div className="space-y-1.5 text-center">
                <h3 className="font-display font-bold text-2xl uppercase tracking-[0.02em] text-ink">
                  Ask Krikbuzz AI
                </h3>
                <p className="text-xs text-muted leading-relaxed">
                  Powered by Gemini with read-only Krikbuzz database tools and source citations. Separate from Fan Chat — ask follow-ups naturally.
                </p>
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                {EXAMPLE_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={isStreaming}
                    onClick={() => void sendMessage(q)}
                    className="text-xs px-3 py-1.5 rounded-sm bg-canvas border border-divider text-muted hover:text-ink hover:border-accent transition-colors text-left"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => {
              if (msg.role === 'user') {
                return (
                  <div key={msg.id} className="flex justify-end">
                    <div className="max-w-[85%] bg-accent text-accent-ink rounded-sm px-3.5 py-2 text-sm font-medium whitespace-pre-wrap break-words">
                      {msg.content}
                    </div>
                  </div>
                );
              }

              const badge = groundingBadge(msg.groundingStatus);
              return (
                <div key={msg.id} className="flex justify-start">
                  <div
                    className={`max-w-[92%] sm:max-w-[85%] rounded-sm px-4 py-3 border space-y-2.5 ${
                      msg.error
                        ? 'bg-wicket-soft/60 border-wicket/40 text-wicket'
                        : 'bg-canvas border-divider text-ink'
                    }`}
                  >
                    {msg.content ? (
                      msg.error ? (
                        <p className="text-sm">{msg.content}</p>
                      ) : (
                        <MarkdownContent content={msg.content} />
                      )
                    ) : (
                      <div className="flex items-center gap-2 text-xs text-muted animate-pulse">
                        <Sparkles className="h-3.5 w-3.5 text-accent" />
                        <span>{activeTool ? `Checking ${TOOL_LABELS[activeTool] ?? activeTool}...` : 'Thinking...'}</span>
                      </div>
                    )}

                    {msg.groundingNote && (
                      <div className="flex items-start gap-2 text-[11px] text-warning bg-warning-soft/70 border border-warning/30 rounded-sm px-2.5 py-1.5">
                        <Globe2 className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                        <span>{msg.groundingNote}</span>
                      </div>
                    )}

                    {msg.citations && msg.citations.length > 0 && (
                      <div className="pt-1.5 border-t border-divider space-y-1.5">
                        <div className="text-[10px] font-mono uppercase tracking-[0.08em] text-dim flex items-center gap-1">
                          <Globe2 className="h-3 w-3" />
                          <span>Sources</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {msg.citations.map((c) => (
                            <a
                              key={c.url}
                              href={c.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-sm bg-surface border border-divider hover:border-accent text-accent"
                            >
                              <span className="truncate max-w-[180px]">{c.title}</span>
                              <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                            </a>
                          ))}
                        </div>
                      </div>
                    )}

                    {msg.content && (
                      <div className="pt-1.5 border-t border-divider/60 flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-dim">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {msg.groundingStatus && <Badge tone={badge.tone}>{badge.label}</Badge>}
                          {msg.toolsUsed && msg.toolsUsed.length > 0 && (
                            <span>
                              Sources: {msg.toolsUsed.map((t) => TOOL_LABELS[t] ?? t).join(', ')}
                            </span>
                          )}
                          {typeof msg.asOfSeq === 'number' && <span>• Ball #{msg.asOfSeq}</span>}
                        </div>

                        <div className="flex items-center gap-2">
                          {msg.error && msg.retryPrompt && (
                            <button
                              type="button"
                              onClick={() => void sendMessage(msg.retryPrompt!)}
                              className="inline-flex items-center gap-1 text-accent hover:underline font-sans font-semibold"
                            >
                              <RefreshCw className="h-3 w-3" />
                              Retry
                            </button>
                          )}
                          {!msg.error && (
                            <button
                              type="button"
                              onClick={() => void handleCopy(msg.id, msg.content)}
                              className="inline-flex items-center gap-1 hover:text-ink"
                              aria-label="Copy answer"
                            >
                              {copiedId === msg.id ? (
                                <>
                                  <Check className="h-3 w-3 text-success" />
                                  <span className="text-success">Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  <span>Copy</span>
                                </>
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
          <div ref={scrollEndRef} />
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void sendMessage(input);
          }}
          className="p-3 border-t border-divider bg-surface flex items-center gap-2"
        >
          <Input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask about cricket rules, players, records, or this match..."
            maxLength={1200}
            aria-label="Ask Krikbuzz AI"
          />
          <Button
            type="submit"
            variant="primary"
            disabled={isStreaming || input.trim().length < 2}
          >
            <Send className="h-4 w-4" />
            <span className="hidden sm:inline">Ask</span>
          </Button>
        </form>
      </Panel>
    </div>
  );
}
