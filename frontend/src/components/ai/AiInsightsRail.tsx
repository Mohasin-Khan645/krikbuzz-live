import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { Send, Sparkles } from 'lucide-react';
import { apiRequest, ApiError } from '../../lib/api';
import { useMatchStore } from '../../stores/matchStore';
import { Button, Input, SectionLabel } from '../ui/Primitives';

/**
 * Compact editorial AI insights + inline Ask the Match block for the right rail.
 */
export function AiInsightsRail({ matchId = 'demo' }: { matchId?: string }) {
  const latestBall = useMatchStore((s) => s.recentBalls[0] ?? null);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<{ text: string; seq: number; error?: boolean } | null>(null);

  const askMutation = useMutation({
    mutationFn: (q: string) =>
      apiRequest<{ answer: string; asOfSeq: number }>(`/api/matches/${matchId}/ask`, {
        method: 'POST',
        body: JSON.stringify({ question: q }),
      }),
    onSuccess: (data) => {
      setAnswer({ text: data.answer, seq: data.asOfSeq });
      setQuestion('');
    },
    onError: (err) => {
      setAnswer({
        text: err instanceof ApiError ? err.message : 'Match analyst unavailable.',
        seq: 0,
        error: true,
      });
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = question.trim();
    if (trimmed.length < 3 || askMutation.isPending) return;
    askMutation.mutate(trimmed);
  };

  return (
    <div className="space-y-3">
      <SectionLabel
        right={
          <Link to={`/match/${matchId}/ask`} className="text-accent hover:underline">
            Full view →
          </Link>
        }
      >
        <span className="inline-flex items-center gap-1.5">
          <Sparkles className="h-3 w-3 text-accent" aria-hidden="true" />
          AI Insights &amp; Ask
        </span>
      </SectionLabel>

      {/* Latest AI ball line */}
      <div className="bg-surface border border-divider rounded-sm px-3 py-2.5 text-xs leading-relaxed">
        {latestBall?.aiCommentary?.status === 'generated' ? (
          <p className="text-ink/90">{latestBall.aiCommentary.text}</p>
        ) : (
          <p className="text-muted">
            {latestBall
              ? `Latest ball (${latestBall.overLabel}): ${latestBall.shortCommentary}`
              : 'Live AI delivery notes appear here once deliveries arrive.'}
          </p>
        )}
      </div>

      {/* Inline quick Ask the Match */}
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
        <Input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          placeholder="Ask: Top scorer? CRR?"
          maxLength={240}
          className="text-xs py-1.5"
          aria-label="Ask the match a question"
        />
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={askMutation.isPending || question.trim().length < 3}
          aria-label="Ask match"
        >
          <Send className="h-3 w-3" />
        </Button>
      </form>

      {askMutation.isPending && (
        <p className="text-[11px] text-dim animate-pulse">Querying verified match facts...</p>
      )}

      {answer && (
        <div
          className={`text-xs leading-relaxed rounded-sm border px-3 py-2 ${
            answer.error
              ? 'bg-danger-soft/60 border-danger/35 text-danger'
              : 'bg-canvas border-divider text-ink/90'
          }`}
        >
          <p>{answer.text}</p>
          {!answer.error && (
            <span className="block text-[10px] font-mono text-dim mt-1 tabular-nums">
              Verified up to ball #{answer.seq}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
