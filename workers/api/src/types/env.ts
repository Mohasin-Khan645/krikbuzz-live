export interface Env {
  // Cloudflare bindings
  DB: D1Database;
  HISTORY_DB?: D1Database;
  MATCH_ROOM: DurableObjectNamespace;
  COORDINATOR: DurableObjectNamespace;
  JOBS_QUEUE?: Queue<unknown>;
  ASSETS_BUCKET?: R2Bucket;

  // Non-secret environment vars
  ENVIRONMENT: 'development' | 'staging' | 'production';
  REQUIRE_PRODUCTION_SECRETS: string;
  CORS_ORIGIN: string;
  DEMO_MATCH_ID: string;
  JWT_EXPIRES_IN: string;
  GEMINI_MODEL: string;
  GEMINI_ENABLED: string;
  GEMINI_TIMEOUT_MS: string;
  GEMINI_MAX_OUTPUT_TOKENS: string;
  GEMINI_SEARCH_GROUNDING_ENABLED: string;
  GEMINI_RPM_BUDGET: string;
  GEMINI_BACKGROUND_RPM_RESERVE: string;
  GEMINI_MAX_CONCURRENCY: string;
  CRICKET_DATA_PROVIDER: string;
  CRICKET_DATA_BASE_URL: string;
  CRICKETDATA_DAILY_HARD_LIMIT: string;
  CRICKET_SYNC_ENABLED: string;
  ADMIN_NAME: string;
  ADMIN_EMAIL: string;
  ALLOW_LEGACY_BCRYPT_VERIFY: string;

  // Secrets (injected via `wrangler secret put`, never committed)
  JWT_SECRET: string;
  ADMIN_PASSWORD: string;
  GEMINI_API_KEY?: string;
  CRICKETDATA_API_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
}
