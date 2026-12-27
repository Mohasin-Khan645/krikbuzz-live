# Krikbuzz Live — Security Audit

**Audit Date:** 27 December 2026  
**Scope:** Backend Express API, WebSocket hub, Redis budget/quota Lua scripts, Gemini AI integration, CricketData provider adapter, Nginx proxy, frontend bundle, and production dependencies.

---

## Static & Bundle Scan Summary

| Check | Scope | Result |
|---|---|---|
| Hardcoded secrets (`AQ.A`, `AIza...`, private keys) | `backend/src`, `frontend/src`, `frontend/dist` | **0 matches** |
| Dangerous SQL sinks (`$queryRawUnsafe`, `$executeRawUnsafe`) | `backend/src` | **0 matches** |
| Dangerous DOM sinks (`dangerouslySetInnerHTML`, `.innerHTML =`) | `frontend/src` | **0 matches** (verified by `markdown.test.mjs`) |
| Safe Redis Lua `redis.eval` usage | `aiBudget.ts`, `providerQuota.ts` | Verified parameterized keys/argv, atomic execution |
| Security headers (Helmet + Nginx) | `GET /api/health` | `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy` present |
| Unauthenticated sensitive routes | 12 protected endpoints | **12/12 returned HTTP `401`** |
| Tampered JWT probe | `GET /api/auth/me` | **HTTP `401`** |
| Cross-origin CORS probe | `Origin: https://evil.example.com` | **Blocked** (no `Access-Control-Allow-Origin` echoed) |
| Cross-origin WebSocket CSWSH probe | `ws://127.0.0.1:4000/ws` | `evil` → **`403`**, `http://localhost:8080` → **`101`**, no-`Origin` → **`101`** |

---

## Findings by Severity

### Critical: `0`
None identified.

### High: `1` (dependency advisories — no exploit verified in current code paths)
| ID | Finding | Mitigation / Action |
|---|---|---|
| SEC-H1 | `backend` `npm audit --omit=dev` reports `5 high` advisories: `zod <4.6.6` (GHSA-mrhx-c7xc-m3w5, oversized constrained collection memory exhaustion), plus Prisma CLI transitive deps (`@prisma/config`, `deepmerge-ts`, `effect`). | `frontend` has **0 vulnerabilities**. Do **not** blindly run `npm audit fix --force` (`zod@4` is a breaking major). Mitigated by Express `1mb` JSON limit, strict Zod `.max()` bounds, and server-side rate limiting. Schedule `zod@4` migration separately post-release. |

### Medium: `2`
| ID | Finding | Status / Remediation |
|---|---|---|
| SEC-M1 | Local Docker Compose defaults use known placeholders (`JWT_SECRET`, `ADMIN_PASSWORD`) for dev convenience. | **Resolved for production / Render.** `REQUIRE_PRODUCTION_SECRETS=true` in `render.yaml` causes `server.ts` to refuse startup if placeholders or wildcard `CORS_ORIGIN` are set. Override via Render Dashboard secrets. |
| SEC-M2 | Redis dependency for fail-closed AI budget (`GEMINI_ALLOW_IN_MEMORY_BUDGET_FALLBACK=false`) and immediate JWT `jti` logout revocation. | Verified in `stage72Reliability.test.ts` (AI budget fails closed if Redis is down) and live Docker test (`POST /api/auth/logout` → `revocation: "redis"`, subsequent `GET /api/auth/me` → `401`). |

### Low: `1`
| ID | Finding | Status |
|---|---|---|
| SEC-L1 | Google Search grounding quota (`429`) on current Gemini key tier. | Isolated in `searchGroundingStatus: "quota_exhausted"`; does not affect generation, tool calling, or expose provider errors/secrets. |

### Resolved Findings (Previously Open)
- **Stateless JWT logout:** Implemented Redis-backed `jti` denylist (`crypto.randomUUID()`, `POST /api/auth/logout`, checked in `requireAuth` & `optionalAuth`). Verified live: `before: 200`, `logout: { loggedOut: true, revocation: "redis" }`, `after: 401`.
- **Duplicate `X-Content-Type-Options: nosniff` header:** Scoped Nginx security headers to `location /` (SPA assets) while Helmet sets headers once on `/api/`. Verified live: `nosniff: 'nosniff'`, `frame: 'SAMEORIGIN'`, `ref: 'no-referrer'`.
- **Git repository & secret scan:** Initialized `release/production-preparation` branch with `.gitignore` verified and zero staged secrets (see `GITHUB_RELEASE_CHECKLIST.md`).

---

## Authentication, Authorization & Data Isolation Controls Verified

- **Password hashing:** `bcryptjs` cost `12`; timing-equalized dummy compare on unknown email.
- **JWT validation:** Algorithm pinned to `HS256`; signature & expiry enforced.
- **RBAC:** Signup always assigns `Role.fan` (client-supplied `role` ignored). Admin routes enforce `requireAuth` + `requireRole(Role.admin)`.
- **IDOR / Conversation isolation:** `GET /api/ai/conversations/:id`, `DELETE /api/ai/conversations/:id`, and `conversationId` writes verify `conv.userId === req.user.id` (`404` otherwise).
- **Fan Chat security:** Layer 1 deterministic checks block XSS (`<script>`, `javascript:`, event handlers, `<iframe>`, `<svg>`), threats, profanity, and spam with HTTP `422` even during Gemini `429`/`503`.
- **CricketData key handling:** `stripProviderApiKey()` removes `apikey` before logging, caching, or returning any provider payload.
- **Gemini AI tool safety:** 13 read-only tools with Zod schemas and parameterized Prisma queries only; zero arbitrary SQL execution.
- **Docker hardening:** Non-root `krikbuzz` user in `backend/Dockerfile`; static Nginx runtime in `frontend/Dockerfile`; `.env` files are never copied into images.
