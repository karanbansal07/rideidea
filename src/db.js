import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';

function hasColumn(db, table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

function addColumnIfMissing(db, table, column, definition) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  }
}

/**
 * Executes a synchronous callback inside an atomic SQLite IMMEDIATE transaction.
 * Properly handles nested calls using SAVEPOINTs.
 */
let txCounter = 0;
export function withTransaction(db, fn) {
  const savepointName = `sp_${++txCounter}`;
  const inTx = db._inTransaction === true;
  if (inTx) {
    db.exec(`SAVEPOINT ${savepointName}`);
  } else {
    db.exec('BEGIN IMMEDIATE');
    db._inTransaction = true;
  }

  try {
    const result = fn();
    if (inTx) {
      db.exec(`RELEASE SAVEPOINT ${savepointName}`);
    } else {
      db.exec('COMMIT');
      db._inTransaction = false;
    }
    return result;
  } catch (err) {
    try {
      if (inTx) {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepointName}`);
        db.exec(`RELEASE SAVEPOINT ${savepointName}`);
      } else {
        db.exec('ROLLBACK');
        db._inTransaction = false;
      }
    } catch {
      db._inTransaction = false;
    }
    throw err;
  }
}

const MIGRATIONS = [
  {
    version: 1,
    name: 'baseline_schema',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          identifier TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS sessions (
          token TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS rides (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          creator_id INTEGER NOT NULL,
          source TEXT NOT NULL,
          destination TEXT NOT NULL,
          departure_label TEXT NOT NULL DEFAULT 'Leaving Now',
          max_fellows INTEGER NOT NULL DEFAULT 3 CHECK (max_fellows IN (2, 3)),
          estimated_fare INTEGER NOT NULL DEFAULT 90,
          note TEXT NOT NULL DEFAULT '',
          duration_minutes INTEGER,
          expires_at INTEGER,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'full', 'closed')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (creator_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS ride_members (
          ride_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'accepted' CHECK (status IN ('pending', 'accepted', 'rejected')),
          joined_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (ride_id, user_id),
          FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_key TEXT NOT NULL,
          user_id INTEGER NOT NULL,
          sender_name TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS ratings (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ride_id INTEGER NOT NULL,
          rater_id INTEGER NOT NULL,
          rated_user_id INTEGER NOT NULL,
          score INTEGER NOT NULL CHECK (score BETWEEN 1 AND 5),
          comment TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE (ride_id, rater_id, rated_user_id),
          FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE CASCADE,
          FOREIGN KEY (rater_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (rated_user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_key, id);
        CREATE INDEX IF NOT EXISTS idx_rides_status ON rides(status, id DESC);
        CREATE INDEX IF NOT EXISTS idx_ratings_user ON ratings(rated_user_id);
      `);

      // Legacy column safety
      addColumnIfMissing(db, 'rides', 'duration_minutes', 'INTEGER');
      addColumnIfMissing(db, 'rides', 'expires_at', 'INTEGER');
      addColumnIfMissing(db, 'ride_members', 'status', "TEXT NOT NULL DEFAULT 'accepted'");
      db.exec("DELETE FROM messages WHERE room_key = 'lobby' OR room_key LIKE 'ride:%';");
    },
  },
  {
    version: 2,
    name: 'lifecycle_geo_fare_matching_safety',
    up(db) {
      // User verification fields
      addColumnIfMissing(db, 'users', 'phone', 'TEXT');
      addColumnIfMissing(db, 'users', 'phone_verified', 'INTEGER NOT NULL DEFAULT 0');

      // Ride lifecycle, coordinates, geo grid cells, reference code, PIN, fare settings
      addColumnIfMissing(db, 'rides', 'ride_ref', 'TEXT');
      addColumnIfMissing(db, 'rides', 'ride_pin', 'TEXT');
      addColumnIfMissing(db, 'rides', 'lifecycle_state', "TEXT NOT NULL DEFAULT 'SEARCHING'");
      addColumnIfMissing(db, 'rides', 'departure_time', 'INTEGER');
      addColumnIfMissing(db, 'rides', 'pickup_lat', 'REAL');
      addColumnIfMissing(db, 'rides', 'pickup_lng', 'REAL');
      addColumnIfMissing(db, 'rides', 'dest_lat', 'REAL');
      addColumnIfMissing(db, 'rides', 'dest_lng', 'REAL');
      addColumnIfMissing(db, 'rides', 'pickup_cell', 'TEXT');
      addColumnIfMissing(db, 'rides', 'dest_cell', 'TEXT');
      addColumnIfMissing(db, 'rides', 'distance_km', 'REAL');
      addColumnIfMissing(db, 'rides', 'split_mode', "TEXT NOT NULL DEFAULT 'equal'");
      addColumnIfMissing(db, 'rides', 'waiting_minutes', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'rides', 'extra_charges', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'rides', 'updated_at', 'TEXT');

      // Member distance & fare agreement tracking
      addColumnIfMissing(db, 'ride_members', 'passenger_distance_km', 'REAL');
      addColumnIfMissing(db, 'ride_members', 'agreed_fare', 'INTEGER');
      addColumnIfMissing(db, 'ride_members', 'pending_fare', 'INTEGER');
      addColumnIfMissing(db, 'ride_members', 'fare_confirmed', 'INTEGER NOT NULL DEFAULT 1');

      // Message room index helpers
      addColumnIfMissing(db, 'messages', 'ride_id', 'INTEGER');
      addColumnIfMissing(db, 'messages', 'passenger_id', 'INTEGER');

      db.exec(`
        CREATE TABLE IF NOT EXISTS ride_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ride_id INTEGER NOT NULL,
          actor_id INTEGER,
          event_type TEXT NOT NULL,
          from_state TEXT,
          to_state TEXT,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE CASCADE,
          FOREIGN KEY (actor_id) REFERENCES users(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS match_proposals (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          proposal_ref TEXT NOT NULL UNIQUE,
          ride_id INTEGER,
          group_size INTEGER NOT NULL CHECK (group_size IN (2, 3)),
          score REAL NOT NULL,
          score_breakdown_json TEXT NOT NULL DEFAULT '{}',
          fare_breakdown_json TEXT NOT NULL DEFAULT '{}',
          detour_km REAL NOT NULL DEFAULT 0,
          wait_minutes REAL NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'expired', 'confirmed')),
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE SET NULL
        );

        CREATE TABLE IF NOT EXISTS match_proposal_members (
          proposal_id INTEGER NOT NULL,
          ride_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending', 'accepted', 'rejected')),
          quoted_fare INTEGER,
          decided_at INTEGER,
          PRIMARY KEY (proposal_id, user_id),
          FOREIGN KEY (proposal_id) REFERENCES match_proposals(id) ON DELETE CASCADE,
          FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS fare_agreements (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ride_id INTEGER NOT NULL,
          user_id INTEGER NOT NULL,
          previous_fare INTEGER,
          proposed_fare INTEGER NOT NULL,
          reason TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
          created_at INTEGER NOT NULL,
          decided_at INTEGER,
          FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE CASCADE,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS safety_reports (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ride_id INTEGER,
          reporter_id INTEGER NOT NULL,
          reported_user_id INTEGER NOT NULL,
          category TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
          created_at INTEGER NOT NULL,
          FOREIGN KEY (ride_id) REFERENCES rides(id) ON DELETE SET NULL,
          FOREIGN KEY (reporter_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (reported_user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS user_blocks (
          blocker_id INTEGER NOT NULL,
          blocked_id INTEGER NOT NULL,
          reason TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          PRIMARY KEY (blocker_id, blocked_id),
          CHECK (blocker_id != blocked_id),
          FOREIGN KEY (blocker_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY (blocked_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS emergency_contacts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          phone TEXT NOT NULL,
          relation TEXT NOT NULL DEFAULT 'Family',
          created_at INTEGER NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS idempotency_keys (
          key TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          route TEXT NOT NULL,
          status_code INTEGER NOT NULL,
          response_json TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS phone_verifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          phone TEXT NOT NULL,
          code_hash TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          expires_at INTEGER NOT NULL,
          verified_at INTEGER,
          FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_rides_ref ON rides(ride_ref) WHERE ride_ref IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
        CREATE INDEX IF NOT EXISTS idx_rides_creator ON rides(creator_id);
        CREATE INDEX IF NOT EXISTS idx_rides_lifecycle ON rides(lifecycle_state, status);
        CREATE INDEX IF NOT EXISTS idx_rides_departure ON rides(departure_time);
        CREATE INDEX IF NOT EXISTS idx_rides_expires ON rides(expires_at) WHERE expires_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_rides_pickup_cell ON rides(pickup_cell) WHERE pickup_cell IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_rides_dest_cell ON rides(dest_cell) WHERE dest_cell IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_ride_members_user_status ON ride_members(user_id, status);
        CREATE INDEX IF NOT EXISTS idx_ride_events_ride ON ride_events(ride_id, id DESC);
        CREATE INDEX IF NOT EXISTS idx_match_proposals_status ON match_proposals(status, expires_at);
        CREATE INDEX IF NOT EXISTS idx_match_proposal_members_user ON match_proposal_members(user_id, decision);
        CREATE INDEX IF NOT EXISTS idx_fare_agreements_ride_user ON fare_agreements(ride_id, user_id, status);
        CREATE INDEX IF NOT EXISTS idx_messages_ride_passenger ON messages(ride_id, passenger_id, id);
        CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys(expires_at);
        CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id);
        CREATE INDEX IF NOT EXISTS idx_emergency_contacts_user ON emergency_contacts(user_id);
      `);

      // Backfill ride_id and passenger_id for existing dm:<rideId>:<passengerId> rows
      const dmRows = db
        .prepare("SELECT id, room_key FROM messages WHERE ride_id IS NULL AND room_key LIKE 'dm:%'")
        .all();
      const updateMsg = db.prepare('UPDATE messages SET ride_id = ?, passenger_id = ? WHERE id = ?');
      for (const row of dmRows) {
        const m = String(row.room_key).match(/^dm:(\d+):(\d+)$/);
        if (m) updateMsg.run(Number(m[1]), Number(m[2]), row.id);
      }

      // Backfill lifecycle_state & ride_ref on legacy rows
      const legacyRides = db.prepare('SELECT id, status, ride_ref FROM rides').all();
      const updateRide = db.prepare('UPDATE rides SET ride_ref = ?, lifecycle_state = ? WHERE id = ?');
      for (const r of legacyRides) {
        const ref = r.ride_ref || `AS-${String(r.id).padStart(6, '0')}`;
        const state = r.status === 'closed' ? 'COMPLETED' : r.status === 'full' ? 'CONFIRMED' : 'SEARCHING';
        updateRide.run(ref, state, r.id);
      }
    },
  },
];

