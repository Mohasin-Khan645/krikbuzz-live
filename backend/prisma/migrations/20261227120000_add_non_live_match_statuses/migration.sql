-- Additive enum extension for non-live match statuses.
-- Zero table drops, zero row modifications, idempotent on re-run.
ALTER TYPE "MatchStatus" ADD VALUE IF NOT EXISTS 'abandoned';
ALTER TYPE "MatchStatus" ADD VALUE IF NOT EXISTS 'cancelled';
ALTER TYPE "MatchStatus" ADD VALUE IF NOT EXISTS 'postponed';
