# AutoShare — Existing Project Audit (`PROJECT_AUDIT.md`)

**Audit Date:** 2026-12-31  
**Baseline Commit:** `8485598` (`Initial AutoShare web app`)  
**Runtime Environment:** Node.js `v22.13.1` (ESM, `"type": "module"`, zero npm dependencies, built-in `node:sqlite`)

---

## 1. Executive Summary

AutoShare already has a clean, working zero-dependency MVP built with Node.js built-in modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:path`, `node:url`, `node:test`). Users can register/log in, post rides with custom duration or no time bound, filter routes by substring, send join requests, accept/reject requests (auto-closing full rides), chat privately 1-on-1 via Server-Sent Events, and rate accepted co-riders.

Baseline test status before any changes:
- `node --test test/app.test.js`: **1/1 passed** (`590.6ms`, requires loopback network access on Windows sandbox).

However, the application is **not production-ready** due to architectural coupling (`server.js` is 876 lines), missing geographic/route matching, naive fare splitting, lack of ride lifecycle/transactions/concurrency protection, N+1 database queries, event-loop-blocking `scryptSync`, missing security headers/rate limiting/CSRF protections, missing WebSocket support, minimal test coverage, and zero DevOps/deployment artifacts.

---

## 2. Existing Project Structure

| File | Lines | Responsibility |
| --- | ---: | --- |
| `package.json` | 11 | ESM metadata, `start` and `test` scripts, zero dependencies |
| `README.md` | 25 | Basic feature list and local run/test commands |
| `.gitignore` | 10 | Ignores SQLite files, `node_modules/`, OS artifacts |
| `server.js` | 876 | HTTP server, routing, auth/rides/chat/ratings handlers, DB queries, static serving, SSE wiring |
| `src/db.js` | 182 | SQLite (`DatabaseSync`) init, WAL mode, 6 tables, 3 indexes, inline column migrations, demo seed |
| `src/auth.js` | 106 | `scryptSync` password hashing, `timingSafeEqual` verify, SQLite sessions, cookie/Bearer/query token parsing |
| `src/realtime.js` | 64 | `RealtimeHub` for SSE (`/api/events`) with 25s ping, `broadcast()`, `sendToUsers()` |
| `public/index.html` | 212 | Auth view + dashboard layout (ride form, active rides list, private 1-on-1 chat pane) |
| `public/styles.css` | 1109 | Responsive design system (desktop 2-col, tablet/mobile stacked) |
| `public/app.js` | 975 | Client state, API wrapper, SSE client, 5s polling fallback, DOM rendering, event handlers |
| `test/app.test.js` | 258 | Single end-to-end integration test |

---

## 3. Existing Functionality & Completed Implementations

- **Authentication & Sessions**: Registration, login, logout, `/api/auth/me`, salted `scrypt` hashing, random 32-byte hex session tokens stored in SQLite with 7-day TTL, `HttpOnly; SameSite=Lax` cookies plus per-tab Bearer tokens in `sessionStorage`.
- **Ride Posting & Listing**: Create rides with pickup (`source`), destination, departure label, `maxFellows` (2 or 3), estimated fare (₹20–₹5000), optional note (140 chars), and custom duration (`1..10080` mins) or `No time bound`.
- **Basic Filtering**: Case-insensitive substring filtering on `source` and `destination`.
- **Join Request & Author Controls**: Pending join requests, author accept/reject, auto-closing full rides and deleting leftover pending requests when capacity is reached, passenger leave/withdraw, author close.
- **Private 1-on-1 Chat**: Server-authorized `dm:<rideId>:<passengerId>` rooms strictly isolated to ride author and that passenger, message history (limit 100), live updates via SSE.
- **Co-Rider Ratings**: 1–5 star ratings strictly limited to accepted co-riders on the same ride; upsert via `ON CONFLICT`.
- **Frontend UI**: Responsive single-page app with quick route chips, swap button, segmented 2/3 fellows selector, live fare preview, countdown badges, pending request panel, unread indicators, quick chat prompts, inline star pickers.
- **Demo Seeding**: Automatic initial seed of 3 demo users (`aarav@demo.com`, `priya@demo.com`, `rohan@demo.com`, password `demo1234`), 2 rides, 3 private messages, and 3 ratings.

---

## 4. Existing Architecture & API Surface

```text
Browser (public/app.js, HTML/CSS)
   ├── HTTP JSON + Bearer/Cookie ──▶ server.js (monolithic handler)
   │                                    ├── src/auth.js (sessions + scrypt)
   │                                    ├── src/db.js (node:sqlite WAL)
   │                                    └── src/realtime.js (SSE hub)
   └── EventSource (/api/events?token=...) ◀──┘
