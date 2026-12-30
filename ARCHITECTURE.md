# Architecture (`ARCHITECTURE.md`)

AutoShare follows a modular, zero-dependency Node.js architecture separated into configuration, infrastructure, persistence, domain services, routing, and real-time layers.

```text
                        ┌────────────────────────────────────┐
                        │  Frontend (public/index.html,      │
                        │  styles.css, app.js)               │
                        └───────────┬────────────┬───────────┘
                                    │ HTTP JSON  │ SSE /api/events
                                    │            │ WS  /ws
                        ┌───────────▼────────────▼───────────┐
                        │  server.js (HTTP + Upgrade Server) │
                        │  • Timeouts, Security Headers      │
                        │  • CSRF Guard & Rate Limiter       │
                        │  • /health, /ready, static files   │
                        │  • Graceful shutdown & cleanup job │
                        └─────┬────────────────────────┬─────┘
                              │                        │
                 ┌────────────▼──────────┐   ┌─────────▼──────────┐
                 │ Legacy /api/* routes  │   │ src/routes/v1.js   │
                 │ (backward compatible) │   │ /api/v1/* standard │
                 └────────────┬──────────┘   └─────────┬──────────┘
                              └────────────┬───────────┘
                                           ▼
     ┌─────────────────────────────────────────────────────────────────┐
     │                     Domain Services Layer                       │
     │  geo.js │ fare.js │ lifecycle.js │ matching.js │ rides.js │     │
     │  chat.js │ safety.js                                            │
     └─────────────────────────────┬───────────────────────────────────┘
                                   ▼
     ┌─────────────────────────────────────────────────────────────────┐
     │  Infrastructure: src/db.js (node:sqlite WAL + transactions),    │
     │  src/auth.js (async scrypt + SHA-256 sessions), src/ws.js,      │
     │  src/realtime.js, src/config.js, src/logger.js, src/errors.js   │
     └─────────────────────────────────────────────────────────────────┘
```

## Module Responsibilities
- `src/config.js`: Loads and validates environment variables with safe defaults for matching weights, fare rules, security limits, timeouts, and background jobs.
- `src/logger.js`: Structured JSON logger outputting to stdout/stderr with automatic redaction of passwords, tokens, OTPs, PINs, cookies, and precise coordinates.
- `src/errors.js`: Typed `AppError` hierarchy distinguishing safe client-facing `4xx` errors from masked `5xx` internal errors.
- `src/validation.js`: Strict validators for coordinates, timestamps, durations, fares, capacities, identifiers, phone numbers, and pagination.
- `src/http.js`: Security headers, legacy and v1 JSON response helpers, bounded body reader, fixed-window rate limiter, CSRF origin check, and hardened static file server.
- `src/auth.js`: Async `crypto.scrypt` password hashing (versioned `scrypt$N$r$p$salt$hash` with legacy `salt:hash` verification), SHA-256 hashed session token storage, cookie builders, and hashed phone OTP challenges.
- `src/db.js`: SQLite connection setup (`WAL`, `foreign_keys = ON`, `busy_timeout`), versioned `schema_migrations` runner, `withTransaction()` (`BEGIN IMMEDIATE` + nested `SAVEPOINT`), and `VACUUM INTO` snapshot backups.
- `src/ws.js`: Zero-dependency RFC 6455 WebSocket handshake, frame encoder/decoder, masking, ping/pong heartbeats, and payload size guards.
- `src/realtime.js`: Unified `RealtimeHub` broadcasting domain events with unique `eventId` envelopes to SSE and WebSocket clients, with leak-free timer cleanup and `closeAll()`.
- `src/services/geo.js`: Haversine distance, bearing cosine, urban road estimation, grid-cell indexing, route detour/overlap geometry, and privacy fuzzing.
- `src/services/fare.js`: Independent fare estimator and exact-reconciliation split engine (equal & distance-weighted, minimum fare, waiting/extra charges, cancellation recalculation).
- `src/services/lifecycle.js`: Enforced state machine and `ride_events` audit recorder.
- `src/services/matching.js`: Pre-filtered candidate search, normalized `MATCH_SCORE`, optimal 2/3-passenger group selection, transactional proposal creation and confirmation.
- `src/services/rides.js`: Batched N+1-free ride listing/formatting and transactional join/accept/reject/leave/close workflows.
- `src/services/chat.js`: Scoped, N+1-free private 1-on-1 DM thread listing and strict authorization.
- `src/services/safety.js`: Reports, user blocks, emergency contacts, and privacy-safe shareable ride summaries.
- `src/routes/v1.js`: Versioned `/api/v1/*` API with standardized `{ success, data, error, meta }` envelopes and idempotency support.

## Real-Time Events
Domain events emitted over both SSE (`/api/events`) and WebSocket (`/ws`):
- `RIDE_REQUEST_CREATED`
- `MATCH_FOUND`
- `PASSENGER_JOINED`
- `PASSENGER_LEFT`
- `RIDE_CONFIRMED`
- `FARE_UPDATED`
- `RIDE_STARTED`
- `RIDE_COMPLETED`
- `RIDE_CANCELLED`

Legacy UI events (`rides_updated`, `chats_updated`, `message_created`) are preserved for full backward compatibility.

## Graceful Shutdown
On `SIGINT`/`SIGTERM`, `server.js`:
1. Marks readiness probe (`/ready`) as `503 shutting_down`.
2. Clears the background expiry cleanup interval.
3. Calls `hub.closeAll()` to clear SSE/WS heartbeat timers and close sockets cleanly.
4. Closes the HTTP server and SQLite database connection.
