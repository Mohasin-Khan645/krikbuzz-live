# Krikbuzz Live

**Full-Stack Real-Time Cricket Match Centre & Grounded Cricket AI**  
Cloudflare Workers Production Architecture · Legacy Express + PostgreSQL + Render Rollback Stack

Krikbuzz Live is a real-time cricket discovery platform and live match centre featuring multi-match discovery, gap-free WebSocket replay, server-locked over predictions, a live leaderboard, rate-limited AI-moderated fan chat, asynchronous AI ball commentary, a Gemini-powered Cricket AI assistant (13 live D1 retrieval tools + 4 locally implemented historical Cricsheet tools), and a read-only Historical Cricket Archive UI (implemented locally; **not yet bound or live in production**).

---

## Deployment Status Overview

| Capability | Status | Details |
| --- | --- | --- |
| **Live Match Centre, Auth, Predictions, Chat, Admin** | Deployed & Active | Running on Cloudflare Free Tier (`krikbuzz-live-web-prod` + `krikbuzz-live-api-prod` + `krikbuzz-db-production`) with Stages O + P |
| **CricketData.org Sync (Manual Only)** | Deployed & Active | `CRICKET_SYNC_ENABLED="false"`, `CRICKETDATA_DAILY_HARD_LIMIT="80"` (Cron declared hourly, skipped unless enabled) |
| **Historical Cricket Archive (API, AI Tools, UI)** | Implemented Locally (Pending Deploy) | 5-table `hist_*` schema, Cricsheet ETL (`2001-12-19`–`2026-12-21`), 9 `/api/history/*` routes, `/history` + `/history/players/:id` UI, 4 AI tools gated on `HISTORY_DB` |
| **Remote Historical D1 (`krikbuzz-history-db`)** | Incomplete (Not Bound) | Provisioned separately on Free Plan; batches `1–10` imported (`hist_players: 14,137`, `hist_career_stats: 4,000`, remaining 3 tables empty). Intentionally **unbound** from Workers |
| **Latest Pre-Release Fixes** | Implemented Locally (Pending Deploy) | `wsClient.ts` `match_status` query invalidation, fail-closed JWT revocation (`503`), atomic AI failed-turn persistence, unused self-dependency removal, `theme.test.mjs` cwd fix |

---

## Live Production URLs (Cloudflare `workers.dev`)

| Component | URL | Resource |
| --- | --- | --- |
| **Frontend (Static Assets SPA)** | https://krikbuzz-live-web-prod.mohasinkhan9825.workers.dev | `krikbuzz-live-web-prod` |
| **Backend API (Hono Worker)** | https://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev | `krikbuzz-live-api-prod` |
| **WebSocket Stream** | `wss://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev/ws?matchId=<id>&since=<SEQ>` | `MatchRoomDO` |
| **Readiness Probe** | https://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev/api/health/ready | D1 + DO + Config |
| **Production Database** | Cloudflare D1 (`APAC`/`SIN`) | `krikbuzz-db-production` |

> **Cost Profile:** Deployed on Cloudflare Free Tier `*.workers.dev` subdomains with zero custom domain cost. No paid Workers Queues or R2 bindings are required for core operation.

---

## Key Features & Capabilities

- **Match Discovery Homepage (`/`)**: Separates real `CRICKETDATA` / `ADMIN_MANAGED` matches into Live, Upcoming, Completed, and Series/Tournaments with search, team, series, status, category, and IST date filters. Simulated demo matches are cleanly excluded from public live discovery and accessible directly at `/match/demo`.
- **Live Match Centre (`/match/:id`)**: Prominent scoreboard, crease ledger, recent overs, ball-by-ball commentary timeline, full scorecard, fall of wickets, and partnerships. Provider matches without ball-by-ball feeds (`bbbEnabled: false`) display neutral summary-score messaging rather than simulated ball copy.
- **Zero-Loss Real-Time Updates (`/ws`)**: Deterministic per-match Durable Object rooms (`MatchRoomDO`) using the Cloudflare WebSocket Hibernation API with monotonic sequence numbers, idempotent deduplication, reconnect replay (`?since=<SEQ>&sinceEventId=<ID>`), live `match_status` invalidation *(implemented locally)*, and presence counts.
- **Over Predictions & Leaderboard**: Server-locked run-bucket predictions (`0-5`, `6-10`, `11+`) scored automatically on over completion (`10` exact / `3` adjacent / `0` miss) with duplicate prevention (`409`).
- **Moderated Fan Chat**: Rate-limited (`5 / 10s / user`) with layered moderation — Layer 1 deterministic XSS/script/profanity filter (`422`), Layer 2 optional Gemini classifier — so legitimate messages are never dropped due to AI quota limits.
- **Krikbuzz Cricket AI (`/ai` & `/match/:id/ask`)**: Direct Gemini REST integration (`x-goog-api-key` header) with deterministic 8-category intent routing, scoped tool declarations, in-flight deduplication, parallel execution, safe non-live caching, SSE streaming (`meta`, `tool`, `delta`, `done`, `error`), private owner-scoped conversation history, and isolated Google Search Grounding.
- **Admin Console (`/admin`)**: Server-enforced RBAC for fixture creation, status transitions, manual ball-by-ball scoring (optimistic concurrency via `expectedSeq`), AI/provider telemetry, and manual CricketData.org sync.
- **Historical Cricket Archive (`/history` & `/history/players/:id` — *implemented locally, not live in production*)**: Lazy-loaded read-only archive covering **Cricsheet** matches (`2001-12-19` to `2026-12-21`, `ODC-By 1.0`; pre-2001 Tests and pre-2002 ODIs excluded) with player directory, career & season stats, batting/bowling leaderboards, historical records, head-to-head comparison, and honest incomplete/503 states when `HISTORY_DB` is unbound or partially imported.
- **Visual Identity**: Midnight Navy (default) and Clean White themes with instant `localStorage`-persisted switching, Barlow Condensed / Inter / IBM Plex Mono typography, accessible mobile `More navigation` menu, and zero horizontal overflow on mobile (`360px`–`430px`+).

