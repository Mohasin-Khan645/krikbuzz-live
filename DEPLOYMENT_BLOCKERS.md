# Krikbuzz Live — Deployment Blockers & Pre-Launch Checklist

**Audit Date:** 27 December 2026  
**Overall Verdict:** **CONDITIONAL GO** (no Critical code defects; external configuration & repo steps required before public launch)

---

## Mandatory Before Public Deployment (External Operator Actions)

| # | Action | Severity | Owner | Exact Action |
|---|---|---|---|---|
| 1 | **Set production secrets in Render Dashboard** | **Medium** | Operator | Populate strong `ADMIN_PASSWORD`, exact `CORS_ORIGIN` (no `*`), `GEMINI_API_KEY`, `CRICKETDATA_API_KEY`, `VITE_API_BASE_URL`, `VITE_WS_BASE_URL`. (`JWT_SECRET` uses `generateValue: true`; `REQUIRE_PRODUCTION_SECRETS=true` blocks boot if placeholders remain.) |
| 2 | **Push `release/production-preparation` to GitHub** | **Medium** | Operator | Follow `GITHUB_RELEASE_CHECKLIST.md` after approving the local commit. |
| 3 | **Back up PostgreSQL before production migration** | **Medium** | Operator | Use the `pg_dump` command in `RENDER_DEPLOYMENT_CHECKLIST.md` before running `prisma migrate deploy` on an existing DB. |

---

## Known Non-Blocking Limitations

| # | Item | Severity | Impact & Workaround |
|---|---|---|---|
| 1 | **Google Search grounding quota (`429`)** | **Low** | Current Gemini API key tier returns `429` for `tools: [{ googleSearch: {} }]`. Cleanly isolated (`searchGroundingStatus: "quota_exhausted"`) with zero fabricated citations. |
| 2 | **Transient Gemini `503` high-demand spikes** | **Low** | Bounded retry + clear error/Retry UI (Ask AI) and Layer 1 deterministic fallback (Fan Chat moderation) protect availability. |
| 3 | **`backend` `npm audit --omit=dev` (`5 high`)** | **High (advisory)** | `zod@3.25.76` (GHSA-mrhx-c7xc-m3w5; fix requires breaking `zod@4.6.6+`) and Prisma CLI transitive deps (`prisma@6.19.3` → `@prisma/config@6.19.3` → `deepmerge-ts@7.1.5`, `effect@3.21.0`; fix requires `prisma@8`). `frontend` has `0` vulnerabilities. Plan major upgrades separately post-release. |
| 4 | **Not yet tested on public cloud** | **Informational** | Run post-deploy smoke test checklist in `RENDER_DEPLOYMENT_CHECKLIST.md` immediately after first Render deploy. |

---

## Confirmed Ready (No Action Needed)

- PostgreSQL, Redis, API, Simulator, and Web Docker containers all healthy and persistent.
- `SIMULATED_DEMO` match isolated from Gemini API quota (`0` simulator Gemini calls).
- Atomic Redis Lua scripts for both CricketData daily quota and Gemini AI distributed budget (`GEMINI_ALLOW_IN_MEMORY_BUDGET_FALLBACK=false` in `render.yaml`).
- WebSocket CSWSH Origin protection, unbuffered Nginx SSE route, and `res.on('close')` abort handling live and verified.
- All 13 cricket retrieval tools verified read-only against live PostgreSQL.
- `frontend/dist` verified free of secrets and `0` frontend `npm audit` vulnerabilities.
