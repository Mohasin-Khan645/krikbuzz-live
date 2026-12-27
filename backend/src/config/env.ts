import dotenv from 'dotenv';
import { z } from 'zod';
import path from 'path';
import fs from 'fs';

// Load backend/.env first, then workspace root .env if present
const candidatePaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(process.cwd(), '../.env'),
];

for (const envPath of candidatePaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath, override: false });
  }
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  REQUIRE_PRODUCTION_SECRETS: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  PORT: z.coerce.number().int().positive().default(4000),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().optional().default(''),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters').default('dev-only-change-me-jwt-secret-2026'),
  JWT_EXPIRES_IN: z.string().default('7d'),
  DEMO_MATCH_ID: z.string().default('demo'),
  SIMULATOR_INTERVAL_MS: z.coerce.number().int().min(500).max(60000).default(3000),
  SIMULATOR_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  GEMINI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(64).max(8192).default(2048),
  GEMINI_SEARCH_GROUNDING_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  GEMINI_RPM_BUDGET: z.coerce.number().int().min(1).max(1000).default(12),
  GEMINI_BACKGROUND_RPM_RESERVE: z.coerce.number().int().min(0).max(500).default(4),
  GEMINI_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(3),
  GEMINI_ALLOW_IN_MEMORY_BUDGET_FALLBACK: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : v !== 'false')),
  CRICKET_DATA_PROVIDER: z.string().optional().default('none'),
  CRICKETDATA_API_KEY: z.string().optional().default(''),
  CRICKET_DATA_API_KEY: z.string().optional().default(''),
  CRICKET_DATA_BASE_URL: z.string().optional().default(''),
  CRICKETDATA_DAILY_HARD_LIMIT: z.coerce.number().int().min(1).max(100000).default(80),
  CRICKET_SYNC_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  EMBED_SYNC_SCHEDULER: z
    .string()
    .optional()
    .transform((v) => v === 'true'),
  CRICKET_SYNC_INTERVAL_MS: z.coerce.number().int().min(10000).max(86400000).default(3600000),
  ADMIN_NAME: z.string().default('Match Admin'),
  ADMIN_EMAIL: z.string().email().default('admin@krikbuzz.live'),
  ADMIN_PASSWORD: z.string().min(8).default('ChangeMeAdmin!2026'),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  throw new Error(`Invalid environment configuration: ${details}`);
}

export const env = parsed.data;
