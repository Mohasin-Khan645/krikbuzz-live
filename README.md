# Krikbuzz Live

**Production-Oriented Full-Stack Cricket Match Centre with AI**  
India AI Open — Round 2

Krikbuzz Live is a real-time cricket telemetry and fan engagement platform featuring an always-live simulated demo match (`demo`), gap-free WebSocket replay, server-locked over predictions, a live leaderboard, rate-limited AI-moderated fan chat, asynchronous AI ball commentary, and strictly grounded Ask the Match Q&A.

---

## Architecture

```
┌─────────────────┐      REST + WS (/ws)      ┌──────────────────────────┐
│  React + Vite   │ ◄───────────────────────► │   API Server (Express)   │
│  Tailwind + TS  │                           │   ws Hub + Auth + AI     │
└─────────────────┘                           └────────────┬─────────────┘
                                                           │
                                            Redis Pub/Sub (or PG LISTEN/NOTIFY)
                                                           │
                                              ┌────────────▼─────────────┐
                                              │  Simulator Worker Proc   │
                                              │  (separate container)    │
                                              └────────────┬─────────────┘
                                                           │
                                              ┌────────────▼─────────────┐
                                              │   PostgreSQL + Prisma    │
                                              └──────────────────────────┘
```

- **Separate Simulator Worker (`backend/src/simulator.ts`)**: Generates deliveries every ~3 seconds inside a PostgreSQL transaction with row-level locking (`FOR UPDATE`), commits first, and only *then* publishes the ball event via Redis Pub/Sub (when `REDIS_URL` is set) or PostgreSQL `LISTEN`/`NOTIFY` (zero extra infra for single-node runs).
- **Zero-Loss WebSocket Hub (`backend/src/services/wsHub.ts`)**: Exposes `/ws?matchId=demo&since=SEQ`. On connect/reconnect, the client is subscribed immediately and incoming live events are buffered while missed persisted balls are replayed in ascending `seq` order, deduplicated, and flushed before resuming live broadcast.
- **Three Distinct Server-Side AI Services (`backend/src/services/aiService.ts`)**:
  1. **AI Commentary**: Asynchronous one-line commentary per ball — never blocks delivery broadcasting; shows clean fallback/unavailable state without API key.
  2. **Ask the Match**: Retrieves verified numerical statistics from PostgreSQL first; Gemini only phrases grounded facts (deterministic factual fallback when unconfigured) and refuses unsupported predictions.
  3. **AI Chat Moderation**: Screens every message before persistence/broadcast, returns HTTP `422` for blocked content, and fails safely (closed) when moderation is unavailable.

---

## Environment Variables

Copy `.env.example` to `.env` (or `backend/.env`):

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `JWT_SECRET` | Yes (prod) | Strong random secret (min 16 chars; 32+ recommended) |
| `JWT_EXPIRES_IN` | No | Session expiry (default `7d`) |
| `CORS_ORIGIN` | No | Allowed frontend origin(s), comma-separated |
| `REDIS_URL` | No | Redis URL for multi-instance pub/sub + distributed rate limiting |
| `GEMINI_API_KEY` | No | Server-side Gemini API key (never exposed to frontend) |
| `GEMINI_MODEL` | No | Default `gemini-2.0-flash` |
| `DEMO_MATCH_ID` | No | Default `demo` |
| `SIMULATOR_INTERVAL_MS` | No | Delivery interval in ms (default `3000`) |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Seed | Bootstrap admin account credentials |
| `VITE_API_BASE_URL` | No | Public API base URL for split frontend hosting (empty for same-origin proxy) |
| `VITE_WS_BASE_URL` | No | Public WS base URL for split frontend hosting (empty for same-origin proxy) |

---

## Quick Start (Docker Compose)

```bash
cp .env.example .env
docker compose up --build
```

Services started:
- **Web (nginx + React SPA)**: `http://localhost:8080`
- **API + WebSocket**: `http://localhost:4000`
- **Simulator Worker**: runs continuously as its own container
- **PostgreSQL 16** & **Redis 7**