---

## System Architecture

### Primary Production Stack (Cloudflare-Native — `workers/`)

```text
┌─────────────────────────────┐      HTTPS REST + WSS (/ws)      ┌────────────────────────────────┐
│   React 18 + Vite + TS      │ ◄──────────────────────────────► │  krikbuzz-live-api-prod        │
│   krikbuzz-live-web-prod    │                                  │  Hono + Zod + Jose JWT         │
│   (Workers Static Assets)   │                                  └───────┬──────────┬─────────────┘
└─────────────────────────────┘                                          │          │
                                             ┌───────────────────────────┘          └──────────────────────────┐
                                             ▼                                                                 ▼
                               ┌─────────────────────────────┐                               ┌─────────────────────────────────┐
                               │  Cloudflare D1 (SQLite)     │                               │  Durable Objects (SQLite v1)    │
                               │  17 tables · 4 migrations   │                               │  • MatchRoomDO (WS Hibernation) │
                               │  (krikbuzz-db-production)   │                               │  • CoordinatorDO (Atomic State) │
                               └─────────────────────────────┘                               └─────────────────────────────────┘
                                             │                                                                 │
                         ┌───────────────────┴───────────────────┐                                             │
                         ▼                                       ▼                                             ▼
            ┌──────────────────────────┐           ┌──────────────────────────┐          ┌──────────────────────────────┐
            │  Gemini REST API         │           │  CricketData.org API     │          │  Atomic Locks / Quotas       │
            │  (x-goog-api-key header) │           │  (apikey stripped on rx) │          │  • Sliding-window rate limit │
            │  + ctx.waitUntil() jobs  │           │  + Cron 0 * * * * (opt)  │          │  • AI RPM budget & leases    │
            └──────────────────────────┘           └──────────────────────────┘          │  • Daily provider hard limit │
                                                                                         └──────────────────────────────┘
```

### Preserved Legacy / Rollback Stack (`backend/` + Render + Docker)

The original Express + TypeScript + native `ws` + Prisma + PostgreSQL + Redis + separate Simulator Worker stack remains **completely untouched** in `backend/`, `docker-compose.yml`, `render.yaml`, and `render.free.yaml` as an instant zero-loss rollback target.

---

## Technology Stack

| Layer | Cloudflare Production (`workers/`) | Legacy Rollback (`backend/`) |
| --- | --- | --- |
| **Frontend** | React, Vite, TypeScript, Tailwind CSS, React Router, TanStack Query, Zustand, Lucide React | Same (`frontend/`) |
| **API Runtime** | Cloudflare Workers, Hono, TypeScript, Zod | Node.js, Express, TypeScript, Zod |
| **Database** | Cloudflare D1 (SQLite), Drizzle ORM (17 tables) | PostgreSQL 16, Prisma ORM |
| **Real-Time** | Durable Objects (`MatchRoomDO`) + WebSocket Hibernation API | Native `ws` + Redis Pub/Sub (or PG `LISTEN/NOTIFY`) |
| **Coordination** | Durable Objects (`CoordinatorDO` SQLite) | Redis 7 (rate limits, AI budget, locks, quotas) |
| **Auth** | Web Crypto PBKDF2-SHA256 (`100k` iter), `jose` HS256 JWT, D1 `revoked_tokens` | `bcrypt`, `jsonwebtoken`, PostgreSQL/Redis revocation |
| **AI** | Direct Gemini REST (`gemini-3.5-flash-lite`), 13 read-only D1 tools, SSE | Gemini SDK/REST + 13 read-only PG tools |
| **Cricket Data** | CricketData.org adapter (`CRICKET_DATA_PROVIDER=cricketdata`) | Same adapter pattern |
| **Hosting** | Cloudflare Workers Static Assets + Workers API (`workers.dev`) | Docker Compose / Render (`render.yaml`, `render.free.yaml`) |

