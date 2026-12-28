import React from 'react';
import { AlertTriangle, CheckCircle2, Database } from 'lucide-react';
import { Badge, Button, EmptyState, ErrorBanner, Panel } from '../ui/Primitives';
import { classifyHistoryError, type HistoryDatasetStatus } from '../../lib/historyApi';

const TABLE_LABELS: Array<{ key: keyof HistoryDatasetStatus['tables']; label: string }> = [
  { key: 'hist_players', label: 'Players' },
  { key: 'hist_career_stats', label: 'Career' },
  { key: 'hist_season_stats', label: 'Seasons' },
  { key: 'hist_competition_records', label: 'Records' },
  { key: 'hist_metadata', label: 'Metadata' },
];

export function HistoryStatusBanner({ status }: { status: HistoryDatasetStatus }) {
  return (
    <Panel className="p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          {status.isComplete ? (
            <CheckCircle2 className="h-4 w-4 text-success shrink-0 mt-0.5" aria-hidden="true" />
          ) : (
            <AlertTriangle className="h-4 w-4 text-warning shrink-0 mt-0.5" aria-hidden="true" />
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-ink">Historical Cricket Archive</h2>
              <Badge tone={status.isComplete ? 'success' : 'warning'}>
                {status.isComplete ? 'Complete Archive' : 'Import Incomplete'}
              </Badge>
              {status.license && <Badge tone="neutral">{status.license}</Badge>}
            </div>
            <p className="text-xs text-muted mt-1 leading-relaxed">{status.coverageNote}</p>
          </div>
        </div>

        <div className="text-[11px] font-mono text-dim tabular-nums text-left sm:text-right shrink-0">
          {status.coverageFrom && status.coverageTo ? (
            <div>
              Coverage: <span className="text-ink">{status.coverageFrom}</span> to{' '}
              <span className="text-ink">{status.coverageTo}</span>
            </div>
          ) : (
            <div>Coverage dates unavailable</div>
          )}
          {status.datasetVersion && <div>Version: {status.datasetVersion}</div>}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-divider">
        <div className="flex flex-wrap items-center gap-1.5" aria-label="Historical table availability">
          <span className="text-[10px] font-mono uppercase tracking-[0.08em] text-dim mr-1">Tables:</span>
          {TABLE_LABELS.map((item) => {
            const ready = status.tables[item.key];
            return (
              <Badge key={item.key} tone={ready ? 'accent' : 'neutral'}>
                {item.label}: {ready ? 'Ready' : 'Empty'}
              </Badge>
            );
          })}
        </div>
        <span className="text-[11px] text-dim">
          Separate from live match scores • Historical data only
        </span>
      </div>
    </Panel>
  );
}

export function HistoryUnavailablePanel({
  message,
  onRetry,
}: {
  message?: string;
  onRetry?: () => void;
}) {
  return (
    <EmptyState
      title="Historical Archive Unavailable"
      description={
        message ||
        'The historical cricket statistics database is not connected in this environment yet. Live match scores, commentary, predictions, and AI chat remain available.'
      }
      action={
        onRetry ? (
          <Button size="sm" variant="secondary" onClick={onRetry}>
            <Database className="h-3.5 w-3.5" aria-hidden="true" />
            Check again
          </Button>
        ) : undefined
      }
    />
  );
}

export function HistoryErrorPanel({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry?: () => void;
}) {
  const info = classifyHistoryError(error);
  if (info.kind === 'unavailable_503') {
    return <HistoryUnavailablePanel message={info.message} onRetry={onRetry} />;
  }
  return (
    <ErrorBanner
      message={info.message}
      onRetry={info.kind === 'bad_request_400' || info.kind === 'not_found_404' ? undefined : onRetry}
    />
  );
}

export function HistoryPaginationBar({
  offset,
  limit,
  count,
  hasMore,
  onPrev,
  onNext,
  disabled,
}: {
  offset: number;
  limit: number;
  count: number;
  hasMore: boolean;
  onPrev: () => void;
  onNext: () => void;
  disabled?: boolean;
}) {
  const start = count === 0 ? 0 : offset + 1;
  const end = offset + count;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-divider text-xs text-muted">
      <span className="font-mono tabular-nums">
        Showing {start}–{end}
      </span>
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" disabled={disabled || offset === 0} onClick={onPrev}>
          Previous
        </Button>
        <Button size="sm" variant="secondary" disabled={disabled || !hasMore || limit <= 0} onClick={onNext}>
          Next
        </Button>
      </div>
    </div>
  );
}

export function HistoryAttributionNote({ attribution }: { attribution: string | null }) {
  return (
    <p className="text-[11px] text-dim leading-relaxed">
      {attribution ||
        'Historical statistics sourced from Cricsheet (https://cricsheet.org/) under ODC-By 1.0 when connected.'}{' '}
      Pre-2001 Tests and pre-2002 ODIs are not included in Cricsheet archives.
    </p>
  );
}