Seed the database once after startup:

```bash
docker compose exec api npx tsx prisma/seed.ts
```

---

## Local Development (Without Docker)

1. Ensure PostgreSQL is running and configure `backend/.env` from `.env.example`.
2. Install dependencies:
   ```bash
   npm --prefix backend install
   npm --prefix frontend install
   ```
3. Generate Prisma client, push schema (or run migrations), and seed:
   ```bash
   npm run db:generate
   npm run db:push
   npm run db:seed
   ```
4. Run all three processes in separate terminals:
   ```bash
   npm run dev:api   # Express + /ws server on :4000
   npm run dev:sim   # Dedicated demo match simulator worker
   npm run dev:web   # Vite dev server on :5173 (proxies /api and /ws)
   ```

Default seeded accounts:
- **Admin**: configured via `ADMIN_EMAIL` / `ADMIN_PASSWORD` (defaults in `.env.example`)
- **Fan**: `fan@krikbuzz.live` / `FanPass!2026`

---

## Database Migrations

For production deployments:

```bash
cd backend
npx prisma generate
npx prisma migrate deploy
npx tsx prisma/seed.ts
```

For schema changes during development:

```bash
cd backend
npx prisma migrate dev --name <migration_name>
```

---

## Mandatory API & WebSocket Contract

| Endpoint | Auth | Notes |
| --- | --- | --- |
| `GET /api/health` | Public | Returns `{ "status": "ok" }` |
| `POST /api/auth/signup` | Public | Always assigns `fan` role; returns `{ token, user }` |
| `POST /api/auth/login` | Public | Returns `{ token, user }` |
| `GET /api/matches` | Public | Lists matches including `demo` |
| `GET /api/matches/:id/balls?since=100` | Public | Returns `{ balls: [] }` in ascending `seq` |
| `WS /ws?matchId=demo&since=100` | Public | Native `ws` stream with buffer-replay-dedup |
| `POST /api/matches/:id/predictions` | Bearer | `{ innings, over, bucket: "0-5" \| "6-10" \| "11+" }` |
| `GET /api/matches/:id/leaderboard` | Public | Ranked prediction scores (10/3/0) |
| `POST /api/matches/:id/chat` | Bearer | Rate-limited (5 / 10s / user), moderated (`422` if blocked) |
| `POST /api/matches/:id/ask` | Public | Grounded Q&A returning `{ answer }` |
| `POST /api/matches/:id/simulate` | Admin | Triggers delivery simulation (`403` for non-admin) |

---

## Testing

```bash
npm --prefix backend run test:unit   # Scoring engine & legal-ball tests
npm --prefix backend run test:api    # Auth, RBAC, predictions, chat rate limit & moderation, ask grounding
npm --prefix backend run test:ws     # 50 simultaneous WebSocket clients, replay, ordering & latency
npm run test                         # Full test suite
```

---

## Production Deployment Notes

- **Frontend (`frontend/Dockerfile`)**: Can be deployed independently to Vercel, Netlify, or Cloudflare Pages. Set `VITE_API_BASE_URL` (e.g. `https://api.your-domain.com`) and `VITE_WS_BASE_URL` (`wss://api.your-domain.com`).
- **Backend API (`backend/Dockerfile`)**: Deploy on a container host with native WebSocket support (Render, Railway, Fly.io, Cloud Run). Run `npx prisma migrate deploy` on release.
- **Simulator Worker**: Deploy as a **separate always-on worker service** using the same backend image with command `node dist/simulator.js`. Never scale the simulator past 1 replica for the same `DEMO_MATCH_ID`, and never embed the timer inside the API server.
- **Secrets**: Configure `DATABASE_URL`, `JWT_SECRET`, `GEMINI_API_KEY`, `REDIS_URL`, and `ADMIN_PASSWORD` solely in your host's secret manager.
