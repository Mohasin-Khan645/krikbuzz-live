import React from 'react';

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
}

export function Button({
  variant = 'secondary',
  size = 'md',
  className = '',
  disabled,
  ...props
}: ButtonProps) {
  const base =
    'inline-flex items-center justify-center gap-1.5 font-medium rounded-sm transition-colors duration-150 disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap';

  const variants: Record<NonNullable<ButtonProps['variant']>, string> = {
    primary: 'bg-accent text-accent-ink hover:bg-accent-hover border border-accent font-semibold',
    secondary: 'bg-surface text-ink border border-divider-strong hover:bg-elevated',
    ghost: 'bg-transparent text-muted hover:text-ink hover:bg-elevated',
    danger: 'bg-wicket-soft text-wicket border border-wicket/45 hover:border-wicket',
  };

  const sizes: Record<NonNullable<ButtonProps['size']>, string> = {
    sm: 'text-xs px-2.5 py-1.5',
    md: 'text-sm px-3.5 py-2',
    lg: 'text-sm px-4 py-2.5',
  };

  return (
    <button
      className={`${base} ${variants[variant]} ${sizes[size]} ${className}`}
      disabled={disabled}
      {...props}
    />
  );
}

export function Panel({
  className = '',
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`bg-surface border border-divider rounded-sm ${className}`}>
      {children}
    </section>
  );
}

export function SectionLabel({
  children,
  right,
  className = '',
}: {
  children: React.ReactNode;
  right?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={`flex items-center justify-between gap-2 ${className}`}>
      <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-muted">
        {children}
      </h2>
      {right && <div className="text-[11px] font-mono text-dim tabular-nums">{right}</div>}
    </div>
  );
}

export function Badge({
  tone = 'neutral',
  className = '',
  children,
}: {
  tone?: 'neutral' | 'accent' | 'solid' | 'danger' | 'success' | 'warning';
  className?: string;
  children: React.ReactNode;
}) {
  const tones: Record<string, string> = {
    neutral: 'bg-elevated text-muted border-divider-strong',
    accent: 'bg-accent-soft text-accent border-accent/35',
    solid: 'bg-accent text-accent-ink border-accent font-bold',
    danger: 'bg-wicket-soft text-wicket border-wicket/45',
    success: 'bg-success-soft text-success border-success/35',
    warning: 'bg-warning-soft text-warning border-warning/40',
  };

  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[10px] font-mono font-semibold tracking-[0.09em] uppercase px-1.5 py-0.5 rounded-sm border whitespace-nowrap ${tones[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function LiveDot({
  state = 'live',
  invert = false,
}: {
  state?: 'live' | 'reconnecting' | 'offline' | 'connecting';
  invert?: boolean;
}) {
  if (state === 'live') {
    const color = invert ? 'bg-accent-ink' : 'bg-accent';
    return (
      <span className="relative inline-flex h-2 w-2 shrink-0" aria-hidden="true">
        <span className={`animate-live-pulse absolute inline-flex h-full w-full rounded-full ${color} opacity-75`} />
        <span className={`relative inline-flex rounded-full h-2 w-2 ${color}`} />
      </span>
    );
  }
  if (state === 'reconnecting' || state === 'connecting') {
    return <span className="inline-flex h-2 w-2 rounded-full bg-warning shrink-0" aria-hidden="true" />;
  }
  return <span className="inline-flex h-2 w-2 rounded-full bg-wicket shrink-0" aria-hidden="true" />;
}

export function BallChip({
  label,
  isWicket,
  isBoundary,
  isLegal = true,
  size = 'md',
}: {
  label: string;
  isWicket?: boolean;
  isBoundary?: boolean;
  isLegal?: boolean;
  size?: 'sm' | 'md' | 'lg';
}) {
  let tone = 'bg-elevated text-ink border-divider-strong';
  if (isWicket) {
    tone = 'bg-wicket text-white border-wicket font-bold';
  } else if (label === '6' || label === '6Nb') {
    tone = 'bg-accent text-accent-ink border-accent font-bold';
  } else if (isBoundary || label === '4') {
    tone = 'bg-accent-soft text-accent border-accent/55 font-bold';
  } else if (!isLegal) {
    tone = 'bg-warning-soft text-warning border-warning/45 font-semibold';
  } else if (label === '0' || label === '•') {
    tone = 'bg-surface text-dim border-divider';
  }

  const sizeClass =
    size === 'sm'
      ? 'h-6 min-w-[24px] px-1 text-[10px]'
      : size === 'lg'
        ? 'h-10 min-w-[44px] px-2.5 text-sm'
        : 'h-7 min-w-[28px] px-1.5 text-[11px]';

  return (
    <span
      className={`inline-flex items-center justify-center rounded-sm border font-mono tabular-nums leading-none ${sizeClass} ${tone}`}
      title={
        isWicket
          ? 'Wicket'
          : label === '6' || label === '6Nb'
            ? 'Six'
            : isBoundary
              ? 'Four'
              : !isLegal
                ? 'Extra delivery'
                : label === '0'
                  ? 'Dot ball'
                  : `${label} run(s)`
      }
    >
      {label === '0' ? '•' : label}
    </span>
  );
}

export function TeamCrest({
  short,
  active = false,
}: {
  short: string;
  active?: boolean;
}) {
  return (
    <span
      className={`inline-flex items-center justify-center h-8 w-8 sm:h-9 sm:w-9 rounded-sm font-display font-bold text-sm tracking-wider border shrink-0 ${
        active
          ? 'bg-accent text-accent-ink border-accent'
          : 'bg-elevated text-ink border-divider-strong'
      }`}
      aria-hidden="true"
    >
      {short.slice(0, 3).toUpperCase()}
    </span>
  );
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded-sm bg-elevated ${className}`} aria-hidden="true" />;
}

export function EmptyState({
  title,
  description,
  action,
  compact = false,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
  compact?: boolean;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center text-center border border-dashed border-divider-strong rounded-sm bg-surface ${
        compact ? 'py-5 px-4' : 'py-9 px-5'
      }`}
    >
      <p className="text-sm font-semibold text-ink">{title}</p>
      <p className="text-xs text-muted mt-1 max-w-md leading-relaxed">{description}</p>
      {action && <div className="mt-3.5">{action}</div>}
    </div>
  );
}

export function ErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-sm bg-wicket-soft border border-wicket/45 text-sm text-ink"
    >
      <span>{message}</span>
      {onRetry && (
        <Button size="sm" variant="danger" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function Input({
  className = '',
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`w-full bg-surface border border-divider-strong rounded-sm px-3 py-2 text-sm text-ink placeholder:text-dim focus:border-accent focus:outline-none transition-colors ${className}`}
      {...props}
    />
  );
}
