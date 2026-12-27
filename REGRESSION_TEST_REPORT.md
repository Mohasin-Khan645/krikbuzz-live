# Krikbuzz Live — Regression Test Report

**Audit Date:** 27 December 2026  
**Executed Fresh Against:** Current source + running Docker stack (`postgres:5432`, `redis:6379`, `api:4000`, `web:8080`)

---

## 1. Backend Vitest Regression Suite (Single Clean Run)

Command run inside Docker network with `GEMINI_API_KEY=` (isolated from external free-tier quotas) and `simulator` temporarily stopped strictly for `ws50.test.ts` isolation (restarted immediately after):

- **Test Files:** `11 passed (11)`
- **Tests:** **`68 passed (68)`**
- **Duration:** `30.98s`

| Suite | Tests | Result | Duration |
|---|---:|---|---:|
| `tests/stage7Ai.test.ts` | 10 | **PASS** | `653ms` |
| `tests/stage3Ai.test.ts` | 5 | **PASS** | `941ms` |
| `tests/cricketEngine.test.ts` | 9 | **PASS** | `15ms` |
| `tests/stage2Realtime.test.ts` | 5 | **PASS** | `2513ms` |
| `tests/security.test.ts` | 6 | **PASS** | `3405ms` |
| `tests/cricketDataOrg.test.ts` | 8 | **PASS** | `811ms` |
| `tests/platform.test.ts` | 6 | **PASS** | `875ms` |
| `tests/api.test.ts` | 10 | **PASS** | `1477ms` |
| `tests/stage72Reliability.test.ts` | 6 | **PASS** | `526ms` |
| `tests/manualScoring.test.ts` | 2 | **PASS** | `961ms` |
| `tests/ws50.test.ts` | 1 | **PASS** | `1346ms` |
| **Total Backend** | **68** | **68/68 PASS** | — |

### 50-Client WebSocket Fan-Out Metrics (`ws50.test.ts`)
```json
{
  "clients": 50,
  "ballsBroadcast": 3,
  "totalDeliveries": 150,
  "missingSequences": 0,
  "duplicateDeliveries": 0,
  "latencyMs": { "min": 25, "p50": 31, "p95": 33, "max": 33 }
}
```

### Redis Pub/Sub Separate-Client Probe
`TWO_INSTANCE_REDIS_PUBSUB: {"m":"{\"seq\":1,\"ok\":true}","ms":1}`

---

## 2. Frontend Unit Tests & Builds

| Check | Result | Output |
|---|---|---|
| `frontend/tests/theme.test.mjs` | **PASS** (`6/6`) | Navy default, light persistence, invalid/corrupt fallback, Toggle a11y, store enum |
| `frontend/tests/markdown.test.mjs` | **PASS** (`4/4`) | No `dangerouslySetInnerHTML`/`.innerHTML`, H1–H4, nested lists, tables, code copy, URL sanitization, LaTeX |
| `npm --prefix backend run build` | **PASS** | `prisma generate` + `tsc -p tsconfig.json` (`0` errors) |
| `npm --prefix frontend run build` | **PASS** | `tsc -b && vite build` (`index-BkwgMbT7.js 473.69 kB`, `index-BDiSpr1i.css 32.94 kB`) |
| Docker `web` rebuild (after `1024px` nav fix) | **PASS** | `index-1pkA9O4N.js`, `index-CSDry8yz.css` |

---

## 3. Live Integration & Browser QA

| Check | Total | Passed | Failed | Notes |
|---|---:|---:|---:|---|
| Live HTTP / RBAC / SSE matrix (`audit_live_full.mjs`) | 33 | **33** | 0 | Real Gemini SSE returned `200`, `4747ms`, `hasDelta: true`, `hasDone: true`, `hasError: false` |
| Live CSWSH WebSocket Origin probe | 3 | **3** | 0 | `evil` → `403`, `localhost:8080` → `101`, no-`Origin` → `101` |
| Viewport overflow sweep (`360`, `390`, `430`, `768`, `1024`, `1440`, `1920` × `/` & `/ai`) | 14 | **14** | 0 | Caught & fixed `1024×768` nav overflow in `AppShell.tsx` |
| Browser console errors / uncaught JS exceptions | — | **0** | 0 | Verified across all 14 routes and 7 viewports |
| Theme toggle & refresh persistence | 1 | **1** | 0 | `navy` → `light` → reload `light` |
| Fan Chat → Ask AI hint check (`/match/demo/chat`) | 1 | **1** | 0 | `hasAskHintInChat: true` |
| Popular Teams removal check (`/`) | 1 | **1** | 0 | `hasPopularTeams: false` |
| Broken images across all 14 routes | 14 | **14** | 0 | `brokenImgs: 0` on every route |

*Note:* During the automated rapid cold-navigation sweep (`audit_browser_7vp.mjs`), the first 3 initial routes (`/`, `/series`, `/match/demo`) sampled `innerText.length` at `800ms`–`1800ms` before the lazy initial bundle finished painting; subsequent routes rendered full content (`423`–`14048` chars), and prior visual screenshot QA confirmed full content rendering on `/`, `/ai`, `/match/demo/ask`, and `/match/demo/chat`.
