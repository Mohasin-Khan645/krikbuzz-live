# Krikbuzz Live — GitHub Release Checklist

**Target Branch:** `release/production-preparation`  
**Status:** Local commit prepared (NOT pushed — waiting for explicit approval)

---

## Pre-Push Verification

- [x] `.gitignore` excludes `.env`, `.env.*`, `backend/.env`, `frontend/.env`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `node_modules/`, `dist/`, `backend/dist/`, `frontend/dist/`, `*.log`, `coverage/`.
- [x] `git init -b release/production-preparation` executed cleanly.
- [x] Automated staged-file secret scan executed on every tracked file (checking `AQ.A`, `AIza...`, private keys, real API key values — zero matches).
- [x] `backend/.env` and root `.env` confirmed ignored (`git check-ignore`).
- [x] No `node_modules/`, `dist/`, or `.env` files staged or committed.
- [x] Clean initial release commit prepared on `release/production-preparation`.

## Push Commands (Run Only After Approval)

```powershell
# Add your private GitHub repository remote
git remote add origin https://github.com/<your-username>/<your-repo>.git

# Push release branch (do NOT force-push)
git push -u origin release/production-preparation
```

## Post-Push Checks

- Confirm GitHub Secret Scanning / Push Protection shows `0` alerts.
- Confirm `backend/.env` is **not** visible in the repository tree on GitHub.
- Confirm `render.yaml`, `backend/prisma/migrations/`, and `.env.example` are present.
