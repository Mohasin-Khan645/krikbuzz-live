import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Send, ShieldAlert } from 'lucide-react';
import { apiRequest, ApiError } from '../../lib/api';
import { useAuthStore } from '../../stores/authStore';
import { useMatchStore } from '../../stores/matchStore';
import { formatClock, getInitials } from '../../lib/format';
import { Button, Input, LiveDot, SectionLabel } from '../ui/Primitives';
import type { ChatMessage } from '../../types';

export function ChatPanel({
  matchId = 'demo',
  heightClass = 'h-[420px]',
  embedded = false,
}: {
  matchId?: string;
  heightClass?: string;
  embedded?: boolean;
}) {
  const user = useAuthStore((s) => s.user);
  const connectionState = useMatchStore((s) => s.connectionState);
  const chatMessages = useMatchStore((s) => s.chatMessages);
  const hydrateChat = useMatchStore((s) => s.hydrateChat);
  const ingestChatMessage = useMatchStore((s) => s.ingestChatMessage);

  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const historyQuery = useQuery({
    queryKey: ['chat-history', matchId],
    queryFn: () => apiRequest<{ messages: ChatMessage[] }>(`/api/matches/${matchId}/chat`),
  });

  useEffect(() => {
    if (historyQuery.data?.messages) {
      hydrateChat(historyQuery.data.messages);
    }
  }, [historyQuery.data, hydrateChat]);

  useEffect(() => {
    if (!embedded) {
      scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [chatMessages.length, embedded]);

  const sendMutation = useMutation({
    mutationFn: (content: string) =>
      apiRequest<{ message: ChatMessage }>(`/api/matches/${matchId}/chat`, {
        method: 'POST',
        body: JSON.stringify({ content }),
      }),
    onSuccess: (data) => {
      ingestChatMessage(data.message);
      setText('');
      setError(null);
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'Unable to send message.');
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    sendMutation.mutate(trimmed);
  };

  return (
    <div
      className={
        embedded
          ? 'space-y-2.5'
          : `bg-surface border border-divider rounded flex flex-col ${heightClass}`
      }
    >
      <div className={embedded ? '' : 'px-4 py-2.5 border-b border-divider'}>
        <SectionLabel
          right={
            embedded ? (
              <Link to={`/match/${matchId}/chat`} className="text-accent hover:underline">
                Open →
              </Link>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-[10px]">
                <LiveDot state={connectionState} />
                Moderated • 5/10s
              </span>
            )
          }
        >
          Fan Chat
        </SectionLabel>
        {!embedded && (
          <p className="mt-1 text-[11px] text-dim">
            Chat live with other fans. Looking for AI cricket answers?{' '}
            <Link to={`/match/${matchId}/ask`} className="text-accent font-medium hover:underline">
              Open Ask AI →
            </Link>
          </p>
        )}
      </div>

      <div
        className={`overflow-y-auto space-y-2.5 ${
          embedded
            ? 'max-h-[210px] bg-surface border border-divider rounded-sm p-3'
            : 'flex-1 px-4 py-3'
        }`}
      >
        {historyQuery.isLoading && chatMessages.length === 0 && (
          <p className="text-xs text-dim text-center py-4">Loading messages...</p>
        )}

        {!historyQuery.isLoading && chatMessages.length === 0 && (
          <p className="text-xs text-muted text-center py-5">
            No fan messages yet. Start the thread.
          </p>
        )}

        {(embedded ? chatMessages.slice(-8) : chatMessages).map((msg) => {
          const isSelf = user?.id === msg.userId;
          return (
            <div key={msg.id} className="flex items-start gap-2 text-xs">
              <span
                className={`h-5 w-5 rounded-sm shrink-0 flex items-center justify-center text-[9px] font-bold mt-0.5 ${
                  isSelf
                    ? 'bg-accent text-accent-ink'
                    : 'bg-elevated text-muted border border-divider'
                }`}
              >
                {getInitials(msg.userName)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-1.5">
                  <span
                    className={`font-semibold truncate ${
                      isSelf ? 'text-accent' : 'text-ink'
                    }`}
                  >
                    {msg.userName}
                  </span>
                  <span className="text-[10px] font-mono text-dim tabular-nums shrink-0">
                    {formatClock(msg.createdAt)}
                  </span>
                </div>
                <p className="text-ink/85 mt-0.5 break-words leading-snug">
                  {msg.content}
                </p>
              </div>
            </div>
          );
        })}
        <div ref={scrollEndRef} />
      </div>

      <div className={embedded ? '' : 'p-3 border-t border-divider bg-canvas/40'}>
        {error && (
          <div
            role="alert"
            className="mb-2 flex items-start gap-1.5 text-[11px] text-danger bg-danger-soft/60 border border-danger/35 rounded-sm px-2.5 py-1.5"
          >
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}

        {user ? (
          <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="React to the match..."
              maxLength={400}
              className="text-xs py-1.5"
              aria-label="Chat message"
            />
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={sendMutation.isPending || !text.trim()}
              aria-label="Send message"
            >
              <Send className="h-3 w-3" />
            </Button>
          </form>
        ) : (
          <div className="flex items-center justify-between gap-2 text-[11px] text-muted py-1 px-2.5 border border-divider bg-canvas rounded-sm">
            <span>Sign in to post in live chat</span>
            <Link to="/login" className="text-accent font-semibold hover:underline shrink-0">
              Log in
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
