# AutoShare

A **zero-dependency Node.js** web application that connects commuters at railway stations, metro stations, bus stops, and pickup points to share auto-rickshaw rides and split fares between 2 or 3 passengers.

## Key Features
- **Authentication & Sessions**: Async `crypto.scrypt` password hashing, SHA-256 hashed session tokens in SQLite (`node:sqlite`), Bearer + `HttpOnly` cookie auth, phone OTP verification challenge architecture.
- **Geographic Ride Matching Engine**: Haversine distance, spatial grid-cell candidate pre-filtering, bearing/direction compatibility, detour & route overlap scoring, configurable `MATCH_SCORE` weights, and optimal 2- or 3-passenger group selection.
- **Independent Fare Calculation Engine**: Equal and distance-weighted splitting, minimum fare, waiting & extra charges, exact currency reconciliation via largest-remainder rounding, and consent-required recalculation after cancellations.
- **Reliable Ride Lifecycle**: Enforced finite state machine (`PENDING`, `SEARCHING`, `MATCHED`, `CONFIRMED`, `READY`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`, `EXPIRED`), ride reference codes, unique ride PINs, and `ride_events` audit history.
- **Private 1-on-1 Chat & Ratings**: Server-authorized DM rooms (`dm:<rideId>:<passengerId>`), live updates via SSE (`/api/events`) and native RFC 6455 WebSockets (`/ws`), and 1–5 star co-rider ratings.
- **Passenger Safety**: Reporting, blocking (hides blocked users' rides/matches), emergency contacts, and privacy-safe shareable ride summaries.
- **Zero Dependencies**: Built exclusively with Node.js built-in modules (`node:http`, `node:sqlite`, `node:crypto`, `node:fs`, `node:path`, `node:url`, `node:test`).

## Requirements
- **Node.js `>=22.5.0`** (verified on **Node.js `v22.13.1`**)

## Quick Start
```bash
cp .env.example .env
npm start
```
Open `http://localhost:3000`.

## Scripts
```bash
npm run check      # Syntax check across all backend modules
npm test           # Run all unit, integration, concurrency, and security tests
npm run test:unit  # Run pure unit tests only
npm run bench      # Run matching & query performance benchmark
npm run backup     # Create a consistent SQLite VACUUM INTO snapshot backup
```

## Documentation Index
- [PROJECT_AUDIT.md](./PROJECT_AUDIT.md) — Phase 0 baseline audit of the original codebase
- [ARCHITECTURE.md](./ARCHITECTURE.md) — Modular system architecture & real-time design
- [API_DOCUMENTATION.md](./API_DOCUMENTATION.md) — Legacy `/api/*` and standardized `/api/v1/*` endpoints
- [DATABASE_SCHEMA.md](./DATABASE_SCHEMA.md) — SQLite schema v2, migrations, indexes, and Postgres/PostGIS path
- [MATCHING_ALGORITHM.md](./MATCHING_ALGORITHM.md) — Geo-filtering, scoring formula, and group optimization
- [SECURITY.md](./SECURITY.md) — Security controls, privacy measures, and safety features
- [DEPLOYMENT.md](./DEPLOYMENT.md) — Docker, HTTPS, backups, monitoring, and CI/CD
- [TESTING.md](./TESTING.md) — Test matrix, latest results, and benchmark numbers
- [CHANGELOG.md](./CHANGELOG.md) — Summary of v2.0.0 improvements
