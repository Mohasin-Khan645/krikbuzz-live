import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Lock, CheckCircle2, Trophy } from 'lucide-react';
import { apiRequest, ApiError } from '../../lib/api';
import { useAuthStore } from '../../stores/authStore';
import { useMatchStore } from '../../stores/matchStore';
import { Badge, Button, SectionLabel } from '../ui/Primitives';
import type { OverStatus, PredictionItem } from '../../types';

const BUCKETS: Array<{ value: '0-5' | '6-10' | '11+'; hint: string }> = [
  { value: '0-5', hint: 'Tight' },
  { value: '6-10', hint: 'Par' },
  { value: '11+', hint: 'Big over' },
];

export function PredictionWidget({
  matchId = 'demo',
  compact = false,
  embedded = false,
}: {
  matchId?: string;
  compact?: boolean;
  embedded?: boolean;
}) {
  const user = useAuthStore((s) => s.user);
  const predictionVersion = useMatchStore((s) => s.predictionVersion);
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<'0-5' | '6-10' | '11+'>('6-10');
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const statusQuery = useQuery({
    queryKey: ['prediction-status', matchId],
    queryFn: () =>
      apiRequest<{ overStatus: OverStatus }>(`/api/matches/${matchId}/predictions/status`),
    refetchInterval: 4000,
  });

  const meQuery = useQuery({
    queryKey: ['predictions-me', matchId, predictionVersion],
    queryFn: () =>
      apiRequest<{ totalPoints: number; predictions: PredictionItem[]; overStatus: OverStatus }>(
        `/api/matches/${matchId}/predictions/me`
      ),
    enabled: Boolean(user),
    refetchInterval: 5000,
  });

  const overStatus = meQuery.data?.overStatus ?? statusQuery.data?.overStatus;
  const targetInnings = overStatus?.currentInnings ?? 1;
  const targetOver = overStatus?.nextPredictableOver ?? 2;
  const ballsInCurrentOver = overStatus?.legalBallsInCurrentOver ?? 0;
  const ballsLeftUntilLock = Math.max(0, 6 - ballsInCurrentOver);

  const alreadyPredicted = meQuery.data?.predictions.find(
    (p) => p.innings === targetInnings && p.over === targetOver
  );

  // Clear previous over's confirmation/error toast when the target over rolls forward
  useEffect(() => {
    setFeedback(null);
  }, [targetInnings, targetOver]);

  const mutation = useMutation({
    mutationFn: () =>
      apiRequest<{ prediction: PredictionItem }>(`/api/matches/${matchId}/predictions`, {
        method: 'POST',
        body: JSON.stringify({
          innings: targetInnings,
          over: targetOver,
          bucket: selected,
        }),
      }),
    onSuccess: (data) => {
      setFeedback({
        type: 'success',
        text: `Locked "${data.prediction.bucket}" for Inn ${data.prediction.innings}, Ov ${data.prediction.over}.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['predictions-me', matchId] });
      void queryClient.invalidateQueries({ queryKey: ['leaderboard', matchId] });
    },
    onError: (err) => {
      setFeedback({
        type: 'error',
        text: err instanceof ApiError ? err.message : 'Unable to submit prediction.',
      });
    },
  });

  return (
    <div className={embedded ? 'space-y-2.5' : 'bg-surface border border-divider rounded p-4 space-y-3'}>
      <SectionLabel
        right={
          <Badge tone={alreadyPredicted ? 'success' : 'accent'}>
            {alreadyPredicted ? (
              <>
                <CheckCircle2 className="h-2.5 w-2.5" />
                <span>Locked</span>
              </>
            ) : (
              <span className="tabular-nums">{ballsLeftUntilLock}b left</span>
            )}
          </Badge>
        }
      >
        Predict Over {targetOver}
      </SectionLabel>

      <div className="space-y-1">
        <div className="h-1 bg-canvas border border-divider overflow-hidden rounded-full">
          <div
            className="h-full bg-accent transition-all duration-300"
            style={{ width: `${Math.min(100, (ballsInCurrentOver / 6) * 100)}%` }}
          />
        </div>
        <div className="flex items-center justify-between text-[10px] font-mono text-dim tabular-nums">
          <span>INN {targetInnings} • OV {targetOver}</span>
          <span>10 / 3 / 0 pts</span>
        </div>
      </div>

      {!user ? (
        <div className="py-2.5 px-3 rounded-sm bg-canvas border border-divider text-xs text-muted flex items-center justify-between gap-2">
          <span>Sign in to predict next over</span>
          <Link to="/login" className="text-accent font-semibold hover:underline shrink-0">
            Log in
          </Link>
        </div>
      ) : alreadyPredicted ? (
        <div className="py-2.5 px-3 rounded-sm bg-success-soft/50 border border-success/35 text-xs flex items-center justify-between gap-2">
          <span>
            <span className="text-success font-semibold">Saved:</span>{' '}
            <span className="text-ink font-mono">{alreadyPredicted.bucket} runs</span>
          </span>
          <Lock className="h-3.5 w-3.5 text-success shrink-0" aria-hidden="true" />
        </div>
      ) : (
        <div className="space-y-2">
          <div className="grid grid-cols-3 gap-1.5">
            {BUCKETS.map((b) => {
              const active = selected === b.value;
              return (
                <button
                  key={b.value}
                  type="button"
                  onClick={() => {
                    setSelected(b.value);
                    setFeedback(null);
                  }}
                  className={`py-2 px-1.5 rounded-sm border text-center transition-colors ${
                    active
                      ? 'bg-accent-soft border-accent text-accent'
                      : 'bg-canvas border-divider text-ink hover:border-divider-strong'
                  }`}
                >
                  <div className="font-mono text-xs font-bold tabular-nums">{b.value}</div>
                  {!compact && <div className="text-[10px] text-dim mt-0.5">{b.hint}</div>}
                </button>
              );
            })}
          </div>
          <Button
            variant="primary"
            size="sm"
            className="w-full"
            disabled={mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? 'Locking...' : `Lock "${selected}" • Over ${targetOver}`}
          </Button>
        </div>
      )}

      {feedback && (
        <p
          role="status"
          className={`text-[11px] ${feedback.type === 'success' ? 'text-success' : 'text-danger'}`}
        >
          {feedback.text}
        </p>
      )}

      {user && (
        <div className="flex items-center justify-between text-[11px] pt-1 border-t border-divider/60">
          <span className="inline-flex items-center gap-1.5 text-muted">
            <Trophy className="h-3 w-3 text-accent" aria-hidden="true" />
            Your points
          </span>
          <span className="font-mono font-bold text-ink tabular-nums">
            {meQuery.data?.totalPoints ?? 0} pts
          </span>
        </div>
      )}
    </div>
  );
}
