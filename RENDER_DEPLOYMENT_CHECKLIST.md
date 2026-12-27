# Krikbuzz Live — Render Deployment Checklist

**Blueprint File:** `render.yaml`  
**Architecture:** PostgreSQL (`krikbuzz-postgres`), Redis (`krikbuzz-redis`), Docker API + WebSocket (`krikbuzz-api`), Single-replica Simulator Worker (`krikbuzz-simulator`), Static Web Frontend (`krikbuzz-web`).

---

## 1. Complete Render Environment Variable Checklist

### `krikbuzz-api` (Docker Web Service — Plan: `starter`, Port `4000`, Health Check `/api/health`)

> **Why `starter` is required:** Render's `free` web tier does not run `preDeployCommand` and spins down after idle periods, disconnecting persistent WebSocket clients. Use `starter` (or higher) for reliable migrations and always-on `/ws` connections.

| Variable | Required | Secret | Purpose | Source |
|---|---|---|---|---|
| `NODE_ENV` | Yes | No | Production mode | `render.yaml` (`production`) |
| `REQUIRE_PRODUCTION_SECRETS` | Yes | No | Fail-fast if placeholder JWT/Admin/wildcard CORS used | `render.yaml` (`"true"`) |
| `PORT` | Yes | No | Container listen port | `render.yaml` (`4000`) |
| `DATABASE_URL` | Yes | Yes | PostgreSQL connection string | `fromDatabase: krikbuzz-postgres` |
| `REDIS_URL` | Yes | Yes | Redis cache, pub/sub, AI budget & JWT revocation | `fromService: krikbuzz-redis` |
| `JWT_SECRET` | Yes | Yes | HS256 JWT signing key (32+ random bytes) | `render.yaml` (`generateValue: true`) |
| `JWT_EXPIRES_IN` | Yes | No | Token lifetime | `render.yaml` (`7d`) |
| `CORS_ORIGIN` | Yes | No | Exact frontend URL(s) for CORS & WS CSWSH check (no `*`) | Render Dashboard (e.g. `https://krikbuzz-web.onrender.com`) |
| `ADMIN_NAME` | Yes | No | Initial seeded admin display name | `render.yaml` (`Match Admin`) |
| `ADMIN_EMAIL` | Yes | No | Initial seeded admin login email | `render.yaml` (`admin@krikbuzz.live`) |
| `ADMIN_PASSWORD` | Yes | Yes | Strong unique admin password (never placeholder) | Render Dashboard |
| `DEMO_MATCH_ID` | Yes | No | Demo match ID | `render.yaml` (`demo`) |
| `SIMULATOR_INTERVAL_MS` | Yes | No | Demo ball cadence reference for admin health | `render.yaml` (`3000`) |
| `GEMINI_API_KEY` | Yes (for AI) | Yes | Backend-only Gemini API key | Render Dashboard |
| `GEMINI_MODEL` | Yes | No | Active supported Gemini model | `render.yaml` (`gemini-3.5-flash-lite`) |
| `GEMINI_ENABLED` | Yes | No | Master AI toggle | `render.yaml` (`"true"`) |
| `GEMINI_TIMEOUT_MS` | Yes | No | SDK request timeout (ms) | `render.yaml` (`30000`) |
| `GEMINI_MAX_OUTPUT_TOKENS` | Yes | No | Max tokens per AI response | `render.yaml` (`2048`) |
| `GEMINI_SEARCH_GROUNDING_ENABLED` | Yes | No | Enable Google Search grounding (independent quota) | `render.yaml` (`"true"`) |
| `GEMINI_RPM_BUDGET` | Yes | No | Shared Redis requests-per-minute budget | `render.yaml` (`12`) |
| `GEMINI_BACKGROUND_RPM_RESERVE` | Yes | No | Reserve kept free for Ask AI / Ask Match | `render.yaml` (`4`) |
| `GEMINI_MAX_CONCURRENCY` | Yes | No | Max simultaneous Gemini calls across instances | `render.yaml` (`3`) |
| `GEMINI_ALLOW_IN_MEMORY_BUDGET_FALLBACK` | Yes | No | Fail closed when Redis is down in production | `render.yaml` (`"false"`) |
| `CRICKET_DATA_PROVIDER` | Optional | No | CricketData provider mode (`cricketdata` or `none`) | `render.yaml` (`cricketdata`) |
| `CRICKETDATA_API_KEY` | Optional | Yes | CricketData.org API key (stripped from responses) | Render Dashboard |
| `CRICKET_DATA_BASE_URL` | Optional | No | CricketData base URL | `render.yaml` (`https://api.cricapi.com/v1`) |
| `CRICKETDATA_DAILY_HARD_LIMIT` | Optional | No | Redis daily hard quota cap | `render.yaml` (`80`) |