---

## Project Structure

```text
krikbuzz-live/
├── frontend/                   # Shared React + Vite + TS SPA
│   ├── src/
│   │   ├── components/         # UI primitives, match, chat, history, AI (CricketAiChat, MarkdownContent), predictions, layout
│   │   ├── hooks/              # Match detail & WebSocket hooks
│   │   ├── lib/                # config.ts, api.ts, historyApi.ts, wsClient.ts, format.ts
│   │   ├── pages/              # Discovery, Series, MatchCentre, Scorecard, Commentary, Predictions, Leaderboard, Chat, Ask AI, History (lazy), Auth, Profile, Admin
│   │   ├── stores/             # authStore, matchStore, themeStore
│   │   └── types/              # Shared TypeScript contracts
│   └── tests/                  # Frontend unit tests (history, markdown sanitization, theme store)
├── workers/
│   ├── api/                    # Cloudflare Hono API Worker (krikbuzz-live-api-*)
│   │   ├── migrations/         # 0001_init.sql .. 0004_add_revoked_tokens.sql (17 operational tables)
│   │   ├── history-migrations/ # 0001_history_init.sql (5 isolated hist_* tables)
│   │   ├── scripts/            # export-pg-to-d1.mjs, verify-d1-integrity.mjs, seed-d1.mjs, cricsheet-etl.mjs, history-batcher.mjs
│   │   ├── src/
│   │   │   ├── db/             # Drizzle D1 schema (17 tables) + historySchema.ts (5 hist_* tables)
│   │   │   ├── durable-objects/# MatchRoomDO.ts, CoordinatorDO.ts
│   │   │   ├── middleware/     # auth.ts (RBAC + fail-closed revocation), rateLimit.ts
│   │   │   ├── providers/      # cricketDataProvider.ts, cricketDataOrgProvider.ts, index.ts
│   │   │   ├── repositories/   # historyRepository.ts (parameterized read-only SQL)
│   │   │   ├── routes/         # health, auth, matches, series, predictions, chat, ask, ai, admin, history
│   │   │   ├── services/       # aiIntentRouter, aiService, cricketEngine, cricketTools, deliveryService, matchService, matchStatus, predictionService, queueConsumer, storageService, syncService
│   │   │   ├── types/          # Env (optional HISTORY_DB), Hono, auth, realtime types
│   │   │   └── utils/          # cache, coordinator, http, jwt, password, realtime, turnstile, wsSecurity
│   │   ├── tests/              # schema-parity, durable-objects, stage-d/e/f/o/p, history-etl/batcher/api
│   │   └── wrangler.toml       # Separate development / staging / production configs (HISTORY_DB unbound)
│   └── web/
│       └── wrangler.toml       # Cloudflare Workers Static Assets SPA config
├── backend/                    # Untouched Express + Prisma + PG + Redis + Simulator stack
├── docker-compose.yml          # Local Docker stack (web, api, simulator, postgres, redis)
├── render.yaml                 # Paid Render blueprint (preserved)
├── render.free.yaml            # Zero-cost Render blueprint (preserved)
└── README.md                   # Canonical project documentation (this file)
```

---

## Database Design (17 Tables — D1 & PostgreSQL Parity)

All 17 tables are maintained identically across Prisma (`backend/prisma/schema.prisma`) and Drizzle/D1 (`workers/api/migrations/0001`–`0004`):

1. `users` · 2. `series` · 3. `teams` · 4. `players` · 5. `standings` · 6. `provider_sync_logs` · 7. `matches` · 8. `innings` · 9. `balls` · 10. `predictions` · 11. `prediction_results` · 12. `chat_messages` · 13. `ai_commentaries` · 14. `match_events` · 15. `ai_conversations` · 16. `ai_messages` · 17. `revoked_tokens`

**Migrations (`workers/api/migrations/`):**
- `0001_init.sql` — All core tables, `CHECK` enums (including all 6 match statuses), `UNIQUE`, indexes, and inline foreign keys.
- `0002_add_ai_conversations.sql` — Private AI conversations & messages.
- `0003_add_non_live_match_statuses.sql` — Safe zero-drop parity marker (`abandoned`, `cancelled`, `postponed`).
- `0004_add_revoked_tokens.sql` — Durable JWT revocation (`jti`, `expires_at`).

