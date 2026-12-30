# Database Schema (`DATABASE_SCHEMA.md`)

AutoShare uses Node.js built-in `node:sqlite` (`DatabaseSync`) with:
- `PRAGMA journal_mode = WAL`
- `PRAGMA synchronous = NORMAL`
- `PRAGMA foreign_keys = ON`
- `PRAGMA busy_timeout = 5000` (configurable via `DB_BUSY_TIMEOUT_MS`)
- `BEGIN IMMEDIATE` atomic transactions with nested `SAVEPOINT` support (`withTransaction()`)

## Migrations
Tracked in `schema_migrations(version, name, applied_at)`:
1. **`v1 baseline_schema`**: Original tables (`users`, `sessions`, `rides`, `ride_members`, `messages`, `ratings`) + legacy column guards.
2. **`v2 lifecycle_geo_fare_matching_safety`**: Adds coordinates, grid cells, lifecycle states, ride references/PINs, fare agreement tracking, phone verification, safety reporting/blocking, emergency contacts, match proposals, idempotency keys, and targeted indexes. Backfills `ride_ref`, `lifecycle_state`, and `messages.(ride_id, passenger_id)` on existing rows.

## Tables

| Table | Purpose | Key Constraints |
| --- | --- | --- |
| `users` | Accounts, hashed passwords, phone verification flag | `identifier UNIQUE` |
| `sessions` | SHA-256 hashed session tokens & TTL | `token PK`, `FK user_id -> users CASCADE` |
| `rides` | Ride postings, coordinates, grid cells, lifecycle, ref & PIN | `max_fellows IN (2,3)`, `ride_ref UNIQUE` |
| `ride_members` | Participation status, agreed/pending fare, confirmation | `PK(ride_id, user_id)` |
| `messages` | Private 1-on-1 messages scoped to `dm:<rideId>:<passengerId>` | Indexed on `(room_key, id)` and `(ride_id, passenger_id, id)` |
| `ratings` | 1–5 star co-rider ratings | `UNIQUE(ride_id, rater_id, rated_user_id)` |
| `ride_events` | Immutable audit log of ride lifecycle transitions | `FK ride_id -> rides CASCADE` |
| `match_proposals` | Ranked 2/3-passenger match proposals & fare snapshots | `proposal_ref UNIQUE`, `group_size IN (2,3)` |
| `match_proposal_members` | Per-member accept/reject decisions on proposals | `PK(proposal_id, user_id)` |
| `fare_agreements` | Explicit consent workflow when fare increases after cancellation | `status IN ('pending','accepted','declined')` |
| `safety_reports` | Passenger safety/conduct reports | `FK reporter_id, reported_user_id` |
| `user_blocks` | Mutual invisibility blocking list | `PK(blocker_id, blocked_id)`, `CHECK(blocker_id != blocked_id)` |
| `emergency_contacts` | User emergency contacts (max 5 enforced in service) | `FK user_id -> users CASCADE` |
| `idempotency_keys` | Cached responses for safe retried writes | `key PK`, `expires_at` indexed |
| `phone_verifications` | Hashed OTP challenges (never plaintext) + attempt cap (5) | `FK user_id -> users CASCADE` |

## Indexes
- `idx_sessions_user`, `idx_sessions_expires`
- `idx_rides_status`, `idx_rides_creator`, `idx_rides_lifecycle`, `idx_rides_departure`, `idx_rides_expires`
- `idx_rides_pickup_cell`, `idx_rides_dest_cell` (partial indexes for spatial pre-filtering)
- `idx_rides_ref` (unique partial index)
- `idx_ride_members_user_status`
- `idx_ride_events_ride`
- `idx_match_proposals_status`, `idx_match_proposal_members_user`
- `idx_fare_agreements_ride_user`
- `idx_messages_room`, `idx_messages_ride_passenger`
- `idx_ratings_user`
- `idx_idempotency_expires`, `idx_user_blocks_blocked`, `idx_emergency_contacts_user`

## Backup & Recovery
Run a safe hot backup while the server is running in WAL mode:
```bash
npm run backup
# or specify target path:
node scripts/backup-db.js /var/backups/autoshare-daily.db
```
Restore by stopping the server, replacing `DB_PATH` with the snapshot file (and removing stale `.db-wal`/`.db-shm` files), and restarting.

## Scaling Path: PostgreSQL + PostGIS
For multi-instance deployments beyond a single SQLite node:
- Migrate `pickup_cell`/`dest_cell` to `GEOGRAPHY(Point, 4326)` with `GiST` indexes (`ST_DWithin`).
- Replace `withTransaction` (`BEGIN IMMEDIATE`) with PostgreSQL row locks (`SELECT ... FOR UPDATE`).
- Replace in-memory `RateLimiter` and `RealtimeHub` fan-out with Redis/pub-sub.
- Note: SQLite (`node:sqlite`) is currently marked experimental in Node 22.x; pin Node version and test upgrades before deploying.