### `krikbuzz-simulator` (Docker Worker — `numInstances: 1`)
Runs both the simulated demo match worker (never calls Gemini; uses `deterministic-demo`) and the scheduled CricketData.org discovery sync worker (`syncDiscoveryMatches()`).

Receives:
- Core: `NODE_ENV`, `DATABASE_URL`, `REDIS_URL`, `DEMO_MATCH_ID`, `SIMULATOR_INTERVAL_MS`, `SIMULATOR_ENABLED="true"`
- AI (optional parity): `GEMINI_API_KEY` (`sync: false`), `GEMINI_MODEL` (`gemini-3.5-flash-lite`)
- CricketData discovery sync (matches `krikbuzz-api`): `CRICKET_DATA_PROVIDER` (`cricketdata`), `CRICKETDATA_API_KEY` (`sync: false`, set in Render Dashboard), `CRICKET_DATA_BASE_URL` (`https://api.cricapi.com/v1`), `CRICKETDATA_DAILY_HARD_LIMIT` (`80`), `CRICKET_SYNC_ENABLED` (`"true"`), `CRICKET_SYNC_INTERVAL_MS` (`3600000` — 1 hr, max 48 hits/day under the 80 hard limit)

Keep `numInstances: 1` so neither ball deliveries nor scheduled provider syncs duplicate.

### `krikbuzz-web` (Static Site — `frontend/dist`)

| Variable | Required | Secret | Purpose | Source |
|---|---|---|---|---|
| `VITE_API_BASE_URL` | Yes | No | Public HTTPS URL of `krikbuzz-api` | Render Dashboard (e.g. `https://krikbuzz-api.onrender.com`) |
| `VITE_WS_BASE_URL` | Yes | No | Public WSS URL of `krikbuzz-api` | Render Dashboard (e.g. `wss://krikbuzz-api.onrender.com`) |

---

## 2. Database Backup & Migration Commands

### Local Docker PostgreSQL Backup (`pg_dump`)
```powershell
docker compose exec -T postgres pg_dump -U krikbuzz -d krikbuzz_live --clean --if-exists > "backup_$(Get-Date -Format 'yyyyMMdd_HHmmss').sql"
```

### Remote Production PostgreSQL Backup (`pg_dump`)
```powershell
pg_dump "$env:DATABASE_URL" --format=custom --file="krikbuzz_prod_$(Get-Date -Format 'yyyyMMdd_HHmmss').dump"
```

### Production Migration Command (Configured in `render.yaml` `preDeployCommand`)
```sh
./node_modules/.bin/prisma migrate deploy && ./node_modules/.bin/tsx prisma/seed.ts
```

Migrations included (in execution order — all additive/safe):
1. `backend/prisma/migrations/20261226000000_init/migration.sql`
2. `backend/prisma/migrations/20261227000000_add_ai_conversations/migration.sql`
3. `backend/prisma/migrations/20261227120000_add_non_live_match_statuses/migration.sql`

> **Production seed restriction:** When `NODE_ENV=production`, `prisma/seed.ts` **skips creating the hardcoded sample fan account** (`fan@krikbuzz.live`). It only seeds the admin account (using `ADMIN_EMAIL` / `ADMIN_PASSWORD` from Render env vars, never updating existing real users) and the idempotent demo/team baseline. Set `SEED_SAMPLE_FAN=true` only in non-production environments if sample fan seeding is explicitly needed.

---

## 3. Post-Deploy Smoke Test Checklist

1. `GET https://<api>/api/health` → `{"status":"ok"}`
2. `GET https://<api>/api/health/ready` → `db: connected`, `redis: connected`, `eventBusMode: redis`
3. `GET https://<api>/api/ai/status` → `configured: true`, `model: gemini-3.5-flash-lite` (no key leaked)
4. Verify WebSocket connection at `wss://<api>/ws?matchId=demo&since=0`
5. Verify login, logout (`POST /api/auth/logout` revokes `jti`), and Fan → Admin `403`
6. Verify `/ai` Ask AI streams responses and `/match/demo/chat` Fan Chat stays separate
7. Verify `krikbuzz-api` logs show zero `SECURITY WARNING` lines