### Isolated Historical Database (5 `hist_*` Tables — *Local Complete, Remote Incomplete*)
Separate from the 17-table live database so bulk historical data never impacts live scoring or exceeds D1 write limits (`workers/api/history-migrations/0001_history_init.sql`, `workers/api/src/db/historySchema.ts`):
- `hist_players`, `hist_career_stats`, `hist_season_stats`, `hist_competition_records`, `hist_metadata`
- Offline ETL (`cricsheet-etl.mjs`) normalizes international `T20` + `IT20` into `T20I` while keeping domestic `T20`, `IPL`, gender, `ODM`, and `MDM` distinct.
- Local reference dataset (`138,795` rows across `23,661` matches; `30.36 MB` SQLite) and 73 D1-safe multi-row SQL batches (`history-batcher.mjs`) remain **outside Git**.
- **Attribution:** Cricsheet (`https://cricsheet.org`), **ODC-By 1.0**, coverage `2001-12-19` to `2026-12-21` (pre-2001 Tests and pre-2002 ODIs excluded).

**Key SQLite/D1 adaptations:**
- `SELECT ... FOR UPDATE` replaced by single-threaded per-match `MatchRoomDO` sequencing + D1 `UNIQUE(match_id, seq)`.
- Multi-row writes use atomic `db.batch()`.
- Timestamps stored as sortable ISO-8601 UTC text; booleans as `0`/`1` integers with `CHECK`; JSON columns validated via Zod.
- **Password migration:** New signups use PBKDF2-SHA256 (`100k` iterations, 16-byte random salt). Imported legacy `bcrypt` accounts return explicit `403 LEGACY_PASSWORD_MIGRATION_REQUIRED` on Workers Free unless a pure-JS verifier is enabled (`ALLOW_LEGACY_BCRYPT_VERIFY="true"` on Workers Paid), which transparently rehashes to PBKDF2 on login.

---

## Cricket Data Normalization & Status Precedence

Implemented in `workers/api/src/providers/cricketDataOrgProvider.ts` and `workers/api/src/services/matchStatus.ts`:

- **Safe provider calls:** Query param `apikey` is stripped immediately by `stripProviderApiKey()` before caching, quota reconciliation, or logging. Daily usage is gated atomically in `CoordinatorDO` (`CRICKETDATA_DAILY_HARD_LIMIT`).
- **No synthetic ball fabrication:** `match_bbb` is strictly skipped unless `bbbEnabled === true`. Free-tier CricketData summary scores never generate fake `Ball` rows.
- **Series `endDate` year normalization (`parseSeriesDateRange`, Stage O):** Infers missing years strictly from `startDate`'s UTC year (or a single explicit 4-digit year in `seriesName`), rolls `+1` year across December→January boundaries, preserves explicit years, and returns `undefined` for malformed/ambiguous dates (eliminating JS `Date.parse()` year-`2001` bugs).
- **Ashes classification (Stage O):** Word-boundary `\bashes\b` (case-insensitive) classifies *The Ashes* and *Womens Ashes* as `international` without affecting unrelated substrings.
- **Match status precedence (`normalizeMatchStatus`, Stage O):**
  1. Terminal non-live text (`abandoned`, `cancelled`, `postponed`).
  2. Completed result text (`won by`, `match tied`, `match drawn`, etc.) or `matchEnded === true`.
  3. Explicit scheduled/not-started text (protects against stale score payloads).
  4. Active innings evidence (`hasActiveScore === true` for positive finite runs/wickets/overs) or active play/toss text (`opt to bat/bowl`, `reduced to`, `innings break`, `rain delay`, etc.) — overrides missing/`false` `matchStarted`.
  5. Explicit `matchStarted === true`.
  6. Default: `upcoming`.

---

## AI Architecture & Intent Routing (Stages O & P)

- **Direct Gemini REST (`workers/api/src/services/aiService.ts`):** Calls `generativelanguage.googleapis.com` with `x-goog-api-key` header (never in URLs or logs), distributed RPM budget/concurrency leases in `CoordinatorDO`, bounded timeouts, and isolated Google Search Grounding cooldowns.
- **Deterministic 8-Category Intent Router (`workers/api/src/services/aiIntentRouter.ts`, zero extra Gemini calls):**

