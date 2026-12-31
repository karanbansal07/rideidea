# Testing & Benchmarks (`TESTING.md`)

All tests use Node.js's built-in test runner (`node:test`) and `node:assert/strict` with zero external test packages.

## Running Tests
```bash
npm run check      # Syntax verification across all 18 backend files
npm run test:unit  # Fast pure unit tests (matching, geo, fare, lifecycle, WS frames)
npm test           # Full suite (unit + HTTP integration + concurrency + security)
npm run bench      # Performance benchmark (200 users, 500 rides)
```

## Latest Test Results (Node.js `v22.13.1`)
- **`npm run check`**: Passed (0 syntax errors across 18 modules)
- **`node --test test/app.test.js test/integration.test.js test/matching-fare.test.js`**: **18 / 18 passed (0 failed)** in `4.34s`

## Coverage Matrix (All 20 Requested Scenarios)
| # | Scenario | Test File | Status |
| --- | --- | --- | --- |
| 1 | Two compatible passengers | `matching-fare.test.js` | PASS |
| 2 | Three compatible passengers | `matching-fare.test.js` | PASS |
| 3 | Incompatible destinations | `matching-fare.test.js` | PASS |
| 4 | Opposite travel directions | `matching-fare.test.js` | PASS |
| 5 | Excessive pickup distance | `matching-fare.test.js` | PASS |
| 6 | Excessive departure-time difference | `matching-fare.test.js` | PASS |
| 7 | Passenger cancellation | `integration.test.js` | PASS |
| 8 | Replacement passenger matching | `integration.test.js` | PASS |
| 9 | Fare recalculation & consent | `matching-fare.test.js`, `integration.test.js` | PASS |
| 10 | Duplicate ride requests (`Idempotency-Key`) | `integration.test.js` | PASS |
| 11 | Concurrent matching/join requests | `integration.test.js` | PASS |
| 12 | Concurrent confirmation attempts | `integration.test.js` | PASS |
| 13 | Database failure (`/ready` returns `503`) | `integration.test.js` | PASS |
| 14 | Invalid coordinates & timestamps | `matching-fare.test.js`, `integration.test.js` | PASS |
| 15 | Invalid API payloads / malformed JSON | `integration.test.js` | PASS |
| 16 | Unauthorized requests | `integration.test.js` | PASS |
| 17 | Expired sessions | `integration.test.js` | PASS |
| 18 | Invalid ride state transitions | `matching-fare.test.js`, `integration.test.js` | PASS |
| 19 | Rounding edge cases (equal & distance-weighted) | `matching-fare.test.js` | PASS |
| 20 | Passenger capacity violations | `matching-fare.test.js`, `integration.test.js` | PASS |

Additional tests covered:
- Existing regression suite (`test/app.test.js`): private 1-on-1 chat isolation, accept/reject, ratings, duration/no-time-bound, auto-close on full, Bearer auth.
- Security: async `scrypt` round-trip, hashed phone OTP storage & verification, CSRF cross-origin block, security headers, path traversal rejection.
- Real-time: RFC 6455 WebSocket frame encode/decode (masked/unmasked) and authenticated HTTP `101 Switching Protocols` upgrade.

## Measured Performance Benchmark (`npm run bench`)
Dataset: **200 users, 500 rides** on local SQLite WAL:

| Operation | Result |
| --- | --- |
| Naive full-scan matching | `499` candidates evaluated in `6.84 ms` |
| Grid-cell pre-filtered matching | **`11` candidates evaluated** (`97.8%` reduction) in **`1.65 ms`** (`4.1x` faster) |
| Batched active rides (`limit: 100`) | `3.76 ms` (eliminated 300+ N+1 queries down to 4 total queries) |
| Private chat thread listing | `0.60 ms` (eliminated full-table `LIKE 'dm:%'` scan + 8x per-room N+1) |
