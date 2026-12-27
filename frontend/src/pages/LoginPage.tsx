import React, { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { apiRequest, ApiError } from '../lib/api';
import { useAuthStore } from '../stores/authStore';
import { Button, Input, Panel } from '../components/ui/Primitives';
import { ThemeToggle } from '../components/ui/ThemeToggle';
import type { User } from '../types';

export function LoginPage() {
  const navigate = useNavigate();
  const setSession = useAuthStore((s) => s.setSession);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: () =>
      apiRequest<{ token: string; user: User }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }),
    onSuccess: (data) => {
      setSession(data.token, data.user);
      navigate('/match/demo');
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'Unable to log in.');
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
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
            Log in
          </h1>
          <p className="text-xs text-muted mt-1.5">Access predictions, moderated chat, and your profile.</p>
        </div>

        {error && (
          <div role="alert" className="text-xs text-danger bg-danger-soft/75 border border-danger/40 rounded-sm px-3 py-2">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="login-email" className="text-[11px] uppercase tracking-[0.08em] font-semibold text-muted block">
              Email
            </label>
            <Input
              id="login-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="fan@krikbuzz.live"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="login-password" className="text-[11px] uppercase tracking-[0.08em] font-semibold text-muted block">
              Password
            </label>
            <Input
              id="login-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>

          <Button type="submit" variant="primary" className="w-full" disabled={mutation.isPending}>
            {mutation.isPending ? 'Signing in...' : 'Log in'}
          </Button>
        </form>

        <p className="text-xs text-center text-muted">
          New here?{' '}
          <Link to="/signup" className="text-accent font-semibold hover:underline">
            Create a fan account
          </Link>
        </p>
      </Panel>
    </div>
  );
}