```

Existing endpoints:
- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/auth/me`
- `GET /api/events` (SSE)
- `GET /api/rides?source=&destination=`
- `POST /api/rides`
- `POST /api/rides/:id/request` (alias `/join`)
- `POST /api/rides/:id/respond`
- `POST /api/rides/:id/leave`
- `DELETE /api/rides/:id`
- `POST /api/ratings`
- `GET /api/chats`
- `GET /api/messages?room=`
- `POST /api/messages`

Existing database tables:
- `users`, `sessions`, `rides`, `ride_members`, `messages`, `ratings`

---

## 5. Incomplete / Missing Implementations

1. **Ride Matching Engine**: No coordinate support, Haversine distance, geographic grid/geohash indexing, direction/bearing compatibility, route overlap/detour calculation, configurable scoring weights, or optimal 2/3-passenger group formation.
2. **Fare Calculation Engine**: Inline `Math.ceil(estimated_fare / splitTarget)` only. No distance-weighted splitting, minimum fare, waiting/extra charges, exact sum/rounding adjustment, cancellation recalculation, or passenger fare-change confirmation.
3. **Ride Lifecycle State Machine**: Only `open | full | closed`. Missing `PENDING`, `SEARCHING`, `MATCHED`, `CONFIRMED`, `READY`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`, `EXPIRED`, transition validation, ride reference codes, replacement matching, and audit history.
4. **Database Maturity**: No versioned migrations table, no transactions (`BEGIN IMMEDIATE`), no backup/restore utility, no indexes for `sessions(user_id)`, `sessions(expires_at)`, `rides(creator_id)`, `rides(expires_at)`, `ride_members(user_id, status)`, or geo cells.
5. **Security & Passenger Safety**: No rate limiting, CSRF defense, security headers, `Secure` cookies in HTTPS, password policy config, request/response timeouts, ride PIN, passenger reporting/blocking, emergency contacts, ride sharing summary, or privacy-aware location fuzzing.
6. **API Standardization**: Non-uniform response shapes, no `/api/v1/*` versioning, no pagination metadata, no idempotency keys, no standardized error codes.
7. **Real-Time Communication**: SSE only; no native WebSocket upgrade endpoint, no structured domain events (`MATCH_FOUND`, `RIDE_CONFIRMED`, `FARE_UPDATED`, etc.), no duplicate-event protection (`eventId`).
8. **Testing**: Only 1 happy-path integration test; no unit tests, concurrency tests, failure-handling tests, security tests, or performance benchmarks.
9. **DevOps & Operations**: No `/health` or `/ready` endpoints, no structured JSON logging, no graceful shutdown, no env validation, no Dockerfile, `.dockerignore`, `.env.example`, backup script, or GitHub Actions CI workflow.
10. **Documentation**: Only a 25-line `README.md`.

---

## 6. Bugs & Potential Bugs Identified

1. **Path Traversal Boundary Bug** (`server.js:354`): `resolved.startsWith(PUBLIC_DIR)` lacks trailing `path.sep` (`PUBLIC_DIR + path.sep`), allowing prefix collision with sibling directories (e.g., `public-backup`).
2. **Malformed URL / Host Header Crash** (`server.js:390`): `new URL(req.url, \`http://${req.headers.host || 'localhost'}\`)` runs outside the `try/catch` block; malformed `Host` headers or URLs can throw unhandled exceptions.
3. **Race Conditions on Capacity & Joins** (`server.js:571-588`, `639-671`): Check-then-insert/update sequences run without a SQLite transaction, risking duplicate/inconsistent counts or overbooking under concurrent requests.
4. **Silent Input Coercion** (`server.js:503-504`): Invalid `maxFellows` silently becomes `3`, and invalid/out-of-range `estimatedFare` silently clamps to `[20, 5000]` or defaults to `90` instead of returning HTTP `400`.
5. **Graceful Shutdown Hang** (`server.js:858-864`): `RealtimeHub` never clears active `setInterval` keep-alive timers or closes open SSE connections on server shutdown.
6. **Production Demo Seeding** (`src/db.js:115-182`): `seedIfEmpty()` always inserts demo accounts (`demo1234`) regardless of `NODE_ENV`.
7. **Frontend Keystroke Flooding & Stale Responses** (`public/app.js:737-738`): `loadRides()` fires on every `input` event without debouncing or sequence/abort checks.
8. **Redundant Unconditional Polling** (`public/app.js:954-965`): `setInterval(..., 5000)` polls chats/messages and re-renders all rides even when SSE is connected, causing flicker and unnecessary DB load.
9. **Blocking `alert()` Dialogs** (`public/app.js:892,913,927`): Uses native `alert()` for errors instead of accessible inline notifications.
10. **README / Environment Mismatch** (`README.md:14`, `package.json:9`): README claims `tested on Node v24.20.0` (current environment is `v22.13.1`); `npm test` runs `node test/app.test.js` instead of `node --test`.
11. **Missing `db.close()` Guard in Test Helper / Unused `full` Status**: `ride_members` accepts/leaves transitions can temporarily set `status = 'full'`, while `respond` sets `'closed'` immediately — inconsistent status semantics.
12. **Password Min Length Too Low** (`server.js:402`): Allows 4-character passwords.

---

## 7. Performance Bottlenecks

1. **Severe N+1 & Full-Table Scan in `listPrivateChatsForUser`** (`server.js:236-349`):
   - Queries `SELECT DISTINCT m.room_key FROM messages m WHERE m.room_key LIKE 'dm:%'` for **all users globally** (not scoped to `userId`).
   - Then runs up to **8 separate SQL queries per conversation pair** inside a JS loop (ride lookup, passenger lookup, last message, message count, request status, accepted count, rating avg, my rating).
2. **N+1 Queries in `getAllActiveRides`** (`server.js:181-204`):
   - Calls `formatRide()` for each ride, executing 3 additional SQL queries per ride (`ride_members`, `ratings` map, `myRatings`). For 100 rides = 301 queries per request.
3. **Synchronous Event-Loop Blocking** (`src/auth.js:11,22`):
   - `crypto.scryptSync` blocks the single Node.js event loop thread on every login and registration (~40–100ms CPU per call).
4. **Full In-Memory Text Filtering** (`server.js:183-203`):
   - Fetches top 100 rides and filters in JS rather than using indexed SQL/geo candidate pre-filtering.
5. **Lazy Expiry Only**:
   - Expired rides and expired sessions accumulate in SQLite until specific routes are called.
6. **Unbounded SSE Client Set**:
   - If a client write fails in `broadcast`/`sendToUsers`, the client is deleted from `this.clients`, but its `keepAlive` interval is NOT cleared until `res` emits `close`.

---

## 8. Security Vulnerabilities

| Severity | Issue | Location |
| --- | --- | --- |
| High | Missing rate limiting (brute-force login/register, message spam) | `server.js` |
| High | Missing security HTTP headers (CSP, X-Frame-Options, nosniff, Referrer-Policy, HSTS) | `server.js` |
| High | No CSRF mitigation for cookie-authenticated state-changing requests | `server.js` / `src/auth.js` |
| Medium | Session token passed in query string `?token=` (logged by proxies/history) | `src/auth.js:72`, `public/app.js:209` |
| Medium | Static file `startsWith(PUBLIC_DIR)` missing path separator check | `server.js:354` |
| Medium | Missing `Secure` cookie flag in HTTPS/production | `src/auth.js:99-102` |
| Medium | Missing request/headers/keep-alive timeouts (slowloris DoS risk) | `server.js:389` |
| Medium | Unhandled `Host` / `req.url` parsing outside `try/catch` | `server.js:390` |
| Medium | Demo accounts seeded unconditionally even in production | `src/db.js:115` |
| Medium | Weak password minimum (4 chars) and no account/session enumeration hardening | `server.js:402` |
| Low | `JSON.stringify` of user/error responses lacks `X-Content-Type-Options: nosniff` | `server.js:30` |

Note: SQL queries **already use parameterized statements** throughout (`?` placeholders), and frontend HTML rendering **already uses `escapeHtml()`** consistently.

---

## 9. Recommended Incremental Implementation Order

1. **Modular Backend Core (`src/config.js`, `src/logger.js`, `src/errors.js`, `src/http.js`, `src/validation.js`)**: Centralized config validation, structured JSON logging with secret redaction, error hierarchy, security headers, timeouts, rate limiting, CSRF check, and safe static serving.
2. **Async Auth & Security (`src/auth.js`)**: Convert `scryptSync` → async `scrypt`, add `Secure` cookie handling, session cleanup, user-scoped safety fields.
3. **Database Schema v2 & Migrations (`src/db.js`, `src/db/migrations.js`)**: Formal `schema_migrations` table, transaction helper (`withTransaction` using `BEGIN IMMEDIATE`), geo columns, lifecycle states, ride PIN/reference, `ride_events`, `match_proposals`, `fare_agreements`, `safety_reports`, `user_blocks`, `emergency_contacts`, `idempotency_keys`, targeted indexes, and eliminating N+1 queries.
4. **Domain Services**:
   - `src/services/geo.js`: Haversine, bearing, geohash/grid cell indexing, detour & route overlap geometry.
   - `src/services/fare.js`: Independent equal & distance-weighted fare splitting, min fare, waiting/extra charges, exact paise/unit rounding reconciliation, cancellation recalculation with consent flag.
   - `src/services/matching.js`: Configurable weighted scoring (`MATCH_SCORE`), geographic candidate pre-filtering, optimal 2- and 3-passenger group selection, concurrency-safe group creation.
   - `src/services/lifecycle.js`: Valid state machine transitions (`PENDING` → `SEARCHING` → `MATCHED` → `CONFIRMED` → `READY` → `IN_PROGRESS` → `COMPLETED` / `CANCELLED` / `EXPIRED`), event recording, unique reference & PIN generation.
   - `src/services/rides.js`: Existing board operations optimized with batch queries + transactional safety + replacement matching + expiry sweep.
   - `src/services/chat.js`: Eliminated N+1 thread query + existing private DM authorization preserved.
   - `src/services/safety.js`: Passenger report, block, emergency contact, privacy-aware location fuzzing, shareable summary.
5. **Real-Time Upgrade (`src/realtime.js`, `src/ws.js`)**: Fix SSE timer leak, add native RFC 6455 WebSocket upgrade support (`/ws`), heartbeats, auth during upgrade, duplicate-event `eventId`, and all domain events.
6. **Versioned API & Health Endpoints (`src/routes/v1.js`, `server.js`)**: Preserve all existing `/api/*` endpoints unchanged in contract while adding `/api/v1/*` with `{ success, data, error, meta }`, pagination, idempotency, plus `GET /health` and `GET /ready`.
7. **Frontend Optimization (`public/*`)**: Debounce filters, eliminate redundant polling when live, toast notifications instead of `alert()`, accessible forms, cancellation confirmation, fare breakdown & lifecycle/safety controls, match-found notifications, optional coordinates/matching UI.
8. **Testing & Performance Benchmarks (`test/*`, `scripts/benchmark.js`)**: Preserve `test/app.test.js`, add 20+ comprehensive unit/integration/concurrency/security/failure tests using `node:test`, plus matching & query benchmarks.
9. **DevOps & Documentation**: `Dockerfile`, `.dockerignore`, `.env.example`, `.github/workflows/ci.yml`, `scripts/backup-db.js`, and all 10 markdown docs.
