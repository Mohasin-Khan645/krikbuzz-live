import React, { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Sparkles, Send, Database } from 'lucide-react';
import { apiRequest, ApiError } from '../../lib/api';
import { Badge, Button, Input, Panel } from '../ui/Primitives';

interface QAItem {
  id: string;
  question: string;
  answer: string;
  provider?: string;
  asOfSeq?: number;
  error?: boolean;
}

const SUGGESTIONS = [
  'Who is the top scorer?',
  'Who has the best bowling figures?',
  'What is the current score and run rate?',
  'How many wickets have fallen?',
  'What happened on the latest ball?',
];

export function AskMatchPanel({ matchId = 'demo' }: { matchId?: string }) {
  const [question, setQuestion] = useState('');
  const [history, setHistory] = useState<QAItem[]>([]);

  const askMutation = useMutation({
    mutationFn: (q: string) =>
      apiRequest<{ answer: string; grounded: boolean; provider: string; asOfSeq: number }>(
        `/api/matches/${matchId}/ask`,
        {
          method: 'POST',
          body: JSON.stringify({ question: q }),
        }
      ),
    onSuccess: (data, q) => {
      setHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}`,
          question: q,
          answer: data.answer,
          provider: data.provider,
          asOfSeq: data.asOfSeq,
        },
      ]);
      setQuestion('');
    },
    onError: (err, q) => {
      setHistory((prev) => [
        ...prev,
        {
          id: `${Date.now()}`,
          question: q,
          answer: err instanceof ApiError ? err.message : 'Unable to reach match analyst.',
          error: true,
        },
      ]);
    },
  });

  const submitQuestion = (q: string) => {
    const trimmed = q.trim();
    if (!trimmed || askMutation.isPending) return;
    askMutation.mutate(trimmed);
  };

  return (
    <Panel className="overflow-hidden">
      <div className="px-4 py-3 border-b border-divider flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-accent" aria-hidden="true" />
          <h3 className="text-sm font-semibold text-ink">Ask the Match</h3>
        </div>
        <Badge tone="neutral">
          <Database className="h-3 w-3 text-accent" />
          <span>Grounded in PostgreSQL stats</span>
        </Badge>
      </div>

      <div className="p-4 space-y-4">
        <div className="flex flex-wrap gap-2">
          {SUGGESTIONS.map((s) => (
            <button
              key={s}
              type="button"
              disabled={askMutation.isPending}
              onClick={() => submitQuestion(s)}
              className="text-xs px-2.5 py-1.5 rounded-md bg-canvas border border-divider text-muted hover:text-ink hover:border-accent/50 transition-colors"
            >
              {s}
            </button>
          ))}
        </div>

        <div className="space-y-3 max-h-[380px] overflow-y-auto">
          {history.length === 0 && (
            <div className="text-xs text-muted bg-canvas/50 border border-dashed border-divider rounded-md p-4">
              Every answer is computed from verified match deliveries stored in PostgreSQL before being phrased by the assistant. Questions outside stored data are politely declined.
            </div>
          )}

          {history.map((item) => (
            <div key={item.id} className="space-y-2">
              <div className="text-xs font-semibold text-accent bg-elevated/60 border border-divider rounded-md px-3 py-2">
                {item.question}
              </div>
              <div
                className={`text-sm rounded-md px-3.5 py-2.5 border leading-relaxed ${
                  item.error
                    ? 'bg-danger-soft/60 border-danger/40 text-danger'
                    : 'bg-canvas border-divider text-ink'
                }`}
              >
                <p>{item.answer}</p>
                {!item.error && (
                  <div className="mt-1.5 text-[11px] text-muted tabular-nums">
                    Verified from match data up to ball #{item.asOfSeq ?? 0}
                    {item.provider ? ` • ${item.provider}` : ''}
                  </div>
                )}
              </div>
            </div>
          ))}

          {askMutation.isPending && (
            <div className="text-xs text-muted px-3 py-2 rounded-md border border-divider bg-canvas animate-pulse">
              Querying persisted match statistics...
            </div>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitQuestion(question);
          }}
          className="flex items-center gap-2"
        >
          <Input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask about top scorer, run rate, wickets, extras..."
            maxLength={300}
            aria-label="Ask a question about the match"
          />
          <Button
            type="submit"
            variant="primary"
            disabled={askMutation.isPending || question.trim().length < 3}
          >
            <Send className="h-4 w-4" />
            <span className="hidden sm:inline">Ask</span>
          </Button>
        </form>
      </div>
    </Panel>
  );
}