export function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const applied = new Set(
    db
      .prepare('SELECT version FROM schema_migrations')
      .all()
      .map((r) => Number(r.version))
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    withTransaction(db, () => {
      migration.up(db);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        Date.now()
      );
    });
  }
}

export function getSchemaVersion(db) {
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
  return Number(row?.version || 0);
}

/**
 * Opens SQLite database, sets production PRAGMAs, runs versioned migrations, and optionally seeds demo data.
 */
export function initDatabase(dbPath, { seedDemoData = true, busyTimeoutMs = 5000 } = {}) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`PRAGMA busy_timeout = ${Math.max(100, Math.round(busyTimeoutMs))};`);
  db.exec('PRAGMA temp_store = MEMORY;');

  runMigrations(db);
  if (seedDemoData) {
    seedIfEmpty(db);
  }
  return db;
}

/**
 * Creates a consistent snapshot backup using SQLite VACUUM INTO (safe while database is open in WAL mode).
 */
export function backupDatabase(db, destPath) {
  const dir = path.dirname(destPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (fs.existsSync(destPath)) {
    fs.unlinkSync(destPath);
  }
  const escaped = destPath.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}';`);
  return destPath;
}

function seedIfEmpty(db) {
  const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (userCount > 0) return;

  withTransaction(db, () => {
    const insertUser = db.prepare(
      'INSERT INTO users (name, identifier, password_hash) VALUES (?, ?, ?)'
    );

    const aaravId = Number(insertUser.run('Aarav Sharma', 'aarav@demo.com', hashPassword('demo1234')).lastInsertRowid);
    const priyaId = Number(insertUser.run('Priya Nair', 'priya@demo.com', hashPassword('demo1234')).lastInsertRowid);
    const rohanId = Number(insertUser.run('Rohan Verma', 'rohan@demo.com', hashPassword('demo1234')).lastInsertRowid);

    const insertRide = db.prepare(`
      INSERT INTO rides (
        creator_id, source, destination, departure_label, departure_time,
        max_fellows, estimated_fare, note, duration_minutes, expires_at,
        status, lifecycle_state, ride_ref,
        pickup_lat, pickup_lng, dest_lat, dest_lng, pickup_cell, dest_cell, distance_km
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'SEARCHING', ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMember = db.prepare(
      'INSERT INTO ride_members (ride_id, user_id, status, agreed_fare, fare_confirmed) VALUES (?, ?, ?, ?, 1)'
    );
    const insertMsg = db.prepare(
      'INSERT INTO messages (room_key, ride_id, passenger_id, user_id, sender_name, text) VALUES (?, ?, ?, ?, ?, ?)'
    );
    const insertRating = db.prepare(
      'INSERT INTO ratings (ride_id, rater_id, rated_user_id, score, comment) VALUES (?, ?, ?, ?, ?)'
    );

    const now = Date.now();
    const sixtyMinsLater = now + 60 * 60 * 1000;

    // Seed realistic Mumbai hub coordinates for immediate geo-matching demo
    const ride1 = Number(
      insertRide.run(
        aaravId,
        'Central Railway Station',
        'IT Tech Park',
        'Leaving Now',
        now,
        3,
        150,
        'Waiting near Platform 1 Auto Stand',
        60,
        sixtyMinsLater,
        'AS-DEMO01',
        19.0178,
        72.8478,
        19.0653,
        72.8687,
        '1267:4856',
        '1271:4857',
        6.1
      ).lastInsertRowid
    );
    insertMember.run(ride1, aaravId, 'accepted', 50);
    insertMember.run(ride1, priyaId, 'accepted', 50);
    insertMember.run(ride1, rohanId, 'pending', 50);

    const ride2 = Number(
      insertRide.run(
        rohanId,
        'Metro Gate 2',
        'University Campus',
        'In 10 mins',
        now + 10 * 60 * 1000,
        2,
        80,
        'Standing by the ticket counter',
        null,
        null,
        'AS-DEMO02',
        19.1197,
        72.8464,
        19.0760,
        72.8562,
        '1274:4856',
        '1271:4857',
        5.0
      ).lastInsertRowid
    );
    insertMember.run(ride2, rohanId, 'accepted', 40);

    insertMsg.run(`dm:${ride1}:${priyaId}`, ride1, priyaId, priyaId, 'Priya Nair', 'Hi Aarav! Walking out of Platform 1 now, can I join your auto?');
    insertMsg.run(`dm:${ride1}:${priyaId}`, ride1, priyaId, aaravId, 'Aarav Sharma', 'Sure Priya, accepted your request! I am near the prepaid auto booth.');
    insertMsg.run(`dm:${ride1}:${rohanId}`, ride1, rohanId, rohanId, 'Rohan Verma', 'Hey Aarav, I am also going to IT Tech Park. Still 1 seat left?');

    insertRating.run(ride1, priyaId, aaravId, 5, 'Punctual and easy fare split!');
    insertRating.run(ride1, aaravId, priyaId, 5, 'Great co-rider.');
    insertRating.run(ride2, aaravId, rohanId, 4, 'Smooth ride.');
  });
}
