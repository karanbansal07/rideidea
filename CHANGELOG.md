# Changelog (`CHANGELOG.md`)

## [2.0.0] — 2026-12-31

### Added
- **Phase 0 Audit**: Comprehensive baseline audit in `PROJECT_AUDIT.md`.
- **Modular Backend Core**: `src/config.js`, `src/logger.js` (structured JSON + redaction), `src/errors.js`, `src/validation.js`, `src/http.js`.
- **Geographic & Matching Engine**: `src/services/geo.js` (Haversine, bearing cosine, urban road estimation, grid-cell spatial indexing, privacy fuzzing) and `src/services/matching.js` (configurable weighted `MATCH_SCORE`, optimal 2/3-passenger group selection, transactional proposals & confirmation).
- **Independent Fare Engine**: `src/services/fare.js` (equal & distance-weighted splits, waiting/extra charges, minimum fare, largest-remainder exact rounding, cancellation recalculation with explicit passenger consent).
- **Ride Lifecycle Engine**: `src/services/lifecycle.js` enforcing `PENDING`, `SEARCHING`, `MATCHED`, `CONFIRMED`, `READY`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`, `EXPIRED`, unique ride references (`AS-XXXXXX`), ride PINs, and `ride_events` history.
- **Safety & Privacy**: `src/services/safety.js` (reporting, blocking, emergency contacts, privacy-safe shareable ride summary).
- **Native WebSocket Support**: Zero-dependency RFC 6455 WebSocket upgrade handler (`src/ws.js`, `/ws`) alongside hardened SSE with `eventId` envelopes and full domain events.
- **Standardized API v1**: `src/routes/v1.js` (`/api/v1/*`) with `{ success, data, error, meta }` envelopes, pagination, `Idempotency-Key` support, and `GET /health` + `GET /ready`.
- **Database Schema v2**: Versioned `schema_migrations`, `withTransaction()` (`BEGIN IMMEDIATE` + nested savepoints), 9 new tables, targeted indexes, and `scripts/backup-db.js` (`VACUUM INTO`).
- **Tests & Benchmarks**: `test/matching-fare.test.js` (13 unit tests), `test/integration.test.js` (4 integration/concurrency/security/failure tests), and `scripts/benchmark.js`.
- **DevOps & Docs**: `Dockerfile`, `.dockerignore`, `.env.example`, `.github/workflows/ci.yml`, and full documentation suite (10 markdown files).

### Changed / Optimized
- Converted password hashing/verification to non-blocking async `crypto.scrypt` (`scrypt$N$r$p$salt$hash`), preserving legacy hash compatibility.
- Session tokens are now stored as SHA-256 hashes in SQLite.
- Eliminated severe N+1 queries in both `getActiveRides` (batch formatting) and `listPrivateChatsForUser` (user-scoped batched queries).
- Fixed static file path traversal boundary check (`+ path.sep`), malformed URL/Host crash handling, SSE keep-alive timer leaks, and unconditional production demo seeding.
- Frontend optimized with debounced route filtering (sequence-guarded), accessible toast notifications (replacing `alert()`), smart SSE-aware polling, cancellation confirmation, ride reference/lifecycle badges, and pending fare-change consent UI.

### Preserved
- 100% backward compatibility with all existing `/api/*` endpoints and `test/app.test.js`.
- Zero external npm runtime or dev dependencies.
