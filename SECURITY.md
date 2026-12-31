# Security & Passenger Safety (`SECURITY.md`)

## Implemented Security Controls

### Authentication & Sessions
- **Async `crypto.scrypt`** password hashing (`scrypt$N$r$p$salt$hash`) with per-user 16-byte random salt and `crypto.timingSafeEqual` verification — non-blocking on the event loop. Legacy `salt:hash` records remain verifiable.
- **Hashed Session Storage**: Session tokens are 32-byte cryptographically random values; only their **SHA-256 hash** is stored in SQLite (`sessions.token`), mitigating token replay from leaked backups.
- **Session Expiration & Revocation**: Automatic TTL validation, logout revocation, `revokeAllUserSessions()`, and periodic background cleanup.
- **Cookie Security**: `HttpOnly; SameSite=Lax`, plus `Secure` when `SECURE_COOKIES=true` (enabled by default when `NODE_ENV=production`).
- **Phone Verification Architecture**: 6-digit OTP challenges are stored hashed (`code_hash`) with 10-minute expiration and max 5 verification attempts.

### API & HTTP Hardening
- **Security Headers** on every response: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, `Content-Security-Policy`, and `Strict-Transport-Security` in production.
- **CSRF Mitigation**: Same-origin `Origin` check on cookie-authenticated mutations; `ALLOWED_ORIGINS` allowlist support.
- **Rate Limiting**: Bounded fixed-window per-IP rate limiter (`RATE_LIMIT_MAX_REQUESTS` general, stricter `RATE_LIMIT_AUTH_MAX_REQUESTS` on auth endpoints) returning `429` + `Retry-After`.
- **Server Timeouts**: `requestTimeout`, `headersTimeout`, and `keepAliveTimeout` configured to mitigate slowloris attacks.
- **Body Size Limit**: Rejects JSON payloads exceeding `MAX_BODY_BYTES` (default 64 KB) with `413`.
- **Path Traversal Protection**: Decodes URI safely, blocks null bytes, and checks `resolved.startsWith(resolvedRoot + path.sep)`.
- **Parameterized Queries**: 100% of SQL queries use bound parameters (`?`).
- **Log Redaction**: `src/logger.js` automatically redacts `password`, `token`, `authorization`, `cookie`, `otp`, `secret`, `pin`, and precise latitude/longitude fields.
- **Safe Error Responses**: Internal `5xx` errors log full details server-side and return only generic safe messages to clients.

### Passenger Safety & Privacy
- **Unique Ride Reference (`AS-XXXXXX`) & 4-digit Ride PIN** assigned upon confirmation; PIN is visible only to accepted participants and excluded from shareable summaries.
- **Reporting & Blocking**: Users can submit conduct reports and block other users (blocked users' rides and match candidates are hidden mutually).
- **Emergency Contacts**: Up to 5 contacts stored per user.
- **Privacy-Aware Locations**: Public ride listings expose only fuzzed coordinates (~110m rounding via `fuzzCoordinate`).

## Known Limitations / Remaining Security Work
1. **In-memory rate limiter** is per-instance (use a shared store like Redis for multi-node deployments).
2. **SMS/OTP delivery provider** is not connected yet (architecture generates and verifies hashed codes locally).
3. **Demo seed accounts** (`demo1234`) are automatically disabled when `NODE_ENV=production` (`SEED_DEMO_DATA=false`).
4. **Legacy SSE/WS query token** (`?token=...`) remains supported for browser `EventSource`/`WebSocket` compatibility; prefer cookie auth behind HTTPS in production.
5. **Password complexity**: Default `AUTH_MIN_PASSWORD_LENGTH=6` preserves compatibility with existing tests; set `AUTH_MIN_PASSWORD_LENGTH=8` (or higher) in production `.env`.
