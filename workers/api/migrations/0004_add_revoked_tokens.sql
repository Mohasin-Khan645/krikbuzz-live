-- Krikbuzz Live D1 Migration 0004: Durable JWT revocation table
-- Mirrors backend/prisma/migrations/20261227180000_add_revoked_tokens/migration.sql for SQLite / D1.

CREATE TABLE IF NOT EXISTS "revoked_tokens" (
    "jti" TEXT NOT NULL PRIMARY KEY,
    "expires_at" TEXT NOT NULL,
    "revoked_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS "revoked_tokens_expires_at_idx" ON "revoked_tokens"("expires_at");
