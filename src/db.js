import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { hashPassword } from './auth.js';

/**
 * Opens the SQLite database, initializes/migrates tables, and seeds initial demo data if empty.
 */
export function initDatabase(dbPath) {
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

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

  migrateExistingSchema(db);
  seedIfEmpty(db);
  return db;
}

function hasColumn(db, table, column) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => c.name === column);
}

function migrateExistingSchema(db) {
  if (!hasColumn(db, 'rides', 'duration_minutes')) {
    db.exec('ALTER TABLE rides ADD COLUMN duration_minutes INTEGER;');
  }
  if (!hasColumn(db, 'rides', 'expires_at')) {
    db.exec('ALTER TABLE rides ADD COLUMN expires_at INTEGER;');
  }
  if (!hasColumn(db, 'ride_members', 'status')) {
    db.exec("ALTER TABLE ride_members ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted';");
  }
  // Remove legacy public lobby or shared ride:* messages from earlier schema versions
  db.exec("DELETE FROM messages WHERE room_key = 'lobby' OR room_key LIKE 'ride:%';");
}

function seedIfEmpty(db) {
  const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (userCount > 0) return;

  const insertUser = db.prepare(
    'INSERT INTO users (name, identifier, password_hash) VALUES (?, ?, ?)'
  );

  const aaravId = Number(insertUser.run('Aarav Sharma', 'aarav@demo.com', hashPassword('demo1234')).lastInsertRowid);
  const priyaId = Number(insertUser.run('Priya Nair', 'priya@demo.com', hashPassword('demo1234')).lastInsertRowid);
  const rohanId = Number(insertUser.run('Rohan Verma', 'rohan@demo.com', hashPassword('demo1234')).lastInsertRowid);

  const insertRide = db.prepare(`
    INSERT INTO rides (creator_id, source, destination, departure_label, max_fellows, estimated_fare, note, duration_minutes, expires_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')
  `);
  const insertMember = db.prepare('INSERT INTO ride_members (ride_id, user_id, status) VALUES (?, ?, ?)');
  const insertMsg = db.prepare('INSERT INTO messages (room_key, user_id, sender_name, text) VALUES (?, ?, ?, ?)');
  const insertRating = db.prepare(
    'INSERT INTO ratings (ride_id, rater_id, rated_user_id, score, comment) VALUES (?, ?, ?, ?, ?)'
  );

  const sixtyMinsLater = Date.now() + 60 * 60 * 1000;

  const ride1 = Number(
    insertRide.run(
      aaravId,
      'Central Railway Station',
      'IT Tech Park',
      'Leaving Now',
      3,
      150,
      'Waiting near Platform 1 Auto Stand',
      60,
      sixtyMinsLater
    ).lastInsertRowid
  );
  insertMember.run(ride1, aaravId, 'accepted');
  insertMember.run(ride1, priyaId, 'accepted');

  // Pending request from Rohan on Aarav's ride so the Accept/Reject UI is immediately demonstrable
  insertMember.run(ride1, rohanId, 'pending');

  const ride2 = Number(
    insertRide.run(
      rohanId,
      'Metro Gate 2',
      'University Campus',
      'In 10 mins',
      2,
      80,
      'Standing by the ticket counter',
      null,
      null
    ).lastInsertRowid
  );
  insertMember.run(ride2, rohanId, 'accepted');

  // Private 1-on-1 threads (dm:<rideId>:<passengerId>)
  insertMsg.run(`dm:${ride1}:${priyaId}`, priyaId, 'Priya Nair', 'Hi Aarav! Walking out of Platform 1 now, can I join your auto?');
  insertMsg.run(`dm:${ride1}:${priyaId}`, aaravId, 'Aarav Sharma', 'Sure Priya, accepted your request! I am near the prepaid auto booth.');
  insertMsg.run(`dm:${ride1}:${rohanId}`, rohanId, 'Rohan Verma', 'Hey Aarav, I am also going to IT Tech Park. Still 1 seat left?');

  // Seed ratings so user scores show up clearly
  insertRating.run(ride1, priyaId, aaravId, 5, 'Punctual and easy fare split!');
  insertRating.run(ride1, aaravId, priyaId, 5, 'Great co-rider.');
  insertRating.run(ride2, aaravId, rohanId, 4, 'Smooth ride.');
}