| Intent | Scoped Tools | Max Rounds | Search Grounding | Response Cache TTL |
| --- | --- | ---: | --- | ---: |
| `live_match` *(priority when `matchId` set)* | `getLiveScore`, `getMatchDetails`, `getRecentCommentary` | `2` | No | **`0 s` (never cached)** |
| `rules_general` | None (`[]`) | `1` | No | `300 s` |
| `historical_records` | None (`[]`) | `1` | Yes *(fast honest refusal on cooldown)* | `120 s` |
| `season_stats` | `getTopRunScorers`, `getTopWicketTakers`, `searchMatches` (or `getSeriesDetails`, `getTournamentStandings`) | `2` | Yes | `60 s` |
| `player_stats` | `comparePlayers` or `getPlayerProfile` + `getPlayerCareerStats` | `2` | Yes | `60 s` |
| `team_stats` | `getTeamStatistics`, `searchMatches` | `2` | No | `30 s` |
| `match_results` | `searchMatches`, `getMatchDetails`, `getMatchScorecard` (or `getSeriesDetails`) | `2` | No | `20 s` |
| `ambiguous_insufficient` | None (`[]`) | `1` | No | `0 s` |

- **13 Live Read-Only D1 Retrieval Tools (`workers/api/src/services/cricketTools.ts`):** `searchMatches`, `getMatchDetails`, `getLiveScore`, `getMatchScorecard`, `getPlayerProfile`, `getPlayerCareerStats`, `comparePlayers`, `getSeriesDetails`, `getTournamentStandings`, `getTopRunScorers`, `getTopWicketTakers`, `getTeamStatistics`, `getRecentCommentary`.
- **4 Historical Read-Only Tools (*active only when `HISTORY_DB` is bound — currently local only*):** `getHistoricalPlayerStats`, `getHistoricalSeasonStats`, `getHistoricalRecords`, `compareHistoricalPlayers`. Live and historical datasets remain strictly separated.
- **Failed-turn safety *(implemented locally)*:** `/api/ai/chat` and `/api/ai/chat/stream` commit `(user, assistant)` pairs atomically in one `db.batch()` only on completed turns, so Gemini `429`/`502`/`503`/`504` errors or stream failures never leave orphaned user messages or empty ghost conversations.
- **Stage P Optimizations:**
  - **87% smaller tool schemas:** `5,490 B` (all 13 tools) → **`718 B` average**.
  - **In-flight `Promise` deduplication:** Prevents duplicate D1 queries even inside concurrent `Promise.all()` batches.
  - **Strict scope enforcement:** Rejects out-of-scope tool invocations before execution.
  - **Bounded empty-response recovery (Stage O):** After the tool loop exits without text, sends a single tool-less (`hasTools: false`, `maxAttempts: 1`) synthesis request with clean JSON tool results; if still empty, falls back to verified retrieved records via `buildToolSummaryFallback()` without inventing statistics.

---

## API & WebSocket Reference (36 Core + 9 Local Historical Routes + `/ws`)

| Area | Endpoint | Method | Auth |
| --- | --- | --- | --- |
| **Health** | `/api/health`, `/api/health/ready` | `GET` | Public |
| **Auth** | `/api/auth/signup`, `/api/auth/login` | `POST` | Public (`30/60s`) |
| **Auth** | `/api/auth/logout`, `/api/auth/me` | `POST`, `GET` | Bearer (`requireAuth`) |
| **Matches** | `/api/matches`, `/api/matches/:id`, `/api/matches/:id/balls` | `GET` | Public |
| **Matches** | `/api/matches/:id/simulate` | `POST` | Admin |
| **Series & Teams** | `/api/series`, `/api/series/:id`, `/api/series/:id/standings`, `/api/teams` | `GET` | Public |
| **Providers** | `/api/providers/status` | `GET` | Admin |
| **Predictions** | `/api/matches/:id/predictions` | `POST` | Bearer (`30/60s`) |
| **Predictions** | `/api/matches/:id/predictions/me` | `GET` | Bearer |
| **Predictions** | `/api/matches/:id/predictions/status`, `/api/matches/:id/leaderboard` | `GET` | Public |
| **Fan Chat** | `/api/matches/:id/chat` | `GET`, `POST` | Public / Bearer (`5/10s`, moderated `422`) |
| **Ask Match** | `/api/matches/:id/ask` | `POST` | Public (`20/60s`) |
| **Cricket AI** | `/api/ai/status` | `GET` | Public |
| **Cricket AI** | `/api/ai/conversations`, `/api/ai/conversations/:id` | `GET`, `POST`, `DELETE` | Bearer (owner-only IDOR `404`) |
| **Cricket AI** | `/api/ai/chat`, `/api/ai/chat/stream` | `POST` | Optional Bearer (`15/60s`, SSE) |
| **Admin** | `/api/admin/overview`, `/api/admin/ai`, `/api/admin/provider` | `GET` | Admin |
| **Admin** | `/api/admin/matches`, `/api/admin/matches/:id/status`, `/api/admin/matches/:id/deliveries`, `/api/admin/provider/sync` | `POST`, `PATCH` | Admin |
| **History *(local / `503` if unbound)*** | `/api/history/status`, `/api/history/players`, `/api/history/players/:id`, `/api/history/players/:id/career`, `/api/history/players/:id/seasons`, `/api/history/records`, `/api/history/leaderboards/batting`, `/api/history/leaderboards/bowling`, `/api/history/compare` | `GET` | Public |
| **Realtime** | `/ws?matchId=<id>&since=<SEQ>` | `WS` | Optional JWT + CSWSH Origin check (`403`) |

