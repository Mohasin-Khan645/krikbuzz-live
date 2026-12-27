# Krikbuzz Live — API Test Matrix

**Audit Date:** 27 December 2026  
**Live Probe Script:** `audit_live_full.mjs` (**`33/33 PASS`** against `http://localhost:8080` & `http://localhost:4000`)  
**Unit/Integration Coverage:** `api.test.ts` (`10`), `security.test.ts` (`6`), `stage7Ai.test.ts` (`10`), `platform.test.ts` (`6`), `manualScoring.test.ts` (`2`)

---

| Method | Endpoint | Auth / Role | Expected | Actual | Result | Notes |
|---|---|---|---|---|---|---|
| `GET` | `/api/health` | Public | `200` `{"status":"ok"}` | `200` | **PASS** | Helmet + Nginx headers present |
| `GET` | `/api/health/ready` | Public | `200` DB + Redis ok | `200` | **PASS** | `db: connected`, `redis: connected`, `eventBusMode: redis` |
| `GET` | `/api/ai/status` | Public | `200` no secrets | `200` | **PASS** | `gemini-3.5-flash-lite`, `generationStatus: ok`, `searchGroundingStatus: quota_exhausted` |
| `POST` | `/api/auth/signup` | Public (rate limited) | `201` role forced `fan` | `201` (Vitest) | **PASS** | Duplicate → `409`; weak password → `400` |
| `POST` | `/api/auth/login` | Public (rate limited) | `200` JWT + user | `200` / malformed `400` | **PASS** | Wrong password / unknown email → uniform `401` |
| `GET` | `/api/auth/me` | Bearer Auth | `200` / unauth `401` | Unauth `401`, tampered `401` | **PASS** | No `passwordHash` returned |
| `GET` | `/api/matches` | Public | `200` array | `200` (`26` matches) | **PASS** | Supports `status`, `category`, `team`, `seriesId`, `date`, `q` |
| `GET` | `/api/matches/:id` | Public | `200` / invalid `404` | `200` (`seq: 8606`, `SIMULATED_DEMO`) | **PASS** | SQLi payload → `404` (Vitest) |
| `GET` | `/api/matches/:id/balls` | Public | `200` / `since=-1` `400` | `200` (`5` balls) / `400` | **PASS** | Strict `since >= 0` & `limit <= 1000` |
| `POST` | `/api/matches/:id/simulate` | Admin | Unauth `401` / Fan `403` / Admin `201` | Unauth `401` | **PASS** | Admin path verified in `security.test.ts` & `api.test.ts` |
| `POST` | `/api/matches/:id/predictions` | Auth (rate limited) | Unauth `401` / `201` / dup `409` / locked `409` | Unauth `401` | **PASS** | Full rules verified in `api.test.ts` & `stage2Realtime.test.ts` |
| `GET` | `/api/matches/:id/predictions/me` | Auth | Unauth `401` / `200` | Unauth `401` | **PASS** | Returns user's picks + over status |
| `GET` | `/api/matches/:id/predictions/status` | Public | `200` | `200` | **PASS** | Current innings/over/lock state |
| `GET` | `/api/matches/:id/leaderboard` | Public | `200` | `200` | **PASS** | Ordered by points & exact hits |
| `GET` | `/api/matches/:id/chat` | Public | `200` allowed only | `200` | **PASS** | Blocked messages excluded |
| `POST` | `/api/matches/:id/chat` | Auth (5/10s limit) | Unauth `401` / XSS `422` / Abuse `422` / `429` | Unauth `401` | **PASS** | Layered moderation verified in `security.test.ts` & `stage3Ai.test.ts` |
| `POST` | `/api/matches/:id/ask` | Public (IP limit) | `200` grounded answer | Verified in Vitest | **PASS** | Uses DB facts + Gemini when configured |
| `GET` | `/api/ai/conversations` | Auth | Unauth `401` / `200` own only | Unauth `401` | **PASS** | Strictly filtered by `userId` |
| `POST` | `/api/ai/conversations` | Auth | `201` | Verified in `stage7Ai.test.ts` | **PASS** | User ownership enforced |
| `GET` | `/api/ai/conversations/:id` | Auth (owner) | Cross-user `404` | Verified in `stage7Ai.test.ts` | **PASS** | IDOR blocked |
| `DELETE` | `/api/ai/conversations/:id` | Auth (owner) | Cross-user `404` | Verified in `stage7Ai.test.ts` | **PASS** | IDOR blocked |
| `POST` | `/api/ai/chat` | OptionalAuth (15/60s) | `200` JSON + tools | Verified in Stage 7/debug | **PASS** | Never exposes API key |
| `POST` | `/api/ai/chat/stream` | OptionalAuth (15/60s) | `200` SSE (`meta`, `delta`, `done`) | `200` (`4747ms`, `hasDone: true`, `hasDelta: true`, `hasError: false`) | **PASS** | Unbuffered Nginx route + `res.on('close')` |
| `GET` | `/api/series` | Public | `200` array | `200` (`1` series) | **PASS** | Cached in Redis |
| `GET` | `/api/series/:id` | Public | `200` / `404` | Verified in `platform.test.ts` | **PASS** | Includes fixtures & standings |
| `GET` | `/api/series/:id/standings` | Public | `200` / `404` | Verified in `platform.test.ts` | **PASS** | Normalized standings |
| `GET` | `/api/teams` | Public | `200` array | `200` (`46` teams) | **PASS** | Powers homepage `All Teams` filter |
| `GET` | `/api/providers/status` | Admin | Unauth `401` / Admin `200` | Unauth `401`, Admin `200` | **PASS** | Zero secrets leaked |
| `GET` | `/api/admin/overview` | Admin | Unauth `401` / Admin `200` | Unauth `401`, Admin `200` | **PASS** | No `passwordHash` or keys |
| `GET` | `/api/admin/ai` | Admin | Unauth `401` / Admin `200` | Unauth `401`, Admin `200` | **PASS** | Budget, cooldowns, concurrency, request counts |
| `GET` | `/api/admin/provider` | Admin | Unauth `401` / Admin `200` | Unauth `401`, Admin `200` | **PASS** | Quota, sync logs, `bbbEnabled` counts |
| `POST` | `/api/admin/provider/sync` | Admin | Unauth `401` / Fan `403` | Unauth `401` | **PASS** | Respects atomic Redis quota |
| `POST` | `/api/admin/matches/:id/deliveries` | Admin | Unauth `401` / Fan `403` / Admin `201` | Unauth `401` | **PASS** | Verified in `manualScoring.test.ts` |
| `WS` | `/ws?matchId=demo&since=SEQ` | Origin-validated | `evil` `403`, `allowed` `101`, `noOrigin` `101` | `403` / `101` / `101` | **PASS** | Replay ordering + 50-client fan-out verified |
| `*` | `/api/does-not-exist` | Public | `404` | `404` | **PASS** | Safe JSON error |
| `GET` | `/api/health` (evil CORS) | Public | No ACAO header | ACAO omitted | **PASS** | Wildcard disabled in production |
