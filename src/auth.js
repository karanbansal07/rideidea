import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

const SESSION_COOKIE = 'autoshare_session';
const DEFAULT_SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days
const DEFAULT_SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 64 };

/**
 * Hashes a plaintext password asynchronously using scrypt with a random 16-byte salt.
 * Format: scrypt$N$r$p$<saltHex>$<hashHex>
 * Also verifies legacy `<saltHex>:<hashHex>` hashes seamlessly.
 */
export async function hashPasswordAsync(password, opts = DEFAULT_SCRYPT) {
  const salt = crypto.randomBytes(16).toString('hex');
  const { N = 16384, r = 8, p = 1, keyLen = 64 } = opts;
  const derived = await scryptAsync(password, salt, keyLen, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt}$${derived.toString('hex')}`;
}

/**
 * Verifies a plaintext password asynchronously against either versioned scrypt$ or legacy salt:hash.
 */
export async function verifyPasswordAsync(password, storedHash) {
  const raw = String(storedHash || '');
  if (!raw) return false;

  if (raw.startsWith('scrypt$')) {
    const parts = raw.split('$');
    if (parts.length !== 6) return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = parts[4];
    const keyHex = parts[5];
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || !salt || !keyHex) {
      return false;
    }
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = await scryptAsync(password, salt, keyBuf.length, { N, r, p });
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
  }

  // Legacy format: salt:hex
  const [salt, keyHex] = raw.split(':');
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = await scryptAsync(password, salt, keyBuf.length);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

/**
 * Synchronous password hash retained for initial DB seeding and backwards compatibility.
 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

/**
 * Synchronous password verify retained for backwards compatibility.
 */
export function verifyPassword(password, storedHash) {
  const raw = String(storedHash || '');
  if (raw.startsWith('scrypt$')) {
    const parts = raw.split('$');
    if (parts.length !== 6) return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = parts[4];
    const keyHex = parts[5];
    if (!salt || !keyHex) return false;
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(password, salt, keyBuf.length, { N, r, p });
    return keyBuf.length === derivedBuf.length && crypto.timingSafeEqual(keyBuf, derivedBuf);
  }
  const [salt, keyHex] = raw.split(':');
  if (!salt || !keyHex) return false;
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
}

/**
 * Hashes a session token with SHA-256 before DB lookup/storage so leaked DB backups
 * cannot be directly replayed as live bearer tokens.
 */
export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/**
 * Creates a new session token in SQLite and returns the raw token only to the caller.
 */
export function createSession(db, userId, ttlMs = DEFAULT_SESSION_TTL_MS) {
  const token = crypto.randomBytes(32).toString('hex');
  const storedToken = hashToken(token);
  const expiresAt = Date.now() + ttlMs;
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(
    storedToken,
    userId,
    expiresAt
  );
  return { token, expiresAt };
}

export function revokeSession(db, token) {
  if (!token) return;
  const hashed = hashToken(token);
  db.prepare('DELETE FROM sessions WHERE token = ? OR token = ?').run(hashed, token);
}

export function revokeAllUserSessions(db, userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function cleanupExpiredSessions(db, now = Date.now()) {
  const res = db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  return Number(res.changes || 0);
}

/**
 * Parses cookies from an incoming HTTP request.
 */
export function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) {
      try {
        cookies[name] = decodeURIComponent(val);
      } catch {
        cookies[name] = val;
      }
    }
  }
  return cookies;
}

/**
 * Extracts auth token from Bearer header, cookie, or optional query param (for legacy SSE).
 */
export function extractToken(req, urlObj = null, { allowQueryToken = true } = {}) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  if (allowQueryToken && urlObj) {
    const qToken = urlObj.searchParams.get('token');
    if (qToken) return qToken.trim();
  }
  return null;
}

/**
 * Looks up the currently authenticated user from a raw token.
 * Supports both SHA-256 hashed tokens and legacy plaintext tokens stored prior to migration.
 */
export function getAuthUserByToken(db, token) {
  if (!token || typeof token !== 'string' || token.length < 16 || token.length > 256) {
    return null;
  }

  const hashed = hashToken(token);
  const row = db
    .prepare(
      `SELECT u.id, u.name, u.identifier, u.phone, u.phone_verified, s.token AS stored_token, s.expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = ? OR s.token = ?
       LIMIT 1`
    )
    .get(hashed, token);

  if (!row) return null;
  if (row.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(row.stored_token);
    return null;
  }

  return {
    id: row.id,
    name: row.name,
    identifier: row.identifier,
    phone: row.phone || null,
    phoneVerified: Boolean(row.phone_verified),
    token,
  };
}

/**
 * Looks up the currently authenticated user from Bearer header, session cookie, or query token (SSE).
 */
export function getAuthUser(req, db, urlObj = null, options = {}) {
  const token = extractToken(req, urlObj, options);
  return getAuthUserByToken(db, token);
}

/**
 * Generates a hashed OTP challenge for phone verification architecture (never stores plaintext OTP).
 */
export function createPhoneVerificationCode(db, userId, phone, ttlMs = 10 * 60_000) {
  const otp = String(crypto.randomInt(100000, 1000000));
  const codeHash = hashToken(`${userId}:${phone}:${otp}`);
  const expiresAt = Date.now() + ttlMs;
  db.prepare(
    `INSERT INTO phone_verifications (user_id, phone, code_hash, expires_at, attempts)
     VALUES (?, ?, ?, ?, 0)`
  ).run(userId, phone, codeHash, expiresAt);
  return { otp, expiresAt };
}

export function verifyPhoneCode(db, userId, phone, otp) {
  const record = db
    .prepare(
      `SELECT id, code_hash, expires_at, attempts, verified_at
       FROM phone_verifications
       WHERE user_id = ? AND phone = ? AND verified_at IS NULL
       ORDER BY id DESC
       LIMIT 1`
    )
    .get(userId, phone);

  if (!record) return { ok: false, reason: 'NO_CHALLENGE' };
  if (record.expires_at < Date.now()) return { ok: false, reason: 'EXPIRED' };
  if (record.attempts >= 5) return { ok: false, reason: 'TOO_MANY_ATTEMPTS' };

  const expected = Buffer.from(record.code_hash, 'hex');
  const actual = Buffer.from(hashToken(`${userId}:${phone}:${String(otp || '').trim()}`), 'hex');
  const match = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

  if (!match) {
    db.prepare('UPDATE phone_verifications SET attempts = attempts + 1 WHERE id = ?').run(record.id);
    return { ok: false, reason: 'INVALID_CODE' };
  }

  db.prepare('UPDATE phone_verifications SET verified_at = ? WHERE id = ?').run(Date.now(), record.id);
  db.prepare('UPDATE users SET phone = ?, phone_verified = 1 WHERE id = ?').run(phone, userId);
  return { ok: true };
}

export function buildSessionCookie(token, { ttlMs = DEFAULT_SESSION_TTL_MS, secure = false } = {}) {
  const maxAge = Math.floor(ttlMs / 1000);
  const secureAttr = secure ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secureAttr}`;
}

export function buildClearSessionCookie({ secure = false } = {}) {
  const secureAttr = secure ? '; Secure' : '';
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secureAttr}`;
}

export function generateRideReference() {
  return `AS-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

export function generateRidePin() {
  return String(crypto.randomInt(1000, 10000));
}