**Security Controls:** Exact `CORS_ORIGIN` allowlist (no wildcard in staging/production), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `/internal/*` blocked (`404`), `1 MB` JSON body cap (`413`), malformed JSON (`400`), `>=32`-char non-placeholder `JWT_SECRET` enforced on **both** HTTP and WebSocket auth when `REQUIRE_PRODUCTION_SECRETS="true"`, **fail-closed `503` on JWT revocation D1 failure *(implemented locally)***, `404` owner-only IDOR masking on `/api/ai/conversations/:id`, parameterized SQL/Drizzle throughout, and optional Cloudflare Turnstile support.

---

## Environment Variables (Names Only — Never Commit Values)

### Cloudflare API Worker (`workers/api/wrangler.toml`)
- **Non-secret `[vars]`:** `ENVIRONMENT`, `REQUIRE_PRODUCTION_SECRETS`, `CORS_ORIGIN`, `DEMO_MATCH_ID`, `JWT_EXPIRES_IN`, `GEMINI_MODEL`, `GEMINI_ENABLED`, `GEMINI_TIMEOUT_MS`, `GEMINI_MAX_OUTPUT_TOKENS`, `GEMINI_SEARCH_GROUNDING_ENABLED`, `GEMINI_RPM_BUDGET`, `GEMINI_BACKGROUND_RPM_RESERVE`, `GEMINI_MAX_CONCURRENCY`, `CRICKET_DATA_PROVIDER`, `CRICKET_DATA_BASE_URL`, `CRICKETDATA_DAILY_HARD_LIMIT`, `CRICKET_SYNC_ENABLED`, `ADMIN_NAME`, `ADMIN_EMAIL`, `ALLOW_LEGACY_BCRYPT_VERIFY`.
- **Secrets (`wrangler secret put <NAME> --env <staging|production>`):** `JWT_SECRET`, `GEMINI_API_KEY`, `CRICKETDATA_API_KEY`, `ADMIN_PASSWORD` *(seed/optional)*, `TURNSTILE_SECRET_KEY` *(optional)*.

### Frontend Build-Time (`frontend/`)
- `VITE_API_BASE_URL` — target API origin (e.g. `https://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev`).
- `VITE_WS_BASE_URL` — target WebSocket origin (e.g. `wss://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev`).

### Legacy Express / Docker Backend (`backend/.env.example`)
- `DATABASE_URL`, `DIRECT_URL`, `REDIS_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `CORS_ORIGIN`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_ENABLED`, `CRICKETDATA_API_KEY`, `CRICKET_DATA_PROVIDER`, `CRICKET_DATA_BASE_URL`, `CRICKETDATA_DAILY_HARD_LIMIT`, `CRICKET_SYNC_ENABLED`, `EMBED_SYNC_SCHEDULER`, `DEMO_MATCH_ID`, `SIMULATOR_INTERVAL_MS`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`.

---

## Local Development & Setup

### Option A — Cloudflare Workers (Local Miniflare + Frontend)
```powershell
npm --prefix workers/api install
npm --prefix frontend install
npm --prefix workers/api run db:migrate:local
npm --prefix workers/api run dev        # Local Worker API + D1 + DO
npm --prefix frontend run dev           # Vite dev server on :5173
```

### Option B — Docker Compose (Legacy Express + PostgreSQL + Redis)
```bash
cp .env.example .env
docker compose up --build
docker compose exec api npx tsx prisma/seed.ts
```
Serves web on `http://localhost:8080` and API/WS on `http://localhost:4000`.

### Option C — Legacy Backend Without Docker
```bash
npm --prefix backend install
npm --prefix frontend install
npm run db:generate && npm run db:push && npm run db:seed
npm run dev:api   # Express + /ws on :4000
npm run dev:sim   # Dedicated simulator worker
npm run dev:web   # Vite on :5173
```

### Database Migration & Integrity Utilities (`workers/api/scripts/`)
- `export-pg-to-d1.mjs` — Read-only (`BEGIN READ ONLY`) PostgreSQL → D1 SQL + JSON manifest exporter.
- `verify-d1-integrity.mjs` — Verifies 17 tables, `PRAGMA foreign_key_check === 0`, unique monotonic ball `seq`, password hash schemes, and manifest row counts.
- `seed-d1.mjs` — Idempotent UTF-8 seed generator (`--out <path>`); seeds `demo` match + `IND`/`AUS` teams, and creates an admin user **only** when `ADMIN_EMAIL` and `ADMIN_PASSWORD` are explicitly set.

