# Krikbuzz Live — \$0/Month Free-Tier Deployment Guide

Blueprint: **`render.free.yaml`** (separate from the paid Starter blueprint `render.yaml`, which remains untouched).

---

## Architecture Summary

- **Frontend:** Render Free Static Site (`krikbuzz-web`, React/Vite `dist`)
- **Backend + WebSocket:** Render Free Web Service (`krikbuzz-api`, 1 instance, `512 MB RAM`, `NODE_OPTIONS=--max-old-space-size=384`)
- **PostgreSQL:** Neon Free (`1 GB` storage, `100 CU-hrs/mo`, scales to zero after `5 min` idle)
- **Redis:** Upstash Redis Free (`250 MB`, `500k cmds/mo`, TLS `rediss://`)
- **Sync Scheduler:** Embedded inside `krikbuzz-api` via `EMBED_SYNC_SCHEDULER=true` (module-level singleton + Redis distributed lock, 1-hour interval = max 48 CricketData hits/day)
- **Demo Simulator:** Disabled by default (`SIMULATOR_ENABLED=false`) to avoid exhausting Neon compute hours and Upstash command quota; admin-managed matches, manual ball-by-ball scoring, and `POST /api/matches/demo/simulate` stay fully functional.

---

## Step-by-Step Setup

### 1. Create Free Neon PostgreSQL Database
1. Create a free project at neon.tech (no credit card required).
2. Copy **two** connection strings (both with `?sslmode=require`):
   - **Pooled URL** (hostname includes `-pooler`) → set as `DATABASE_URL` in Render.
   - **Direct URL** (no `-pooler`) → set as `DIRECT_URL` in Render (used by `prisma migrate deploy` inside `dockerCommand` so DDL migrations never fail through PgBouncer transaction pooling).
3. *Temporary alternative only*: Render Free PostgreSQL works with a single URL (leave `DIRECT_URL` empty), but expires after **30 days** and is deleted 14 days later.

### 2. Create Free Upstash Redis Database
1. Create a free Redis database at upstash.com (no credit card required).
2. Copy the **TLS TCP URL** (`rediss://default:<token>@<host>:6379`) → set as `REDIS_URL` in Render. (`ioredis` enables TLS automatically for `rediss://` and uses exponential reconnect backoff + keepalive.)
3. **Volatile Redis note:** All matches, balls, predictions, chat, AI conversations, users, and **revoked JWT `jti` records** live in PostgreSQL. If Upstash restarts or wipes:
   - Revoked admin/fan tokens **stay rejected (`401`)** via the durable `revoked_tokens` table.
   - Caches rebuild automatically.
   - CricketData daily quota reconciles upward from provider `info.hitsToday`.
   - Gemini 60-second RPM sliding window resets cleanly.

### 3. Deploy Using `render.free.yaml` on Render
1. Connect `Mohasin-Khan645/krikbuzz-live` (`release/production-preparation`) in Render Blueprints and select `render.free.yaml`.
2. Populate all `sync: false` variables in the Render Dashboard:
   - `krikbuzz-api`: `DATABASE_URL`, `DIRECT_URL`, `REDIS_URL`, `ADMIN_PASSWORD` (unique strong password), `CORS_ORIGIN` (exact `https://<web>.onrender.com`, no `*`), `GEMINI_API_KEY`, `CRICKETDATA_API_KEY`.
   - `krikbuzz-web`: `VITE_API_BASE_URL` (`https://<api>.onrender.com`), `VITE_WS_BASE_URL` (`wss://<api>.onrender.com`).

### 4. Startup Sequence (No `preDeployCommand` Required)
On every boot/restart, `krikbuzz-api` runs:
```sh
DATABASE_URL="${DIRECT_URL:-$DATABASE_URL}" ./node_modules/.bin/prisma migrate deploy && ./node_modules/.bin/tsx prisma/seed.ts && node dist/server.js
```
Migrations (all additive and idempotent):
1. `20261226000000_init`
2. `20261227000000_add_ai_conversations`
3. `20261227120000_add_non_live_match_statuses`
4. `20261227180000_add_revoked_tokens`

`seed.ts` skips the sample fan account (`fan@krikbuzz.live`) automatically when `NODE_ENV=production` and never overwrites existing users or admin credentials.

---

## Free-Tier Limitations & Operational Notes
- **Sleep / Cold starts:** Render Free Web Services sleep after `15 min` with no HTTP/WS traffic; waking takes ~30–60s.
- **WebSocket disconnections:** Active WS connections disconnect when the service spins down; clients auto-reconnect and replay missed balls via `/ws?matchId=<id>&since=<SEQ>`.
- **No external 24/7 pingers:** Pingers will burn Neon's `100 CU-hrs/mo` and Render's `750 hrs/mo` workspace quota.
- **Keep `krikbuzz-api` at 1 instance** (Free tier enforces 1 replica).
- **Backup before upgrading schemas:** Run `pg_dump "$DIRECT_URL" --format=custom --file=backup.dump` before applying any future breaking migrations.
