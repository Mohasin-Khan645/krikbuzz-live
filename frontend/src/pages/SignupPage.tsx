import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { apiRequest, ApiError } from '../lib/api';
import { useAuthStore } from '../stores/authStore';
import { Button, Input, Panel } from '../components/ui/Primitives';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import type { User } from '../types';

export function SignupPage() {
  const navigate = useNavigate();
  const setSession = useAuthStore((s) => s.setSession);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () =>
      apiRequest<{ token: string; user: User }>('/api/auth/signup', {
        method: 'POST',
        body: JSON.stringify({ name, email, password, confirmPassword }),
      }),
    onSuccess: (data) => {
      setSession(data.token, data.user);
      navigate('/match/demo');
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'Unable to create account.');
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    mutation.mutate();
  };

  return (
    <div className="min-h-screen bg-canvas flex flex-col items-center justify-center px-4 py-10 relative">
      <div className="absolute top-4 right-4">
        <ThemeToggle />
      </div>
      <Link to="/" className="flex items-center gap-2 mb-6">
        <span className="h-8 w-8 rounded-sm bg-brand text-brand-ink flex items-center justify-center font-display font-extrabold text-base">
          KB
        </span>
        <span className="font-display font-bold text-2xl uppercase tracking-[0.04em] text-ink">
          Krikbuzz <span className="text-accent">Live</span>
        </span>
      </Link>

      <Panel className="w-full max-w-sm p-6 space-y-5">
        <div>
          <h1 className="font-display text-2xl font-bold uppercase tracking-[0.03em] text-ink leading-none">
            Create account
          </h1>
          <p className="text-xs text-muted mt-1.5">Compete on the leaderboard and chat live.</p>
        </div>

        {error && (
          <div role="alert" className="text-xs text-danger bg-danger-soft/75 border border-danger/40 rounded-sm px-3 py-2">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3.5">
          <div className="space-y-1">
            <label htmlFor="signup-name" className="text-[11px] uppercase tracking-[0.08em] font-semibold text-muted block">
              Full name
            </label>
            <Input
              id="signup-name"
              required
              minLength={2}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Aarav Sharma"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="signup-email" className="text-[11px] uppercase tracking-[0.08em] font-semibold text-muted block">
              Email
            </label>
            <Input
              id="signup-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="signup-password" className="text-[11px] uppercase tracking-[0.08em] font-semibold text-muted block">
              Password (min 8 chars)
            </label>
            <Input
              id="signup-password"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="signup-confirm" className="text-[11px] uppercase tracking-[0.08em] font-semibold text-muted block">
              Confirm password
            </label>
            <Input
              id="signup-confirm"
              type="password"
              required
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>

          <Button type="submit" variant="primary" className="w-full" disabled={mutation.isPending}>
            {mutation.isPending ? 'Creating account...' : 'Sign up'}
          </Button>
        </form>

        <p className="text-xs text-center text-muted">
          Already registered?{' '}
          <Link to="/login" className="text-accent font-semibold hover:underline">
            Log in
          </Link>
        </p>
      </Panel>
    </div>
  );
}