---

## Testing & Verified Results

```powershell
npm --prefix workers/api run typecheck       # TypeScript strict check
npm --prefix workers/api run test:schema     # D1 17-table schema & Drizzle parity
npm --prefix workers/api run test:do         # MatchRoomDO, CoordinatorDO, WS auth/CSWSH/recovery
npm --prefix workers/api run test:stage-e    # Secret guard, concurrency, quota, Gemini REST, bcrypt gate
npm --prefix workers/api run test:stage-f    # All 36 HTTP routes + 50-client WS stress test
npm --prefix workers/api run test:stage-o    # Series dates, Ashes, match status, AI empty-response recovery, UI copy
npm --prefix workers/api run test:stage-p    # 8-intent router, 10 scenarios, dedup, parallel tools, cache, metrics
npm --prefix workers/api run verify:d1       # Local empty SQLite migration & FK check
node --test frontend/tests/*.test.mjs        # Markdown XSS sanitization & theme store
```

### Verified Local Results (Current Working Tree)
| Suite | Result | Key Metrics / Notes |
| --- | --- | --- |
| `workers/api` `typecheck` | **PASS** | `0` errors |
| `verify:d1` & `test:schema` | **PASS (`3/3`)** | 17 tables, 4 migrations, `0` FK violations, `0` duplicate ball seqs |
| `test:do` | **PASS (`14/14`)** | Concurrency, replay, DO restart persistence, CSWSH `403`, JWT revocation `401` |
| `test:stage-e` | **PASS (`8/8`)** | Concurrent writes (`1×201`+`4×409`), hard quota cap, `x-goog-api-key`, fail-closed revocation (`503`), atomic AI failed-turn persistence |
| `test:stage-f` | **PASS (`2/2`)** | 36 routes + 50 concurrent WS clients (`p50: 9.9 ms`, `p95: 33.2 ms`, `0` gaps, `0` dupes) |
| `test:stage-o` | **PASS (`4/4`)** | Year `2001` eliminated, `SLW vs AUSW` → `live`, bounded AI fallback, UI copy |
| `test:stage-p` | **PASS (`2/2`)** | All 10 AI scenarios, `87%` schema byte reduction (`5,490 B` → `718 B`), in-flight dedup, `live_match` uncached |
| `test:history` / `test:history-batcher` / `test:history-api` | **PASS (`5/5`, `3/3`, `4/4`)** | `T20I` normalization, SQL batcher limits, 9 historical API routes + AI historical tool gating |
| `frontend` `test:theme` / `test:history` / `markdown.test.mjs` | **PASS (`15/15`)** | `6/6` theme (cwd-safe), `5/5` history UI/API, `4/4` Markdown XSS sanitization |
| `frontend` production build | **PASS** | `dist/assets/index-CRwKM3k9.js` (`488.98 kB`, `gzip: 137.66 kB`) + 3 lazy history chunks |
| Chromium E2E QA (local) | **PASS** | `19/19` historical flows (full local Cricsheet DB) + live WS `ball` & `match_status` refetch with `0` reconnects and `0` errors |
| `test:stage-d` | **PASS (`7/7`)** | `10/10` consecutive runs green; covers explicit `Content-Length` + chunked streaming `413` with early stream cancel |

### Verified Live Environments
- **Staging (`*-staging.mohasinkhan9825.workers.dev`):** `61/61` live API/WS/AI/Provider checks + Playwright headless Chrome QA (`0` console/page/network errors, `48` CricketData matches synced, `7` Gemini commentaries generated).
- **Production (`*-prod.mohasinkhan9825.workers.dev`):** Live with `JWT_SECRET`, `GEMINI_API_KEY`, `CRICKETDATA_API_KEY` secrets, `CRICKET_SYNC_ENABLED="false"`, Stages O + P deployed, and `413` verified. *(The historical archive, `wsClient.ts` `match_status` fix, fail-closed revocation `503`, and atomic AI failed-turn persistence remain local and pending deployment.)*

---

## Controlled Production Deployment Plan (Stages O + P)

> **Not yet executed.** Requires explicit owner approval before running.

