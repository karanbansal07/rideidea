# Deployment Guide (`DEPLOYMENT.md`)

## Environments
| Environment | `NODE_ENV` | `SEED_DEMO_DATA` | `SECURE_COOKIES` | `AUTH_MIN_PASSWORD_LENGTH` |
| --- | --- | --- | --- | --- |
| Development | `development` | `true` | `false` | `6` |
| Staging | `staging` | `false` | `true` | `8` |
| Production | `production` | `false` | `true` | `8`+ |

Copy `.env.example` to `.env` and configure values per environment. Never commit real credentials or `.env`.

## Running with Docker
```bash
docker build -t autoshare:2.0.0 .
docker run -d \
  --name autoshare \
  -p 3000:3000 \
  -v autoshare_data:/app/data \
  -e NODE_ENV=production \
  -e TRUST_PROXY=true \
  -e SECURE_COOKIES=true \
  -e AUTH_MIN_PASSWORD_LENGTH=8 \
  -e ALLOWED_ORIGINS=https://autoshare.example.com \
  autoshare:2.0.0
```
The container runs as the non-root `node` user and defines a `HEALTHCHECK` against `GET /health`.

## HTTPS / Reverse Proxy (Nginx / Caddy)
Terminate TLS at a reverse proxy (e.g., Caddy or Nginx) in front of AutoShare and forward WebSocket/SSE upgrade headers:
- For `/api/events` (SSE): disable buffering (`proxy_buffering off; proxy_read_timeout 1h;`).
- For `/ws` (WebSocket): forward `Upgrade` and `Connection "upgrade"`.
- Forward `X-Forwarded-For` and set `TRUST_PROXY=true`.

## Monitoring & Probes
- **Liveness**: `GET /health` -> `200 { status: "ok", uptimeSeconds, connections }`
- **Readiness**: `GET /ready` -> `200 { status: "ready", schemaVersion }` (`503` when shutting down or DB unavailable)
- **Logs**: Structured newline-delimited JSON to `stdout`/`stderr` (compatible with Docker, Loki, Datadog, CloudWatch).

## Backups & Recovery
Schedule periodic backups via cron or systemd timer:
```bash
0 * * * * cd /app && node scripts/backup-db.js /app/data/backups/autoshare-$(date +\%Y\%m\%d-\%H).db
```
Test restores periodically in staging by pointing `DB_PATH` at a backup file and verifying `GET /ready`.

## CI/CD Pipeline
GitHub Actions workflow at [.github/workflows/ci.yml](./.github/workflows/ci.yml) runs on push/PR to `main` and `develop`:
1. Node.js 22 setup
2. Full syntax check (`npm run check`)
3. Complete unit, integration, concurrency & security test suite (`npm test`)
4. Zero-dependency verification
5. Basic secret pattern scan
6. Performance benchmark smoke check (`npm run bench`)
