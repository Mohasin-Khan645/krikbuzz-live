# Krikbuzz Live — Local Development Stack Starter (Windows PowerShell)
# Starts local PostgreSQL 17 cluster, pushes schema & seeds if needed,
# and launches API server, separate simulator worker, and Vite dev server.

$ErrorActionPreference = "Stop"
$pgBin = "C:\Program Files\PostgreSQL\17\bin"
$pgData = ".local\pgdata"

if (-not (Test-Path "$pgData\PG_VERSION")) {
  New-Item -ItemType Directory -Force -Path ".local" | Out-Null
  & "$pgBin\initdb.exe" -D $pgData -U krikbuzz -A trust --encoding=UTF8
}

& "$pgBin\pg_ctl.exe" -D $pgData status | Out-Null
if ($LASTEXITCODE -ne 0) {
  & "$pgBin\pg_ctl.exe" -D $pgData -l ".local\pg.log" -o "-p 5433 -h 127.0.0.1" start
  Start-Sleep -Seconds 2
}

$env:DATABASE_URL = "postgresql://krikbuzz@127.0.0.1:5433/krikbuzz_live?schema=public"
& "$pgBin\createdb.exe" -h 127.0.0.1 -p 5433 -U krikbuzz krikbuzz_live 2>$null

Push-Location backend
.\node_modules\.bin\prisma.cmd db push --skip-generate
.\node_modules\.bin\tsx.cmd prisma/seed.ts
Pop-Location

Start-Process -FilePath "npm.cmd" -ArgumentList "--prefix", "backend", "run", "dev" -WorkingDirectory "$PWD" -WindowStyle Normal
Start-Process -FilePath "npm.cmd" -ArgumentList "--prefix", "backend", "run", "dev:sim" -WorkingDirectory "$PWD" -WindowStyle Normal
Start-Process -FilePath "npm.cmd" -ArgumentList "--prefix", "frontend", "run", "dev" -WorkingDirectory "$PWD" -WindowStyle Normal

Write-Host ""
Write-Host "Krikbuzz Live stack started:" -ForegroundColor Green
Write-Host "  Frontend : http://localhost:5173"
Write-Host "  API / WS : http://localhost:4000  (/ws?matchId=demo&since=0)"
Write-Host "  Postgres : 127.0.0.1:5433 (database: krikbuzz_live)"