### 1. Pre-Deployment Checks
- Confirm `npm --prefix workers/api run typecheck`, `test:stage-o`, `test:stage-p`, `test:stage-f`, and `frontend/tests/*.test.mjs` are green (verified above).
- Confirm `workers/api/wrangler.toml` `[env.production]` keeps `CRICKET_SYNC_ENABLED = "false"`, `REQUIRE_PRODUCTION_SECRETS = "true"`, and `database_id` pointing to `krikbuzz-db-production`.
- Snapshot production D1 before any future data refresh:
  ```powershell
  npx --prefix workers/api wrangler d1 export krikbuzz-db-production --config workers/api/wrangler.toml --remote --env production --output ./backups/d1-prod-pre-op.sql
  ```

### 2. Build & Deploy Order (Zero Secrets Changed, Zero Sync Executed)
```powershell
# 1. Deploy updated API Worker (Stages O + P)
npx --prefix workers/api wrangler deploy --config workers/api/wrangler.toml --env production

# 2. Rebuild frontend with exact production workers.dev URLs and verify no stale/local refs
$env:VITE_API_BASE_URL="https://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev"
$env:VITE_WS_BASE_URL="wss://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev"
npm --prefix frontend run build
Select-String -Path "frontend/dist/assets/*.js" -Pattern "staging\.mohasinkhan|localhost:4000|onrender\.com" # Expect 0 matches

# 3. Deploy updated Web Worker (Static Assets)
npx --prefix workers/api wrangler deploy --config workers/web/wrangler.toml --env production
```

### 3. Post-Deployment Smoke & Regression Checks
- `GET /api/health/ready` → `200`, `db: "connected"`, `aiConfigured: true`, `provider: { name: "cricketdata", configured: true }`.
- `GET /api/ai/status` → `200`, `generationStatus: "ready"`.
- `GET /api/matches?includeDemo=false` & `GET /api/matches/demo` → verify existing `48` CricketData matches + `demo` remain intact.
- `WS wss://krikbuzz-live-api-prod.mohasinkhan9825.workers.dev/ws?matchId=demo&since=0` → `101`, invalid `Origin` → `403`.
- Re-test Stage N AI prompts (`q1_live`, `q2_upcoming`, `q5_highest`, DLS rules, IPL centuries) confirming Stage O fallback & Stage P routing/caching work live.
- Visually confirm provider match `/match/cricketdata-be888eef-e0b8-49c5-b0f5-807257e312b7` no longer mentions `"the simulator"`.
- *(Optional separate approval)* Run **one** `POST /api/admin/provider/sync` (`{"scope":"full"}`) to refresh the existing `2027` series `end_date` (`2001-*`) and `SLW vs AUSW` status (`upcoming` → `live`) rows in production D1.

### 4. Rollback Procedure
```powershell
npx --prefix workers/api wrangler deployments list --name krikbuzz-live-api-prod
npx --prefix workers/api wrangler rollback <PREVIOUS_VERSION_ID> --config workers/api/wrangler.toml --env production
npx --prefix workers/api wrangler rollback <PREVIOUS_WEB_VERSION_ID> --config workers/web/wrangler.toml --env production
```
If needed, restore D1 into a fresh recovery database from the exported `.sql` backup, or switch traffic back to the untouched Render stack.

---

## Current Limitations & Future Improvements

### Historical & Release-Readiness Limitations
- **Remote historical D1 incomplete:** `krikbuzz-history-db` holds batches `1–10` only (`hist_players: 14,137`, `hist_career_stats: 4,000`, remaining 3 tables empty) and is **not bound** to any Worker. Resume remaining batches after daily Free Plan D1 write resets (`100,000 rows_written/day` UTC; measured `4×` multiplier on `hist_players`, `5×` on `hist_career_stats`) before binding `HISTORY_DB`.
- **Cricsheet coverage:** `2001-12-19` to `2026-12-21` (`ODC-By 1.0`); pre-2001 Tests and pre-2002 ODIs are excluded.
- **Historical search:** Substring `LIKE '%term%'` performs a bounded scan over `14,137` player rows; 9/10 other query patterns use exact PK/secondary index seeks.
- **Legacy docs:** 8 earlier milestone `.md` files remain tracked in the root directory pending optional archival; `README.md` is the canonical documentation.
- **Google Search Grounding quota:** Currently `searchGroundingStatus: "quota_exhausted"` on the free-tier Gemini key; standard generation and D1 retrieval tools remain isolated and `ready`. Enabling Google Cloud billing restores live web-search-grounded citations.
- **CricketData free-tier coverage:** Capped at `100` hits/day (`80` hard cap, Cron disabled by default); `players`, `standings`, and `bbbEnabled` ball-by-ball feeds are unavailable on the free plan.
- **Workers Free tier:** Queues/DLQ use `ctx.waitUntil()` fallback (no persistent retry across isolate crash); R2 is disabled (`code: 10042`).
- **Admin email rotation:** Rotate the initial production admin account email to a dedicated address after assessment if desired.
